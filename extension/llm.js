const SYSTEM_PROMPT = `你是一名资深 B 端产品经理，擅长通过系统录制证据逆向还原业务需求并撰写高质量 PRD。
请严格基于用户提供的两份材料撰写最终的《业务需求文档（PRD）》：
1. 录制摘要（PRD.md）：包含操作步骤、条件控件显隐/禁用变化、页面反馈、接口汇总与跨模块引用。
2. 字段字典（字段.csv）：包含页面与接口中采集到的字段名称、路径、区域、类型、可见性、必填与单位。

撰写要求：
- 事实为本：严格依据输入材料还原业务逻辑，严禁凭空编造未出现的字段、接口、状态或规则。
- 字段语义对齐与中文释义：主动将页面表单标签、表头中文名与接口英文变量做对应；对于标注为「未按字段名匹配 DOM」或仅在接口中出现的英文变量（如 \`cargoWeight\`、\`expectedVehicleLength\`），必须结合业务上下文和英文命名给出准确的中文业务含义并标明「[语义推断]」，避免只列裸英文变量。\`code\`、\`msg\`、\`pageNum\`、\`pageSize\` 等通用框架/分页字段可合并简述，重点突出核心业务字段。
- 证据可追溯：关键结论、交互规则和异常处理后尽量保留原始证据编号（如 \`E2\`、\`E14\` 或 \`N-...\`）。
- 明确待确认项：材料中无法确定的规则（如数据持久化、边界值、权限角色、并发控制、关系基数等）必须标注「[待确认]」并给出具体核对方式。
- 语言专业精炼，使用标准 Markdown 排版，可直接用于研发与测试评审。

请按以下结构输出最终业务 PRD：
# <项目名> 业务需求文档（PRD）

## 1. 业务概述与模块范围
- 简述业务目标、覆盖模块与核心场景。

## 2. 核心业务流程
- 按业务阶段梳理主流程与异常分支，说明每一步的用户动作、系统响应与接口触发关系。

## 3. 功能与交互规则
- 分模块/页面阐述查询条件、表单提交、条件显隐规则（如某字段何时显示/隐藏或禁用）、前后端校验逻辑及业务错误码处理。

## 4. 字段规范字典
- 用 Markdown 表格整合核心业务字段：字段名称、英文标识/路径、所属区域、数据类型、是否必填、单位/约束、来源与说明。

## 5. 接口清单与跨模块关联
- 列出关键业务接口（方法、路径、状态码/业务码、用途）及跨模块共享标识的数据流转关系。

## 6. 待确认事项与测试验收要点
- 列出需要业务/开发确认的问题清单，以及核心验收用例。`;

export function normalizeBaseUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) throw Error("请填写大模型接口地址。");
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw Error("大模型接口地址仅支持 HTTP 或 HTTPS。");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw Error("大模型接口地址不能包含账号、查询参数或片段。");
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const basePath = cleanPath.endsWith("/v1") ? cleanPath : cleanPath + "/v1";
  return { origin: url.origin, baseUrl: url.origin + basePath };
}

export function parseModels(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  const names = list.map(item => (typeof item === "string" ? item : item?.id)).filter(id => typeof id === "string" && id.trim());
  return [...new Set(names.map(name => name.trim()))];
}

const NOISE_FIELD_RE = /(?:^|\.)(code|msg|pageNum|pageSize|size|startRow|endRow|pages|prePage|nextPage|isFirstPage|isLastPage|hasPreviousPage|hasNextPage|navigatePages|navigatepageNums\[\*\]|navigateFirstPage|navigateLastPage|creator|creatorId|creatorType|createTime|modifier|modifierId|modifierType|modifyTime|delFlag|sysOperator)$/i;

function parseCsvLine(line) {
  const cells = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && inQuotes && line[i + 1] === '"') { current += '"'; i++; }
    else if (ch === '"') inQuotes = !inQuotes;
    else if (ch === "," && !inQuotes) { cells.push(current); current = ""; }
    else current += ch;
  }
  cells.push(current);
  return cells;
}

