import { cleanText, createMask, networkEvidence, pageEvidence, permissionPattern, site } from "./core.js";
import { append, getAll, put } from "./db.js";
import { fetchModels, generateBusinessPrd, normalizeBaseUrl } from "./llm.js";
import { bundle, csv, markdown, stepLabel, summarize, validateAnalysis } from "./report.js";

const $ = id => document.getElementById(id);
const tabId = chrome.devtools.inspectedWindow.tabId;
const statuses = { recording: "录制中", paused: "已暂停", complete: "已完成", interrupted: "已中断" };
const captureLabels = { captured: "已读取", truncated: "样本已截断", oversized: "响应超限", missing: "响应不可用", unsupported: "非 JSON 或不支持", "failed-or-cancelled": "请求失败或取消" };
let port;
let active;
let windowStart;
let token;
let epoch = 0;
let mask;
let project;
let sessionId;
let selectedStep = "";
let view;
let refreshTimer;
let refreshVersion = 0;
let pending = new Set();
let outbound;
let generatedPrd = "";
let busy = false;

function node(tag, text, parent) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  parent?.append(element);
  return element;
}

const notice = text => { $("notice").textContent = text; };
const fail = error => notice(cleanText(error?.message || String(error)));
const safe = fn => (...args) => Promise.resolve(fn(...args)).catch(fail);
const stamp = () => Date.now();
const sid = prefix => prefix + crypto.randomUUID();
const actionIds = ["prd", "csv", "json", "preview", "import", "send", "note-save", "llm-generate"];

function syncControls() {
  $("status").textContent = active ? statuses[active.status] : busy ? "处理中" : "待开始";
  $("start").disabled = !!active || busy;
  $("project").disabled = !!active || busy;
  $("scope").disabled = !!active || busy;
  $("pause").disabled = !active || busy;
  $("pause").textContent = active?.status === "paused" ? "恢复" : "暂停";
  $("stop").disabled = !active || busy;
  $("mark").disabled = active?.status !== "recording" || busy;
  for (const id of actionIds) $(id).disabled = !view;
}

function run(operation) {
  return async event => {
    event?.preventDefault();
    if (busy) return;
    busy = true;
    syncControls();
    try { await operation(event); } finally { busy = false; syncControls(); }
  };
}

async function init() {
  loadLlmConfig();
  chrome.devtools.inspectedWindow.eval(
    "location.protocol === 'file:' ? location.href.split(/[?#]/)[0] : location.origin",
    (origin, exception) => { if (!exception && typeof origin === "string" && !$("scope").value) $("scope").value = origin; }
  );
  const sessions = await getAll("sessions");
  for (const session of sessions.filter(item => item.tabId === tabId && ["recording", "paused"].includes(item.status))) {
    await put("sessions", { ...session, status: "interrupted", ended: stamp() });
    await append(session.id, { kind: "notice", text: "上次录制已中断，已保存的证据可以继续评审。" });
  }
  await loadProjects();
}

async function loadProjects(preferred) {
  const projects = await getAll("projects");
  $("project").replaceChildren(new Option("新建项目", ""), ...projects.map(item => new Option(item.name, item.id)));
  const choice = preferred || project?.id || projects.at(-1)?.id || "";
  $("project").value = choice;
  await selectProject(projects);
}

async function selectProject(projects) {
  const id = $("project").value;
  project = (projects || await getAll("projects")).find(item => item.id === id);
  $("project-name").disabled = !!project;
  if (project) $("project-name").value = project.name;
  sessionId = undefined;
  selectedStep = "";
  await refresh();
}

function apiSites(input) {
  const result = [...new Set(input.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(site))];
  if (result.some(value => value.startsWith("file:"))) throw Error("额外接口源需使用 HTTP 或 HTTPS。");
  if (result.length > 12) throw Error("每个场景最多添加 12 个接口源。");
  return result;
}

