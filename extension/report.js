import { associations, cleanURL, pageLabel, paths } from "./core.js";

const uid = item => item.id || "E" + item.key;
const stepLabels = { page: "打开页面", route: "切换页面", manual: "标记快照", click: "点击", change: "修改", submit: "提交" };
export const stepLabel = item => [stepLabels[item.action] || item.action, item.target?.label || "", pageLabel(item.url)].filter(Boolean).join(" · ");

export function summarize(session, events) {
  const steps = events.filter(event => event.kind === "step").map(event => ({ ...event, order: event.key }));
  const snapshots = events.filter(event => event.kind === "snapshot").map(event => ({ ...event, id: uid(event) }));
  const reviews = events.filter(event => event.kind === "review");
  const notes = events.filter(event => event.kind === "note");
  const overrides = new Map();
  for (const event of reviews) overrides.set(event.targetId, { ...overrides.get(event.targetId), ...event.patch });
  const requests = events.filter(event => event.kind === "network").map(item => {
    const candidates = associations(item, steps);
    const prior = overrides.get(item.id);
    return {
      ...item, ...prior, candidates,
      stepId: prior?.stepId ?? candidates[0]?.id ?? "",
      background: prior?.background ?? item.background
    };
  });
  return { ...session, steps, snapshots, requests, notes, notices: events.filter(event => event.kind === "notice"), reviews };
}

function fieldRows(session) {
  const rows = new Map();
  function add(row, source) {
    const identity = JSON.stringify([row.source, row.label, row.path, row.area, row.visibility]);
    if (!rows.has(identity)) rows.set(identity, { ...row, evidence: [], types: new Set() });
    const entry = rows.get(identity);
    if (!entry.evidence.includes(source)) entry.evidence.push(source);
    entry.types.add(row.type);
  }

  for (const snapshot of session.snapshots) {
    const fields = [...snapshot.data.fields, ...snapshot.data.tables.flatMap(table => table.columns)];
    for (const field of fields) add({
      source: "页面", label: field.label, path: field.name || field.selector, area: field.area,
      type: field.type, visibility: field.visible ? "可见" : "隐藏", required: field.required ? "页面标记必填" : "", unit: field.unit
    }, snapshot.id);
  }

  const domNames = new Set(session.snapshots.flatMap(snapshot => snapshot.data.fields.map(field => field.name)).filter(Boolean));
  for (const request of session.requests.filter(item => !item.background)) {
    for (const [source, body] of [["请求", request.request], ["响应", request.response]]) {
      for (const [path, types] of paths(body)) add({
        source, label: "", path, area: request.method + " " + (request.routeTemplate || request.url.path),
        type: Array.from(types).join(" / "), visibility: source === "响应" && !domNames.has(path.split(".").at(-1)) ? "未按字段名匹配 DOM" : ""
      }, request.id);
    }
  }
  return Array.from(rows.values(), row => ({ ...row, types: Array.from(row.types).join(" / ") }));
}

function endpoints(sessions) {
  const groups = new Map();
  for (const request of sessions.flatMap(session => session.requests).filter(request => !request.background)) {
    const key = [request.url.origin, request.method, request.routeTemplate || request.url.path].join(" ");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(request);
  }
  return Array.from(groups, ([endpoint, calls]) => ({
    endpoint, calls: calls.length, evidence: calls.map(call => call.id),
    statuses: [...new Set(calls.map(call => call.status))],
    businessCodes: [...new Set(calls.map(call => call.businessCode).filter(code => code !== undefined))]
  }));
}

function recordReferences(value, found, request) {
  if (typeof value === "string" && /^ref_[a-f0-9]{18}$/.test(value)) {
    if (!found.has(value)) found.set(value, new Map());
    found.get(value).set(request.id, request);
  } else if (value && typeof value === "object") {
    for (const part of Object.values(value)) recordReferences(part, found, request);
  }
}

export function bundle(project, sessions) {
  const fields = sessions.flatMap(session => fieldRows(session).map(field => ({ ...field, module: session.module, scenario: session.scenario })));
  const refs = new Map();
  for (const session of sessions) for (const request of session.requests.filter(item => !item.background)) {
    const evidence = { id: request.id, module: session.module, endpoint: request.method + " " + request.url.path };
    recordReferences(request.request, refs, evidence);
    recordReferences(request.response, refs, evidence);
  }
  const shared = Array.from(refs, ([reference, calls]) => ({ reference, calls: Array.from(calls.values()) })).filter(ref => new Set(ref.calls.map(call => call.module)).size > 1);
  const exportedSessions = sessions.map(({ tabId, scope, ...session }) => ({
    ...session, scope: scope?.startsWith("file:") ? pageLabel(cleanURL(scope)) : scope
  }));
  return { version: 1, exportedAt: new Date().toISOString(), project: { id: project.id, name: project.name },
    sessions: exportedSessions, fields, endpoints: endpoints(sessions), shared };
}

function escape(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").replace(/[<>]/g, character => character === "<" ? "&lt;" : "&gt;");
}
const ids = list => list.map(id => "`" + escape(id) + "`").join("、");

