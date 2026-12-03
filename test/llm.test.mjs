import test from "node:test";
import assert from "node:assert/strict";
import { buildPrdMessages, fetchModels, generateBusinessPrd, normalizeBaseUrl, parseModels } from "../extension/llm.js";

test("normalizeBaseUrl supports LAN HTTP/HTTPS and normalizes /v1 suffix", () => {
  assert.deepEqual(normalizeBaseUrl("http://192.168.1.50:11434"), {
    origin: "http://192.168.1.50:11434",
    baseUrl: "http://192.168.1.50:11434/v1"
  });
  assert.deepEqual(normalizeBaseUrl("http://192.168.1.50:8000/v1/"), {
    origin: "http://192.168.1.50:8000",
    baseUrl: "http://192.168.1.50:8000/v1"
  });
  assert.deepEqual(normalizeBaseUrl("https://llm.internal/openai/v1"), {
    origin: "https://llm.internal",
    baseUrl: "https://llm.internal/openai/v1"
  });
  assert.throws(() => normalizeBaseUrl("ftp://192.168.1.50/v1"));
  assert.throws(() => normalizeBaseUrl("http://user:pass@192.168.1.50/v1"));
});

test("parseModels extracts unique model ids from OpenAI and array payloads", () => {
  assert.deepEqual(parseModels({ data: [{ id: "qwen2.5:14b" }, { id: "qwen2.5:14b" }, { id: "deepseek-r1" }] }), [
    "qwen2.5:14b",
    "deepseek-r1"
  ]);
  assert.deepEqual(parseModels(["llama3.1", { id: "mistral" }]), ["llama3.1", "mistral"]);
});

test("buildPrdMessages embeds PRD.md and fields.csv into user prompt", () => {
  const messages = buildPrdMessages("TMS 演示", "# 报告内容", "module,scenario\n订单,新增");
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /业务需求文档（PRD）/);
  assert.equal(messages[1].role, "user");
  assert.match(messages[1].content, /TMS 演示/);
  assert.match(messages[1].content, /# 报告内容/);
  assert.match(messages[1].content, /module,scenario/);
});

test("fetchModels and generateBusinessPrd call OpenAI-compatible endpoints", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith("/models")) {
      return { ok: true, json: async () => ({ data: [{ id: "qwen2.5:32b" }] }) };
    }
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: "# TMS 业务 PRD\n\n## 1. 业务概述" } }] })
    };
  };

  const models = await fetchModels({ baseUrl: "http://192.168.1.50:11434/v1", apiKey: "", fetchImpl });
  assert.deepEqual(models, ["qwen2.5:32b"]);
  assert.equal(calls[0].options.headers.Authorization, undefined);

  const prd = await generateBusinessPrd({
    baseUrl: "http://192.168.1.50:11434/v1",
    apiKey: "secret-key",
    model: "qwen2.5:32b",
    projectName: "TMS",
    reportMarkdown: "# MD",
    fieldsCsv: "a,b",
    fetchImpl
  });
  assert.match(prd, /# TMS 业务 PRD/);
  assert.equal(calls[1].url, "http://192.168.1.50:11434/v1/chat/completions");
  assert.equal(calls[1].options.headers.Authorization, "Bearer secret-key");
  const body = JSON.parse(calls[1].options.body);
  assert.equal(body.model, "qwen2.5:32b");
  assert.equal(body.messages.length, 2);
});