async function ensureOrigins(origins) {
  if (await chrome.permissions.contains({ origins })) return true;
  try {
    return await chrome.permissions.request({ origins });
  } catch {
    return false;
  }
}

async function start() {
  const scope = site($("scope").value);
  const extra = apiSites($("api-scopes").value);
  const name = cleanText($("project-name").value.trim());
  const module = cleanText($("module").value.trim());
  const scenario = cleanText($("scenario").value.trim());
  if (!name || !module || !scenario) throw Error("请填写项目、模块和场景名称。");
  const allowed = await ensureOrigins([...new Set([scope, ...extra].map(permissionPattern))]);
  if (!allowed) return notice("站点授权被取消，请在扩展管理中确认站点访问权限。");
  if (scope.startsWith("file:") && !await chrome.extension.isAllowedFileSchemeAccess()) {
    return notice("请在 chrome://extensions 的 ReversePRD 详情中开启「允许访问文件网址」，然后重试。");
  }
  if (!port) connect();
  const current = await rpc("target");
  if (!current.url || site(current.url) !== scope) throw Error("当前标签页和填写的页面地址不匹配，请打开对应页面后开始。");
  if (!project) {
    project = { id: sid("P-"), name, secret: sid("mask-") };
    await put("projects", project);
  }
  mask = await createMask(project.secret);
  active = { id: sid("S-"), projectId: project.id, module, scenario, mode: $("mode").value,
    scope, extra, tabId, started: stamp(), status: "recording" };
  await put("sessions", active);
  await loadProjects(project.id);
  sessionId = active.id;
  selectedStep = "";
  await beginWindow();
  notice("录制已开始。若要捕获首屏请求，请现在刷新页面。");
  await refresh();
}

function connect() {
  const connection = chrome.runtime.connect({ name: "recorder" });
  port = connection;
  connection.onMessage.addListener(message => {
    if (message.kind !== "page" || !active || message.token !== token || !windowStart) return;
    const { payload } = message;
    if (!payload || payload.time < windowStart || !["step", "snapshot"].includes(payload.kind)) return;
    const id = active.id;
    const currentMask = mask;
    track((async () => {
      const result = await pageEvidence(payload, currentMask);
      if (result.kind === "step") {
        result.id = result.stepId;
        if (["page", "route", "manual"].includes(result.action) || !selectedStep) selectedStep = result.id;
      }
      await append(id, result);
    })());
  });
  connection.onDisconnect.addListener(() => {
    if (port === connection) {
      port = null;
      if (active?.status === "recording") {
        notice("页面采集连接中断，正在恢复。");
        connect();
        void safe(beginWindow)();
      }
    }
  });
  return connection;
}

function rpc(kind, args = {}) {
  const connection = port || connect();
  const id = sid("rpc-");
  return new Promise((resolve, reject) => {
    function close() {
      clearTimeout(timeout);
      connection.onMessage.removeListener(reply);
    }
    function reply(message) {
      if (message.kind !== "reply" || message.id !== id) return;
      close();
      if (message.error) reject(Error(message.error));
      else resolve(message);
    }
    const timeout = setTimeout(() => { close(); reject(Error("浏览器连接超时。")); }, 3000);
    connection.onMessage.addListener(reply);
    try { connection.postMessage({ ...args, kind, id, tabId }); }
    catch (error) { close(); reject(error); }
  });
}

function track(work) {
  const job = work.catch(fail).finally(() => {
    pending.delete(job);
    queueRefresh();
  });
  pending.add(job);
}

function detach() {
  epoch++;
  token = undefined;
  windowStart = undefined;
  port?.postMessage({ kind: "detach" });
}

async function beginWindow(since = stamp()) {
  if (!active || active.status !== "recording") return;
  const expected = ++epoch;
  const session = active;
  token = sid("capture-");
  windowStart = typeof since === "number" ? since : stamp();
  try {
    await rpc("attach", { scope: session.scope, token });
    if (epoch !== expected) return;
  } catch {
    if (epoch !== expected) return;
    await append(session.id, { kind: "notice", text: "当前页面快照未能接入。页面加载完成后可以重新标记或恢复录制。" });
    queueRefresh();
  }
}

