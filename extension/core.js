export const LIMIT = 1024 * 1024;
const credential = /password|passwd|passcode|pwd|secret|token|authorization|cookie|credential|api[_-]?key|session[_-]?id|验证码|密码|密钥/i;
const personal = /phone|mobile|email|address|identity|idcard|银行卡|手机号|身份证|地址|联系人/i;
const identifier = /^(id|number|no)$|(?:Id|No|Number)$|[_-](?:id|no|number)$/;
const enumKey = /^(status|state|type|code|success|enabled|eventType|errorCode|bizCode)$/i;

export function cleanText(value) {
  return String(value ?? "").slice(0, 500)
    .replace(/\bBearer\s+[^\s,]+|\beyJ[\w.-]{15,}/gi, "[已脱敏]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[邮箱]")
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\d{15,18}[Xx]?(?!\d)/g, "[已脱敏]");
}

export function site(value) {
  const url = new URL(value.trim());
  if (url.protocol === "file:") return url.href.split(/[?#]/)[0];
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error("请输入 HTTP、HTTPS 或已经授权的本地 HTML 地址。");
  return url.origin;
}

export function permissionPattern(scope) {
  if (scope.startsWith("file:")) return "file:///*";
  const url = new URL(scope);
  // Chrome match patterns grant by host. The recorder separately matches the exact origin, including port.
  return url.protocol + "//" + url.hostname + "/*";
}

export function cleanURL(value) {
  try {
    const url = new URL(value);
    const path = url.pathname.split("/").map(segment => {
      let decoded;
      try { decoded = decodeURIComponent(segment); } catch { return ":value"; }
      if (/^\d+$|^[A-Fa-f0-9-]{20,}$|^[A-Z]{1,6}\d{6,}$/.test(decoded)) return ":id";
      return /[@=]/.test(decoded) || credential.test(decoded) || decoded.length > 90 ? ":value" : cleanText(decoded);
    }).join("/");
    const query = [...new Set([...url.searchParams.keys()].filter(k => !credential.test(k)).map(cleanText))].sort();
    const route = /^#\/?[\w\u4e00-\u9fa5/-]+$/.test(url.hash) ? url.hash.replace(/\/\d{3,}(?=\/|$)/g, "/:id") : "";
    return { origin: url.protocol === "file:" ? "file:" : url.origin, path: url.protocol === "file:" ? "/" + path.split("/").at(-1) : path, route, query };
  } catch { return { origin: "", path: "", route: "", query: [] }; }
}

export function pageLabel(url) {
  return url.origin + url.path + url.route;
}

export async function createMask(secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return async value => {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(String(value))));
    return "ref_" + Array.from(bytes.slice(0, 9), byte => byte.toString(16).padStart(2, "0")).join("");
  };
}

export async function sample(value, mask, state = { truncated: false, budget: 2500 }, key = "", depth = 0) {
  if (credential.test(key)) return undefined;
  if (depth > 12 || --state.budget < 0) { state.truncated = true; return "[超限]"; }
  if (value === null || value === undefined) return value;
  if (personal.test(key)) return "[已脱敏]";
  if (Array.isArray(value)) {
    if (value.length > 20) state.truncated = true;
    const items = [];
    for (const member of value.slice(0, 20)) items.push(await sample(member, mask, state, key, depth + 1));
    return items;
  }
  if (typeof value === "object") {
    const result = Object.create(null);
    const keys = Object.keys(value);
    if (keys.length > 150) state.truncated = true;
    for (const name of keys.slice(0, 150)) {
      if (credential.test(name)) continue;
      const safeKey = cleanText(name).replace(/^\d{5,}$/, "[动态键]");
      result[safeKey] = await sample(value[name], mask, state, name, depth + 1);
    }
    return result;
  }
  if (identifier.test(key) && ["string", "number"].includes(typeof value)) return mask(value);
  if (typeof value === "number" && Math.abs(value) > 999999999 && !enumKey.test(key)) return "[数字]";
  if (typeof value !== "string") return value;
  if (enumKey.test(key) && /^[\w-]{1,24}$/.test(value) && !/^\d{10,}$/.test(value)) return cleanText(value);
  return value ? "[文本]" : "";
}

function cleanTree(value) {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(cleanTree);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanTree(item)]));
  return value;
}

export async function pageEvidence(payload, mask) {
  const data = cleanTree(payload.data);
  for (const [index, field] of (payload.data?.fields || []).entries()) {
    data.fields[index].defaultValue = await sample(field.defaultValue, mask, undefined, field.name || field.type);
  }
  const target = cleanTree(payload.target);
  if (target) delete target.defaultValue;
  return { ...payload, data, target, url: cleanURL(payload.url) };
}