export function markdown(data, analysis = []) {
  const out = ["# " + escape(data.project.name) + " · 业务重建 PRD", "", "导出时间 " + data.exportedAt, "",
    "## 模块与录制覆盖", "", "| 模块 | 场景 | 来源 | 录制状态 | 步骤 |",
    "| --- | --- | --- | --- | --- |"];
  for (const session of data.sessions) out.push([session.module, session.scenario, session.mode === "prototype" ? "HTML 原型" : "业务系统", session.status, session.steps.length].map(escape).reduce((line, cell) => line + " " + cell + " |", "|"));
  for (const session of data.sessions) {
    out.push("", "### " + escape(session.module) + " / " + escape(session.scenario), "");
    for (const step of session.steps) {
      const evidence = [step.id, ...session.snapshots.filter(item => item.stepId === step.id).map(item => item.id),
        ...session.requests.filter(item => item.stepId === step.id && !item.background).map(item => item.id)];
      out.push("- " + escape(stepLabel(step)) + " · " + ids(evidence));
    }
    const fieldsBySelector = new Map();
    for (const snapshot of session.snapshots) {
      const page = pageLabel(snapshot.url);
      for (const field of snapshot.data.fields) {
        const key = page + " " + field.selector;
        const previous = fieldsBySelector.get(key);
        if (previous && previous.visible !== field.visible) {
          out.push("- 条件控件「" + escape(field.label) + "」变为" + (field.visible ? "可见" : "隐藏") + " · " + ids([previous.id, snapshot.id]));
        }
        if (previous && previous.disabled !== field.disabled) {
          out.push("- 控件「" + escape(field.label) + "」变为" + (field.disabled ? "禁用" : "可用") + " · " + ids([previous.id, snapshot.id]));
        }
        fieldsBySelector.set(key, { id: snapshot.id, visible: field.visible, disabled: field.disabled });
      }
    }
    for (const item of session.notes) out.push("- 人工补充 " + escape(item.text) + (item.stepId ? " · " + ids([item.stepId]) : ""));
    for (const item of session.notices) out.push("- 采集提示：" + escape(item.text));
    for (const snapshot of session.snapshots.filter(item => item.data.feedback.length)) out.push("- 可见提示 " + snapshot.data.feedback.map(escape).join("、") + " · " + ids([snapshot.id]));
    if (!session.requests.some(item => !item.background)) out.push("- 未观察到业务接口。");
  }
  out.push("", "## 字段字典", "", "| 模块 | 来源 | 字段 | 类型 | 可见性 | 页面约束和单位 | 证据 |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const row of data.fields) out.push("| " + [row.module, row.source, row.label ? row.label + " · " + row.path : row.path, row.types, row.visibility, [row.required, row.unit].filter(Boolean).join(" / ")].map(escape).join(" | ") + " | " + ids(row.evidence) + " |");
  out.push("", "## 已观察接口", "");
  for (const endpoint of data.endpoints) out.push("- " + escape(endpoint.endpoint) + " · " + endpoint.calls + " 次 · HTTP " + endpoint.statuses.join("/") + (endpoint.businessCodes.length ? " · 业务码 " + endpoint.businessCodes.map(escape).join("/") : "") + " · " + ids(endpoint.evidence));
  out.push("", "## 跨模块关系与落库复核", "");
  for (const item of data.shared) out.push("- 同值标识候选 " + ids([item.reference]) + " 见于 " + item.calls.map(call => escape(call.module) + " " + ids([call.id])).join("、") + "。需确认字段语义、实体与关系基数。");
  for (const item of analysis) out.push("- **" + escape(item.kind) + "** " + escape(item.text) + (item.evidence.length ? " · " + ids(item.evidence) : "") + (item.verify ? "。核对方式：" + escape(item.verify) : ""));
  if (!analysis.length) out.push("- 待确认实体边界、主键、字段精度、唯一约束与状态流转。原型中的接口和表结构属于设计建议。");
  return out.join("\n") + "\n";
}

export function csv(rows) {
  const columns = ["module", "scenario", "source", "label", "path", "area", "types", "visibility", "required", "unit", "evidence"];
  function cell(value) {
    const text = String(Array.isArray(value) ? value.join(" ") : value ?? "");
    return '"' + (/^[\s]*[=+\-@]|^[\t\r\n]/.test(text) ? "'" : "") + text.replace(/"/g, '""') + '"';
  }
  return "\uFEFF" + [columns.join(","), ...rows.map(row => columns.map(key => cell(row[key])).join(","))].join("\r\n");
}

export function validateAnalysis(response, data) {
  if (!Array.isArray(response?.conclusions) || response.conclusions.length > 200) throw Error("分析结果需要包含 conclusions 数组，最多 200 条。");
  const evidence = new Set(data.sessions.flatMap(session => [...session.steps, ...session.snapshots, ...session.requests].map(item => item.id)));
  return response.conclusions.map(item => {
    if (!["已观察", "推断", "待确认", "设计建议"].includes(item?.kind) || typeof item.text !== "string" ||
      !item.text.trim() || item.text.length > 1800 || !Array.isArray(item.evidence) ||
      item.evidence.some(id => !evidence.has(id)) || (!item.evidence.length && item.kind === "已观察") ||
      (!item.evidence.length && (typeof item.verify !== "string" || !item.verify.trim()))) throw Error("分析条目缺少有效证据或核对方式。");
    return { kind: item.kind, text: item.text, evidence: [...new Set(item.evidence)], verify: typeof item.verify === "string" ? item.verify.slice(0, 1500) : "" };
  });
}