async function navigate(url) {
  if (!active || active.status !== "recording") return;
  let sameSite = false;
  try { sameSite = site(url) === active.scope; } catch {}
  if (!sameSite) {
    await pause("已离开授权页面，录制暂停。回到原站点后可恢复。");
    return;
  }
  await beginWindow(windowStart);
}

async function pause(text) {
  if (!active || active.status !== "recording") return;
  detach();
  active.status = "paused";
  await put("sessions", active);
  if (text) {
    await append(active.id, { kind: "notice", text });
    notice(text);
  }
  syncControls();
  await refresh();
}

async function toggle() {
  if (!active) return;
  if (active.status === "recording") return pause("已暂停页面与接口采集。");
  const current = await rpc("target");
  if (!current.url || site(current.url) !== active.scope) throw Error("请回到已授权页面后恢复录制。");
  active.status = "recording";
  await put("sessions", active);
  await beginWindow();
  notice("已恢复录制。");
  await refresh();
}

async function stop() {
  if (!active) return;
  const session = active;
  detach();
  await Promise.allSettled([...pending]);
  await put("sessions", { ...session, status: "complete", ended: stamp() });
  active = undefined;
  notice("录制已保存。可复核证据，或录制下一个场景。");
  await refresh();
}

function onRequest(entry) {
  if (!active || !windowStart || active.status !== "recording" || active.mode === "prototype") return;
  const started = Date.parse(entry.startedDateTime);
  if (!Number.isFinite(started) || started < windowStart) return;
  let target;
  try { target = site(entry.request.url); } catch { return; }
  if (target !== active.scope && !active.extra.includes(target)) return;
  const source = entry.request.headers?.find(header => /^origin$/i.test(header.name))?.value ||
    entry.request.headers?.find(header => /^referer$/i.test(header.name))?.value;
  if (source && source !== "null") {
    try { if (site(source) !== active.scope) return; } catch { return; }
  }
  const session = active.id;
  track(networkEvidence(entry, mask, sid("N-"), started).then(result => append(session, result)));
}

function queueRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(safe(refresh), 180);
}

async function refresh() {
  const version = ++refreshVersion;
  const sessions = project ? await getAll("sessions", "project", project.id) : [];
  sessions.sort((a, b) => b.started - a.started);
  const chosen = sessions.find(item => item.id === sessionId) || sessions[0];
  const result = chosen ? summarize(chosen, await getAll("events", "session", chosen.id)) : undefined;
  if (version !== refreshVersion) return;
  $("history").replaceChildren(...(sessions.length ? sessions.map(item => new Option(item.module + " · " + item.scenario + " · " + statuses[item.status], item.id)) : [new Option("暂无录制")]));
  sessionId = chosen?.id;
  if (chosen) $("history").value = chosen.id;
  view = result;
  if (view && !view.steps.some(item => item.id === selectedStep)) selectedStep = "";
  render();
}

function detail(title, data, parent) {
  const box = node("details", undefined, parent);
  node("summary", title, box);
  node("pre", JSON.stringify(data, null, 2), box);
  return box;
}

function selectStep(id) {
  selectedStep = id;
  render();
}