function jsonBody(raw, state) {
  if (!raw) return undefined;
  if (raw.length > LIMIT || new TextEncoder().encode(raw).length > LIMIT) {
    state.truncated = true;
    return undefined;
  }
  try { return JSON.parse(raw); } catch { state.invalid = true; return undefined; }
}

async function responseContent(entry) {
  if (typeof entry.getContent !== "function") return { unavailable: true };
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ unavailable: true }), 4000);
    try {
      entry.getContent((body, encoding) => {
        clearTimeout(timer);
        if (typeof body !== "string" || !body.length) return resolve({ unavailable: true });
        if (encoding === "base64") {
          if (body.length > Math.ceil(LIMIT * 4 / 3) + 4) return resolve({ oversized: true });
          try { body = new TextDecoder().decode(Uint8Array.from(atob(body), byte => byte.charCodeAt(0))); }
          catch { return resolve({ unavailable: true }); }
        }
        resolve({ body });
      });
    } catch {
      clearTimeout(timer);
      resolve({ unavailable: true });
    }
  });
}

export async function networkEvidence(entry, mask, id, started) {
  const request = entry.request;
  const response = entry.response;
  const target = cleanURL(request.url);
  const status = response.status || 0;
  const mime = String(response.content?.mimeType || "").split(";")[0].slice(0, 80);
  const json = /(?:^|[+/])json$/i.test(mime);
  const background = /\b(heartbeat|telemetry|analytics|metrics|ping|poll)\b/i.test(target.path) ||
    (!json && (/(?:javascript|css|html|font|image|audio|video)/i.test(mime) || /\.(?:js|css|png|svg|ico|woff2?)$/i.test(target.path)));
  const requestState = { truncated: false, budget: 2500 };
  const raw = request.postData?.text;
  const requestMime = request.postData?.mimeType || "";
  const requestData = /json/i.test(requestMime) || (!requestMime && /^\s*[{[]/.test(raw || "")) ? jsonBody(raw, requestState) : undefined;
  const requestSample = await sample(requestData, mask, requestState);
  const query = Object.fromEntries(target.query.map(name => [name, "[参数]"]));
  const responseState = { truncated: false, budget: 2500 };
  let capture = status ? "unsupported" : "failed-or-cancelled";
  let responseSample;
  let businessCode;
  let messagePresent = false;
  if (json && status) {
    const size = response.content?.size;
    const received = size > LIMIT ? { oversized: true } : await responseContent(entry);
    if (received.oversized) capture = "oversized";
    else if (received.unavailable) capture = "missing";
    else {
      const parsed = jsonBody(received.body, responseState);
      responseSample = await sample(parsed, mask, responseState);
      businessCode = responseSample?.code ?? responseSample?.bizCode ?? responseSample?.errorCode;
      messagePresent = Boolean(parsed?.message || parsed?.msg || parsed?.error);
      capture = responseState.invalid ? "invalid-json" : responseState.truncated ? "truncated" : "captured";
    }
  }
  return { kind: "network", id, time: started, method: request.method, url: target, query, status, mime, duration: Math.max(0, entry.time || 0),
    request: requestSample, response: responseSample, capture, requestTruncated: requestState.truncated,
    requestCapture: requestSample !== undefined ? "captured" : requestState.truncated ? "oversized" : requestState.invalid ? "invalid-json" : request.postData ? "unsupported" : "empty",
    businessCode, messagePresent, background };
}

export function associations(request, steps) {
  const preceding = steps.filter(step => step.time <= request.time && request.time - step.time < 12000);
  const candidates = preceding.sort((a, b) => b.time - a.time || (b.order || 0) - (a.order || 0)).slice(0, 4);
  const page = steps.find(step => ["page", "route"].includes(step.action) && step.time >= request.time && step.time - request.time <= 3000);
  if (!candidates.length && page) candidates.push(page);
  return candidates.map(step => ({
    id: step.id, reason: step.time > request.time ? "请求先于页面快照" : "请求在步骤后 " + (request.time - step.time) + " ms 发出"
  }));
}

export function paths(value, prefix = "$", output = new Map()) {
  if (Array.isArray(value)) {
    if (!value.length) output.set(prefix, new Set(["array"]));
    for (const item of value) paths(item, prefix + "[*]", output);
  } else if (value && typeof value === "object") {
    if (!Object.keys(value).length) output.set(prefix, new Set(["object"]));
    for (const [key, item] of Object.entries(value)) paths(item, prefix + (/^[\w$]+$/.test(key) ? "." + key : "[" + JSON.stringify(key) + "]"), output);
  } else if (value !== undefined) {
    if (!output.has(prefix)) output.set(prefix, new Set());
    output.get(prefix).add(value === null ? "null" : typeof value);
  }
  return output;
}
