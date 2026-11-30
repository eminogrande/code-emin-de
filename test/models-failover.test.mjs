import assert from "node:assert/strict";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
  attachOpenWeightsFailover,
  createOpenModels,
  isFailoverEligibleError,
  listWorkerModelChoices,
  MODEL_PROVIDERS,
  ORCHESTRATOR_MODEL,
  refreshModelCatalog,
  ROUTER_PAYMENTREQUIRED_BASE_URL,
  ROUTER_PAYMENTREQUIRED_MODELS,
} from "../src/models.mjs";

function routerKey(t) {
  const previous = process.env.ROUTER_PAYMENTREQUIRED_API_KEY;
  process.env.ROUTER_PAYMENTREQUIRED_API_KEY = "test-router-key";
  t.after(() => {
    if (previous === undefined) delete process.env.ROUTER_PAYMENTREQUIRED_API_KEY;
    else process.env.ROUTER_PAYMENTREQUIRED_API_KEY = previous;
  });
}

test("1. failover accepts billing/outage errors but never retries an oversized request", () => {
  assert.equal(isFailoverEligibleError('HTTP 402: {"error":{"code":"billing_error"}}'), true);
  assert.equal(isFailoverEligibleError("HTTP 503 Service Unavailable"), true);
  assert.equal(isFailoverEligibleError("Provider is not configured: paymentrequired"), true);
  assert.equal(isFailoverEligibleError('413 {"message":"Request too large"}'), false);
  assert.equal(isFailoverEligibleError("Invalid JSON schema in tool parameter"), false);
});

test("2. orchestrator failover stays inside PaymentRequired Router on equivalent Kimi highspeed", async (t) => {
  routerKey(t);
  let primaryCalls = 0;
  const router = fauxProvider({ provider: "paymentrequired", models: [{ id: "k3.1-pro" }, { id: "k3.1-pro-highspeed" }] });
  router.setResponses([
    () => {
      primaryCalls += 1;
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "402 insufficient credits" });
    },
    fauxAssistantMessage([fauxText("KIMI_HIGHSPEED_OK")]),
  ]);
  const models = createModels();
  models.setProvider(router.provider);
  attachOpenWeightsFailover(models, { cooldownMs: 60_000 });

  const msg = await models.completeSimple(models.getModel("paymentrequired", "k3.1-pro"), {
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(msg.stopReason, "stop");
  assert.equal(msg.provider, "paymentrequired");
  assert.equal(msg.model, "k3.1-pro-highspeed");
  assert.equal(msg.content[0].text, "KIMI_HIGHSPEED_OK");
  assert.equal(primaryCalls, 1);
});

test("3. HTTP 413 returns directly without retrying the same request on another model", async (t) => {
  routerKey(t);
  let calls = 0;
  const router = fauxProvider({ provider: "paymentrequired", models: [{ id: "k3.1-pro" }, { id: "k3.1-pro-highspeed" }] });
  router.setResponses([
    () => {
      calls += 1;
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: '413 {"message":"Request too large"}' });
    },
    () => {
      calls += 1;
      return fauxAssistantMessage([fauxText("SHOULD_NOT_RUN")]);
    },
  ]);
  const models = createModels();
  models.setProvider(router.provider);
  attachOpenWeightsFailover(models);

  const msg = await models.completeSimple(models.getModel("paymentrequired", "k3.1-pro"), {
    messages: [{ role: "user", content: "oversized" }],
  });
  assert.equal(msg.stopReason, "error");
  assert.match(msg.errorMessage, /413|Request too large/);
  assert.equal(calls, 1);
});