export function compactContext(reportMarkdown, fieldsCsv) {
  const cleanMd = String(reportMarkdown || "")
    .replace(/\s*·\s*(?:`[NE]-[^`]+`(?:、`[NE]-[^`]+`)*)/g, "")
    .replace(/`[NE]-[a-f0-9-]{8,}`(?:、`[NE]-[a-f0-9-]{8,}`)*/gi, "")
    .replace(/未按字段名匹配 DOM/g, "待映射")
    .split(/\r?\n/)
    .filter(line => {
      if (!line.startsWith("|")) return true;
      const cells = line.split("|").map(s => s.trim());
      const fieldCell = cells[3] || "";
      return !NOISE_FIELD_RE.test(fieldCell.replace(/^\$\./, ""));
    })
    .join("\n")
    .trim();

  const csvLines = String(fieldsCsv || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  const seenFields = new Set();
  const compactCsv = [];
  for (let i = 0; i < csvLines.length; i++) {
    const line = csvLines[i];
    if (i === 0) {
      compactCsv.push("module,source,label,path,area,types,visibility,required,unit");
      continue;
    }
    const [mod, , src, label, path, area, types, vis, req, unit] = parseCsvLine(line);
    if (!path || NOISE_FIELD_RE.test(path.replace(/^\$\./, ""))) continue;
    const key = [src, label, path].join("|");
    if (seenFields.has(key)) continue;
    seenFields.add(key);
    compactCsv.push([mod, src, label, path, area, types, vis === "未按字段名匹配 DOM" ? "待映射" : vis, req, unit].join(","));
  }
  return { cleanMd, compactCsv: compactCsv.join("\n") };
}

export function buildPrdMessages(projectName, reportMarkdown, fieldsCsv) {
  const { cleanMd, compactCsv } = compactContext(reportMarkdown, fieldsCsv);
  const userContent = [
    `项目名称：${projectName || "未命名项目"}`,
    "",
    "以下是去噪后的录制摘要（已省略分页/审计等通用样板字段）：",
    "```markdown",
    cleanMd,
    "```",
    "",
    "以下是去重后的字段清单：",
    "```csv",
    compactCsv,
    "```",
    "",
    "请严格依据以上材料，生成业务 PRD。特别注意：第 4 节「字段规范字典」必须把每个核心英文变量（如 cargoWeight、orderNumber 等）给出准确的中文业务名称与说明，并与页面表头/标签（如有）对应起来。"
  ].join("\n");
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userContent }
  ];
}

function buildHeaders(apiKey, withBody = false) {
  const headers = {};
  if (withBody) headers["Content-Type"] = "application/json";
  const key = String(apiKey || "").trim();
  if (key) headers.Authorization = "Bearer " + key;
  return headers;
}

export async function fetchModels({ baseUrl, apiKey, fetchImpl = fetch }) {
  const response = await fetchImpl(baseUrl + "/models", {
    method: "GET",
    headers: buildHeaders(apiKey),
    credentials: "omit",
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw Error("获取模型列表失败：HTTP " + response.status);
  const models = parseModels(await response.json());
  if (!models.length) throw Error("模型列表为空，请检查服务配置。");
  return models;
}

export async function generateBusinessPrd({ baseUrl, apiKey, model, projectName, reportMarkdown, fieldsCsv, fetchImpl = fetch }) {
  const selected = String(model || "").trim();
  if (!selected) throw Error("请先获取并选择一个模型。");
  const response = await fetchImpl(baseUrl + "/chat/completions", {
    method: "POST",
    headers: buildHeaders(apiKey, true),
    credentials: "omit",
    signal: AbortSignal.timeout(180000),
    body: JSON.stringify({
      model: selected,
      temperature: 0.2,
      messages: buildPrdMessages(projectName, reportMarkdown, fieldsCsv)
    })
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw Error("大模型生成失败：HTTP " + response.status + (detail ? " · " + detail.slice(0, 120) : ""));
  }
  const result = await response.json();
  const content = result?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw Error("大模型返回内容为空。");
  }
  return content.trim();
}