function showRequest(item, parent) {
  const box = node("details", undefined, parent);
  node("summary", [item.method, item.routeTemplate || item.url.path, "HTTP " + (item.status || "—"), captureLabels[item.capture], item.background ? "后台请求" : ""].filter(Boolean).join(" · "), box);
  node("small", item.id + (item.businessCode !== undefined ? " · 业务码 " + item.businessCode : "") +
    (item.messagePresent ? " · 响应含提示字段（值已脱敏）" : ""), box);
  const controls = node("div", undefined, box);
  controls.className = "grid";
  const step = node("select", undefined, node("label", "步骤归属", controls));
  step.replaceChildren(new Option("未归属", ""), ...view.steps.map(entry => new Option(stepLabel(entry), entry.id)));
  step.value = item.stepId;
  const background = node("input", undefined, node("label", "标记为后台请求", controls));
  background.type = "checkbox";
  background.checked = item.background;
  const route = node("input", undefined, node("label", "路由模板", controls));
  route.placeholder = item.url.path;
  route.value = item.routeTemplate || "";
  const outcome = node("select", undefined, node("label", "业务结果", controls));
  outcome.replaceChildren(new Option("待确认", ""), new Option("成功", "success"), new Option("业务拒绝", "rejected"));
  outcome.value = item.outcome || "";
  const save = node("button", "保存复核", box);
  const id = view.id;
  save.onclick = safe(async () => {
    const template = route.value.trim();
    if (template && (!template.startsWith("/") || /[?&#]/.test(template))) throw Error("路由模板以 / 开头，只填写路径。");
    await append(id, { kind: "review", time: stamp(), targetId: item.id, patch: {
      stepId: step.value, background: background.checked, routeTemplate: cleanText(template), outcome: outcome.value
    } });
    await refresh();
  });
  detail("请求参数与响应样本", { query: item.url.query, request: item.request, response: item.response, body: item.requestCapture }, box);
  if (item.candidates.length) detail("候选步骤与依据", item.candidates.map(candidate => ({
    step: stepLabel(view.steps.find(item => item.id === candidate.id)), reason: candidate.reason
  })), box);
}

function render() {
  syncControls();
  const nav = $("timeline");
  const body = $("evidence");
  nav.replaceChildren();
  body.replaceChildren();
  $("stats").textContent = "";
  if (!view) return node("p", "开始录制或打开历史场景。", body);
  const needle = $("filter").value.trim().toLowerCase();
  const match = item => !needle || JSON.stringify(item).toLowerCase().includes(needle);
  $("stats").textContent = view.steps.length + " 步 · " + view.snapshots.length + " 个快照 · " + view.requests.length + " 次请求";
  const all = node("button", "全部步骤", nav);
  all.setAttribute("aria-current", selectedStep === "");
  all.onclick = () => selectStep("");
  for (const step of view.steps) {
    const context = [step, view.module, view.scenario, ...view.snapshots.filter(item => item.stepId === step.id), ...view.requests.filter(item => item.stepId === step.id)];
    if (!context.some(match)) continue;
    const button = node("button", stepLabel(step), nav);
    button.setAttribute("aria-current", selectedStep === step.id);
    button.onclick = () => selectStep(step.id);
  }
  const snapshots = view.snapshots.filter(item => (!selectedStep || item.stepId === selectedStep) && match([item, view.module, view.scenario]));
  const requests = view.requests.filter(item => (!selectedStep || item.stepId === selectedStep) && match([item, view.module, view.scenario]));
  node("h3", view.module + " / " + view.scenario, body);
  for (const item of view.notes.filter(item => !selectedStep || item.stepId === selectedStep)) node("p", "人工补充 · " + item.text, body);
  for (const item of view.notices.slice(-4)) node("p", item.text, body);
  for (const snapshot of snapshots) {
    const box = detail("页面 · " + snapshot.data.title + " · " + snapshot.data.fields.length + " 个控件", snapshot.data, body);
    box.open = snapshots.length === 1;
  }
  if (!requests.some(item => !item.background)) node("p", "未观察到业务接口。", body);
  for (const request of requests.filter(item => !item.background)) showRequest(request, body);
  const background = requests.filter(item => item.background);
  if (background.length) {
    const folded = node("details", undefined, body);
    node("summary", background.length + " 次后台或资源请求", folded);
    for (const request of background) showRequest(request, folded);
  }
}

async function projectData() {
  if (!project) throw Error("请选择项目。");
  const target = project;
  const sessions = await getAll("sessions", "project", target.id);
  return bundle(target, await Promise.all(sessions.sort((a, b) => a.started - b.started).map(async item =>
    summarize(item, await getAll("events", "session", item.id)))));
}

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function exportData(format) {
  const data = await projectData();
  if (format === "json") return download("reverseprd-evidence.json", JSON.stringify(data, null, 2), "application/json");
  if (format === "csv") return download("reverseprd-fields.csv", csv(data.fields), "text/csv");
  const stored = (await getAll("projects")).find(item => item.id === data.project.id);
  const analysis = stored?.analysis ? validateAnalysis({ conclusions: stored.analysis }, data) : [];
  download("reverseprd-report.md", markdown(data, analysis), "text/markdown");
}

async function saveAnalysis(response, data) {
  const conclusions = validateAnalysis(response, data);
  const record = (await getAll("projects")).find(item => item.id === data.project.id);
  await put("projects", { ...record, analysis: conclusions, analyzed: stamp() });
  $("analysis-status").textContent = "已保存 " + conclusions.length + " 条分析，导出的 PRD 将包含结论及证据。";
}

async function preview(endpoint) {
  const data = await projectData();
  const serialized = JSON.stringify(data, null, 2);
  outbound = endpoint ? { endpoint, serialized, data } : undefined;
  $("destination").textContent = endpoint ? "接收方 " + endpoint + " · " + data.sessions.length + " 个场景。确认后才发送下方证据。" : "本地预览 · " + data.sessions.length + " 个场景。";
  $("preview-content").textContent = serialized;
  $("confirm-send").hidden = !endpoint;
  $("preview-dialog").showModal();
}

async function confirmSend() {
  if (!outbound) return;
  const request = outbound;
  const origin = site(request.endpoint);
  if (!await ensureOrigins([permissionPattern(origin)])) return notice("分析服务授权已取消，请在扩展管理中确认站点访问权限。");
  $("preview-dialog").close();
  $("analysis-status").textContent = "分析处理中…";
  try {
    const response = await fetch(request.endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", redirect: "error",
      signal: AbortSignal.timeout(60000), body: request.serialized
    });
    if (!response.ok) throw Error("分析服务返回 HTTP " + response.status);
    await saveAnalysis(await response.json(), request.data);
  } catch (error) {
    $("analysis-status").textContent = "分析未完成。可继续导出本地证据。";
    throw error;
  }
}

const LLM_CONFIG_KEY = "reverseprd.llm";

function loadLlmConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(LLM_CONFIG_KEY) || "{}");
    if (saved.url) $("llm-url").value = saved.url;
    if (saved.key) $("llm-key").value = saved.key;
    if (saved.model) {
      $("llm-model").replaceChildren(new Option(saved.model, saved.model));
      $("llm-model").value = saved.model;
    }
  } catch {}
}