test("4. one live endpoint supplies the complete open-weights inventory and real model limits", async (t) => {
  routerKey(t);
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return Response.json({ data: [
      { id: "qwen3.9-new", name: "Qwen New", context_length: 262144, max_completion_tokens: 32768, supported_parameters: ["reasoning"] },
      { id: "deepseek-v5-new", name: "DeepSeek New", context_length: 500000, top_provider: { max_completion_tokens: 24000 }, architecture: { input_modalities: ["text"] } },
      { id: "k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed", context_length: 1048576, max_completion_tokens: 65536 },
      { id: "claude-proprietary", context_length: 200000 },
      { id: "auto", context_length: 1048576 },
    ] });
  };
  const models = createOpenModels({ enableFailover: false, fetchImpl });
  const catalog = await refreshModelCatalog(models);
  assert.deepEqual(catalog.errors, {});
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${ROUTER_PAYMENTREQUIRED_BASE_URL}/models`);
  assert.equal(requests[0].options.headers.Authorization, "Bearer test-router-key");
  assert.deepEqual(MODEL_PROVIDERS, ["paymentrequired"]);
  assert.deepEqual(models.getProviders().map((p) => p.id), ["paymentrequired"]);
  assert.equal(models.getModel("paymentrequired", "qwen3.9-new").contextWindow, 262144);
  assert.equal(models.getModel("paymentrequired", "qwen3.9-new").maxTokens, 32768);
  assert.equal(models.getModel("paymentrequired", "deepseek-v5-new").maxTokens, 24000);
  assert.equal(models.getModel("paymentrequired", "k3.1-pro-highspeed").contextWindow, 1048576);
  assert.equal(models.getModel("paymentrequired", "claude-proprietary"), undefined);
  assert.equal(models.getModel("paymentrequired", "auto"), undefined);
  assert.equal(models.getModel("paymentrequired", "glm-5.3-abliterated"), undefined, "successful refresh removes stale fallback IDs");
  assert.equal(listWorkerModelChoices(models).some((m) => m.modelId === "k3.1-pro"), false, "forced runtime orchestrator is not advertised as available worker inventory");
  assert.equal(models.getModel("llmgateway", "kimi-k3.1-pro"), undefined);
  assert.equal(models.getModel("allmodels", "moonshotai/kimi-k3.1-pro-abliterated"), undefined);
  assert.equal(models.getModel("local-llama", "local-failsafe"), undefined);
  assert.equal(models.getModel(ORCHESTRATOR_MODEL.provider, ORCHESTRATOR_MODEL.modelId).contextWindow, 1048576);
  assert.ok(listWorkerModelChoices(models).some((m) => m.modelId === "qwen3.9-new"));
});

test("5. catalog outages retain the last known router inventory and expose the error", async (t) => {
  routerKey(t);
  const fetchImpl = async () => { throw new Error("catalog offline"); };
  const models = createOpenModels({ enableFailover: false, fetchImpl });
  const before = listWorkerModelChoices(models);
  const catalog = await refreshModelCatalog(models);
  assert.match(catalog.errors.paymentrequired, /catalog offline/);
  assert.deepEqual(catalog.models, before);
  assert.equal(before.length > 0, true);
  assert.equal(ROUTER_PAYMENTREQUIRED_MODELS.find((m) => m.id === "k3.1-pro").contextWindow, 1048576);
});

test("6. max reasoning is preserved and no secondary-provider credentials are needed", async (t) => {
  routerKey(t);
  const models = createOpenModels({ enableFailover: false });
  for (const id of ["k3.1-pro", "deepseek-v4.1-flash-abliterated"]) {
    const model = models.getModel("paymentrequired", id);
    let captured = null;
    const stream = models.streamSimple(model, { messages: [{ role: "user", content: "hi" }] }, {
      reasoning: "max",
      onPayload(payload) { captured = payload; return payload; },
      fetch: async () => new Response("abort", { status: 400 }),
    });
    await stream.result();
    assert.deepEqual(captured?.reasoning, { effort: "max" }, id);
    assert.notEqual(captured?.max_tokens, 8192);
  }
  assert.equal(models.getModel("paymentrequired", "k3.1-pro").baseUrl, "https://router.paymentrequired.com/v1");
});
