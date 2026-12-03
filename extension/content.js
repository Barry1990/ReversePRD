(() => {
  if (globalThis.reversePRDCapture) return;
  globalThis.reversePRDCapture = true;
  const fields = "input, select, textarea, [contenteditable=true], [role=combobox], [role=textbox]";
  const controls = "button, a[href], [role=button], [role=menuitem], input, select, textarea, label, summary";
  const sensitive = /password|passwd|pwd|passcode|secret|token|authorization|cookie|sessionid|creditcard|密码|口令|验证码|密钥/i;
  let session;
  let previousRoute;
  let activeStep;
  let stableTimer;
  let routeTimer;
  let observer;
  let stableUntil;

  function formItemLabel(element) {
    const item = element.closest(".el-form-item, .ant-form-item, .n-form-item, .arco-form-item");
    const labelEl = item?.querySelector(".el-form-item__label, .ant-form-item-label label, .ant-form-item-label, .n-form-item-label, .arco-form-item-label, label");
    return (labelEl?.textContent || "").replace(/^\s*\*+|\s*[:：]\s*$/g, "").trim();
  }

  function label(element) {
    if (!element) return "";
    const referenced = (element.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => document.getElementById(id)?.textContent).filter(Boolean).join(" ");
    const isField = element.matches(fields);
    return (element.getAttribute("aria-label") || referenced || Array.from(element.labels || [], item => item.textContent).join(" ") ||
      (isField ? formItemLabel(element) : "") || element.getAttribute("title") || (isField ? "" : element.textContent) ||
      element.getAttribute("placeholder") || element.getAttribute("name") || element.id || element.tagName).trim().slice(0, 120);
  }

  function selector(element) {
    if (element.id) return "#" + CSS.escape(element.id);
    const name = element.getAttribute("name");
    if (name) return element.localName + "[name=" + JSON.stringify(name) + "]";
    const path = [];
    for (let node = element; node && path.length < 4; node = node.parentElement) {
      const position = Array.from(node.parentElement?.children || []).filter(sibling => sibling.localName === node.localName).indexOf(node) + 1;
      path.unshift(node.localName + (position > 0 ? ":nth-of-type(" + position + ")" : ""));
    }
    return path.join(" > ");
  }

  function visible(element) {
    return !!element.getClientRects().length && getComputedStyle(element).visibility === "visible" && !element.closest("[aria-hidden=true], [hidden], dialog:not([open])");
  }

  function describe(element, kind) {
    const name = element.getAttribute("name") || element.id || "";
    const text = label(element);
    const type = element.getAttribute("type") || element.getAttribute("role") || element.localName;
    if (type === "password" || sensitive.test(name + " " + text + " " + element.autocomplete)) return null;
    const area = element.closest("form, fieldset, [role=dialog], dialog, aside, section, table, [role=grid], [role=search]");
    return {
      kind, name, label: text, type, selector: selector(element),
      area: area ? label(area.querySelector("legend,h1,h2,h3,caption,.el-dialog__title,.ant-modal-title")) || area.getAttribute("aria-label") || selector(area) : "",
      visible: visible(element), disabled: element.matches(":disabled,[aria-disabled=true]"),
      required: element.matches("[required],[aria-required=true]") || !!element.closest(".el-form-item.is-required") || !!element.closest(".ant-form-item")?.querySelector(".ant-form-item-required"),
      readonly: element.matches("[readonly],[aria-readonly=true]"),
      placeholder: element.getAttribute("placeholder") || "",
      invalid: element.matches("[aria-invalid=true]") || (element.validity?.valid === false && !!element.value),
      unit: text.match(/[（(](吨|kg|t|元|公里|km|%)[）)]/i)?.[1] || "",
      defaultValue: type === "hidden" ? element.value : type === "number" && element.defaultValue !== "" ? Number(element.defaultValue) :
        ["checkbox", "radio"].includes(type) ? element.defaultChecked : undefined
    };
  }

  function snapshot() {
    const inputs = Array.from(document.querySelectorAll(fields)).slice(0, 220).map(el => describe(el, "field")).filter(Boolean);
    const tables = Array.from(document.querySelectorAll("table,[role=grid],[role=table]")).slice(0, 20).map(table => ({
      selector: selector(table), label: label(table.querySelector("caption")) || table.getAttribute("aria-label") || "",
      columns: Array.from(table.querySelectorAll("thead th,[role=columnheader],.vxe-header--column .vxe-cell--title")).slice(0, 64).map(el => describe(el, "column")).filter(col => col && col.label),
      rowCount: table.querySelectorAll("tbody tr,[role=row]").length,
      sample: Array.from(table.querySelectorAll("tbody tr")).slice(0, 3).map(row => Array.from(row.cells).slice(0, 64).map(cell => {
        const value = cell.textContent.trim();
        return /^-?\d{1,6}(\.\d{1,4})?$/.test(value) ? Number(value) : value ? "[文本]" : "";
      }))
    }));
    const headings = Array.from(document.querySelectorAll("h1,h2,h3,[role=heading],[aria-label*=breadcrumb i] a")).filter(visible).slice(0, 32).map(label).filter(Boolean);
    const actions = Array.from(document.querySelectorAll("button,[role=button],[role=menuitem],nav a")).filter(visible).slice(0, 80).map(el => describe(el, "action")).filter(Boolean);
    const regions = Array.from(document.querySelectorAll("dialog,[role=dialog],aside,[role=search],fieldset")).slice(0, 32).map(el => ({
      selector: selector(el), label: label(el.querySelector("h1,h2,h3,legend")) || el.getAttribute("aria-label") || "", visible: visible(el)
    }));
    const feedback = Array.from(document.querySelectorAll("[role=alert],[aria-live=assertive]")).filter(visible).slice(0, 12).map(label).filter(Boolean);
    const limits = [];
    if (document.querySelector("iframe")) limits.push("当前快照只覆盖顶层页面");
    if (document.querySelector("canvas")) limits.push("画布内容需人工补录");
    if (document.querySelectorAll(fields).length > inputs.length) limits.push("部分控件被过滤或达到快照上限");
    if (tables.length) limits.push("表格样本来自当前渲染范围");
    return { title: document.title.slice(0, 160), headings, areas: regions, fields: inputs, tables, actions, feedback, limits };
  }

  function allowed() {
    if (!session) return false;
    return session.scope.startsWith("file:") ? location.href.split(/[?#]/)[0] === session.scope : location.origin === session.scope;
  }

  function send(payload) {
    if (allowed()) chrome.runtime.sendMessage({
      kind: "page-evidence", token: session.token, payload: { ...payload, time: Date.now(), url: location.href }
    }).catch(() => {});
  }

  function schedule() {
    clearTimeout(stableTimer);
    const stepId = activeStep;
    stableTimer = setTimeout(() => {
      if (allowed() && stepId) send({ kind: "snapshot", stepId, data: snapshot() });
    }, Math.min(350, Math.max(0, stableUntil - Date.now())));
  }

  function step(type, target) {
    if (!allowed()) return;
    activeStep = crypto.randomUUID();
    stableUntil = Date.now() + 1400;
    send({ kind: "step", id: activeStep, action: type, target });
    schedule();
  }

  function action(event) {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const element = event.target.closest(event.type === "submit" ? "form" : controls);
    if (!element || (event.type === "click" && element.matches(fields))) return;
    const target = describe(element, "target");
    if (target) step(event.type, target);
  }

  function detectRoute() {
    if (previousRoute === location.href) return;
    previousRoute = location.href;
    step("route");
  }

  function stop() {
    session = null;
    clearTimeout(stableTimer);
    clearInterval(routeTimer);
    observer?.disconnect();
    for (const event of ["click", "change", "submit"]) document.removeEventListener(event, action, true);
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message.kind === "capture-stop" && message.token === session?.token) stop();
    if (message.kind === "capture-start") {
      if (message.token === session?.token) return;
      stop();
      session = { token: message.token, scope: message.scope };
      previousRoute = location.href;
      for (const event of ["click", "change", "submit"]) document.addEventListener(event, action, true);
      routeTimer = setInterval(detectRoute, 300);
      observer = new MutationObserver(() => { if (Date.now() < stableUntil) schedule(); });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      step("page");
    }
    if (message.kind === "capture-mark" && message.token === session?.token) step("manual");
  });
})();