function saveLlmConfig() {
  try {
    localStorage.setItem(LLM_CONFIG_KEY, JSON.stringify({
      url: $("llm-url").value.trim(),
      key: $("llm-key").value,
      model: $("llm-model").value
    }));
  } catch {}
}

function setLlmStatus(text) {
  $("llm-status").textContent = text;
}

async function handleFetchModels() {
  const { origin, baseUrl } = normalizeBaseUrl($("llm-url").value);
  if (!await ensureOrigins([origin + "/*"])) return notice("大模型地址授权已取消，请在扩展管理中确认站点访问权限。");
  setLlmStatus("正在获取模型列表…");
  const previous = $("llm-model").value;
  try {
    const models = await fetchModels({ baseUrl, apiKey: $("llm-key").value });
    $("llm-model").replaceChildren(...models.map(id => new Option(id, id)));
    $("llm-model").value = models.includes(previous) ? previous : models[0];
    saveLlmConfig();
    setLlmStatus("已获取 " + models.length + " 个模型。");
  } catch (error) {
    setLlmStatus("获取模型失败。");
    throw error;
  }
}

async function handleGeneratePrd() {
  const { origin, baseUrl } = normalizeBaseUrl($("llm-url").value);
  const model = $("llm-model").value;
  if (!model) throw Error("请先获取并选择一个模型。");
  if (!await ensureOrigins([origin + "/*"])) return notice("大模型地址授权已取消，请在扩展管理中确认站点访问权限。");
  saveLlmConfig();
  const data = await projectData();
  const reportMarkdown = markdown(data);
  const fieldsCsv = csv(data.fields);
  setLlmStatus("大模型正在生成业务 PRD（可能需要数十秒）…");
  try {
    generatedPrd = await generateBusinessPrd({
      baseUrl,
      apiKey: $("llm-key").value,
      model,
      projectName: data.project.name,
      reportMarkdown,
      fieldsCsv
    });
    $("llm-content").textContent = generatedPrd;
    $("llm-dialog").showModal();
    setLlmStatus("业务 PRD 已生成，可预览、复制或下载。");
  } catch (error) {
    setLlmStatus("生成未完成，请检查模型服务或网络。");
    throw error;
  }
}

