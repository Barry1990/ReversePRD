import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import { associations, cleanURL, createMask, networkEvidence, pageEvidence, sample, site } from "../extension/core.js";
import { bundle, csv, markdown, summarize, validateAnalysis } from "../extension/report.js";
import { handleRequest } from "../demo/server.mjs";

function request(url, method = "GET", payload) {
  return new Promise(resolve => {
    const req = Readable.from(payload ? [JSON.stringify(payload)] : []);
    Object.assign(req, { url, method });
    const result = {};
    handleRequest(req, {
      writeHead(status, headers) { Object.assign(result, { status, headers }); },
      end(body) { resolve({ ...result, body }); }
    });
  });
}

function har(url, method, payload, response) {
  return {
    request: { url: "http://127.0.0.1:4173" + url, method,
      postData: payload ? { mimeType: "application/json", text: JSON.stringify(payload) } : undefined },
    response: { status: response.status, content: { mimeType: "application/json", size: Buffer.byteLength(response.body) } },
    time: 20, getContent: callback => callback(response.body)
  };
}

test("scope and JSON sampling retain business references without saving submitted values", async () => {
  assert.equal(site("https://example.com:8080/orders"), "https://example.com:8080");
  assert.throws(() => site("https://user:pass@example.com"));
  assert.deepEqual(cleanURL("https://example.com/api/orders/123?token=secret&page=1").query, ["page"]);
  const mask = await createMask("test");
  const state = { budget: 2500, truncated: false };
  const result = await sample({
    id: 101, partnerId: "101", phone: "13900000000", token: "secret",
    nested: [{ authorization: "Bearer credential", cargoName: "actual name" }], rows: Array(25).fill(1)
  }, mask, state);
  assert.equal(result.id, result.partnerId);
  assert.equal(result.rows.length, 20);
  assert.equal(state.truncated, true);
  const encoded = JSON.stringify(result);
  for (const sensitive of ["13900000000", "secret", "authorization", "actual name"]) assert.ok(!encoded.includes(sensitive));
  const snapshot = await pageEvidence({
    kind: "snapshot", url: "https://example.com/orders?apikey=secret", data: {
      title: "Order details", fields: [{ name: "orderId", type: "hidden", defaultValue: "101" }]
    }
  }, mask);
  assert.equal(snapshot.data.fields[0].defaultValue, result.id);
});

test("demo order flow exports endpoints, business failures, conditional fields and a cross-module reference", async () => {
  const mask = await createMask("project");
  const orders = await request("/api/orders");
  const invalid = await request("/api/orders", "POST", { customerId: 201, cargoName: "DEMO", cargoWeight: 150 });
  assert.equal(JSON.parse(invalid.body).code, 42201);
  const submit = { customerId: 201, cargoName: "DEMO", cargoWeight: 30 };
  const saved = await request("/api/orders", "POST", submit);
  const id = JSON.parse(saved.body).data.id;
  const dispatch = { orderId: id };
  const dispatched = await request("/api/dispatches", "POST", dispatch);
  const orderRequest = await networkEvidence(har("/api/orders", "POST", submit, saved), mask, "saved", 1050);
  const dispatchRequest = await networkEvidence(har("/api/dispatches", "POST", dispatch, dispatched), mask, "sent", 2050);
  const failingRequest = await networkEvidence(har("/api/orders", "POST", submit, invalid), mask, "invalid", 1040);
  const orderList = await networkEvidence(har("/api/orders", "GET", undefined, orders), mask, "list", 1001);
  assert.equal(orderList.response.data.records[0].deptId, await mask(301));
  assert.equal(orderRequest.response.data.id, dispatchRequest.request.orderId);
  assert.equal(failingRequest.status, 200);
  assert.equal(failingRequest.businessCode, 42201);
  const url = cleanURL("http://127.0.0.1:4173/orders");
  const step = { kind: "step", id: "step", action: "click", time: 1000, url };
  const shape = visible => ({ fields: [{ name: "carrier", label: "承运商", selector: "#carrier", visible, type: "text" }], tables: [], feedback: [] });
  const first = summarize({ module: "订单", scenario: "新增", status: "complete" }, [step, orderRequest, failingRequest, orderList,
    { kind: "snapshot", id: "snapshot1", stepId: "step", url, data: shape(false) },
    { kind: "snapshot", id: "snapshot2", stepId: "step", url, data: shape(true) }]);
  const second = summarize({ module: "派车", scenario: "派车", status: "complete" }, [
    { ...step, id: "dispatch-step", time: 2000 }, dispatchRequest,
    { kind: "review", targetId: "sent", patch: { stepId: "" } }
  ]);
  const data = bundle({ name: "TMS", id: "project", secret: "key" }, [first, second]);
  assert.equal(first.requests[0].stepId, "step");
  assert.equal(second.requests[0].stepId, "");
  assert.ok(data.shared.some(value => value.reference === orderRequest.response.data.id));
  assert.ok(markdown(data).includes("条件控件「承运商」变为可见"));
  assert.ok(markdown(data).includes("42201"));
  assert.ok(csv(data.fields).includes("deptId"));
  assert.ok(!JSON.stringify(data).includes('"secret"'));
  assert.throws(() => validateAnalysis({ conclusions: [{ kind: "已观察", text: "bad", evidence: ["unknown"] }] }, data));
  assert.equal(validateAnalysis({ conclusions: [{ kind: "已观察", text: "已保存", evidence: ["saved"] }] }, data).length, 1);
});

test("response capture explicitly records missing and oversized evidence", async () => {
  const mask = await createMask("key");
  const input = har("/api/orders", "GET", undefined, { status: 200, body: "{}" });
  input.getContent = callback => callback(undefined);
  assert.equal((await networkEvidence(input, mask, "request", 0)).capture, "missing");
  input.response.content.size = 2 * 1024 * 1024;
  assert.equal((await networkEvidence(input, mask, "request", 0)).capture, "oversized");
  const steps = [{ time: 1000, id: "page", action: "page" }];
  assert.equal(associations({ time: 800 }, steps)[0].id, "page");
  assert.deepEqual(associations({ time: 16000 }, steps), []);
});
