const receivers = new Map();

function withinScope(value, scope) {
  try {
    const url = new URL(value);
    return scope.startsWith("file:") ? url.href.split(/[?#]/)[0] === scope : url.origin === scope;
  } catch {
    return false;
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "recorder" || port.sender?.id !== chrome.runtime.id || port.sender.tab) return;
  let binding;

  port.onMessage.addListener(async message => {
    try {
      if (message.kind === "target") {
        const tab = await chrome.tabs.get(message.tabId);
        port.postMessage({ kind: "reply", id: message.id, url: tab.url || "" });
        return;
      }
      if (message.kind === "detach") {
        if (binding && receivers.get(binding.tabId) === binding) {
          receivers.delete(binding.tabId);
          chrome.tabs.sendMessage(binding.tabId, { kind: "capture-stop", token: binding.token }, { frameId: 0 }).catch(() => {});
        }
        return;
      }
      if (message.kind === "mark" && binding) {
        await chrome.tabs.sendMessage(binding.tabId, { kind: "capture-mark", token: binding.token }, { frameId: 0 });
        port.postMessage({ kind: "reply", id: message.id });
        return;
      }
      if (message.kind === "mark") throw Error("页面采集尚未连接。");
      if (message.kind !== "attach") return;
      const { tabId, scope, token } = message;
      const tab = await chrome.tabs.get(tabId);
      if (!withinScope(tab.url, scope)) throw Error("当前页面超出该场景的授权范围。");
      binding = { tabId, scope, token, port };
      receivers.set(tabId, binding);
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      await chrome.tabs.sendMessage(tabId, { kind: "capture-start", token, scope }, { frameId: 0 });
      port.postMessage({ kind: "reply", id: message.id });
    } catch (error) {
      try { port.postMessage({ kind: "reply", id: message.id, error: error.message }); } catch {}
    }
  });

  port.onDisconnect.addListener(() => {
    if (!binding || receivers.get(binding.tabId) !== binding) return;
    receivers.delete(binding.tabId);
    chrome.tabs.sendMessage(binding.tabId, { kind: "capture-stop", token: binding.token }, { frameId: 0 }).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.kind === "wake") {
    sendResponse({ ok: true });
    return;
  }
  if (message.kind !== "page-evidence" || sender.frameId !== 0) return;
  const binding = receivers.get(sender.tab?.id);
  if (!binding || message.token !== binding.token || !withinScope(sender.url, binding.scope)) return;
  try {
    binding.port.postMessage({ kind: "page", token: message.token, payload: message.payload });
  } catch {}
});