$("setup").onsubmit = safe(run(start));
$("pause").onclick = safe(run(toggle));
$("stop").onclick = safe(run(stop));
$("mark").onclick = safe(async () => {
  if (active?.status !== "recording") return;
  try { await rpc("mark"); }
  catch { await beginWindow(windowStart); await rpc("mark"); }
});
$("project").onchange = safe(() => {
  if (!$("project").value) $("project-name").value = "";
  return selectProject();
});
$("history").onchange = safe(() => { sessionId = $("history").value; selectedStep = ""; return refresh(); });
$("filter").oninput = render;
$("note-form").onsubmit = safe(async event => {
  event.preventDefault();
  const text = cleanText($("note").value.trim());
  if (!view || !text) return;
  await append(view.id, { kind: "note", text, stepId: selectedStep, time: stamp() });
  $("note").value = "";
  await refresh();
});
for (const format of ["prd", "csv", "json"]) $(format).onclick = safe(() => exportData(format));
$("preview").onclick = safe(() => preview());
$("send").onclick = safe(() => {
  const url = new URL($("endpoint").value.trim());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw Error("分析服务使用 HTTPS，本机服务可用 HTTP。");
  if (url.username || url.password || url.hash || url.search) throw Error("分析地址不能包含账号、查询参数或片段。");
  return preview(url.href);
});
$("confirm-send").onclick = safe(run(confirmSend));
$("llm-url").onchange = saveLlmConfig;
$("llm-key").onchange = saveLlmConfig;
$("llm-model").onchange = saveLlmConfig;
$("llm-fetch").onclick = safe(run(handleFetchModels));
$("llm-generate").onclick = safe(run(handleGeneratePrd));
$("llm-copy").onclick = safe(async () => {
  if (!generatedPrd) return;
  await navigator.clipboard.writeText(generatedPrd);
  notice("已复制业务 PRD 到剪贴板。");
});
$("llm-download").onclick = safe(() => {
  if (!generatedPrd) return;
  download("reverseprd-business-prd.md", generatedPrd, "text/markdown");
});
$("import").onclick = () => $("analysis-file").click();
$("analysis-file").onchange = safe(async () => {
  const file = $("analysis-file").files[0];
  $("analysis-file").value = "";
  if (!file) return;
  if (file.size > 1024 * 1024) throw Error("分析结果最大为 1 MiB。");
  const data = await projectData();
  await saveAnalysis(JSON.parse(await file.text()), data);
});
chrome.devtools.network.onNavigated.addListener(safe(navigate));
chrome.devtools.network.onRequestFinished.addListener(onRequest);
setInterval(() => { if (active) try { port?.postMessage({ kind: "heartbeat" }); } catch {} }, 18000);
void safe(init)();
