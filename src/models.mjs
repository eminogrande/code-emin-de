import { AssistantMessageEventStream, createModels, envApiKeyAuth } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

export const MODEL_PROVIDERS = Object.freeze(["paymentrequired"]);
export const ORCHESTRATOR_MODEL = Object.freeze({ provider: "paymentrequired", modelId: "k3.1-pro" });
export const ORCHESTRATOR_CONTEXT_WINDOW = 1_048_576;
export const ROUTER_PAYMENTREQUIRED_BASE_URL = "https://router.paymentrequired.com/v1";

const routerModel = (id, name, opts = {}) => ({
  id,
  name,
  contextWindow: opts.contextWindow || ORCHESTRATOR_CONTEXT_WINDOW,
  maxTokens: opts.maxTokens || 65536,
  reasoning: opts.reasoning !== false,
  input: opts.image ? ["text", "image"] : ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

export const ROUTER_PAYMENTREQUIRED_MODELS = [
  routerModel("k3.1-pro", "Kimi K3.1 Pro · router", { image: true, maxTokens: 131072 }),
  routerModel("k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed · router", { image: true, maxTokens: 131072 }),
  routerModel("k3", "Kimi K3 · router", { image: true, maxTokens: 131072 }),
  routerModel("kimi-for-coding", "Kimi for Coding · router"),
  routerModel("kimi-for-coding-highspeed", "Kimi for Coding Highspeed · router", { contextWindow: 262144 }),
  routerModel("deepseek-v4.1-flash-abliterated", "DeepSeek V4.1 Flash Abliterated · router"),
  routerModel("glm-5.3-abliterated", "GLM-5.3 Abliterated · router"),
  routerModel("glm-5.3-flash-abliterated", "GLM-5.3 Flash Abliterated · router"),
  routerModel("cohere/north-mini-code:free", "Cohere North Mini Code · free", { contextWindow: 262144, reasoning: false }),
  routerModel("dots-studio/dots-3-note-preview:free", "Dots 3 Note Preview · free", { contextWindow: 262144, reasoning: false }),
  routerModel("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "Nemotron 3 Nano Omni 30B A3B · free", { contextWindow: 262144, image: true }),
  routerModel("nvidia/nemotron-3-ultra-550b-a55b:free", "Nemotron 3 Ultra 550B A55B · free", { contextWindow: 262144 }),
  routerModel("nvidia/nemotron-3.5-lightning:free", "Nemotron 3.5 Lightning · free", { contextWindow: 262144 }),
];

const MAX_THINKING_LEVEL_MAP = { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const OPEN_WEIGHTS_ID = /kimi|moonshot|deepseek|glm|z-ai|qwen|nemotron|nvidia|minimax|muse|cohere|north|dots|mistral|mixtral|llama|gemma|phi|gpt-oss|abliterated|lfm|^k3(?:[.-]|$)/i;

function positiveNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function runtimeModel(baseUrl, spec) {
  return {
    ...spec,
    api: "openai-completions",
    provider: "paymentrequired",
    baseUrl,
    type: "chat",
    ...(spec.reasoning ? { thinkingLevelMap: MAX_THINKING_LEVEL_MAP } : {}),
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      thinkingFormat: "openrouter",
      requiresReasoningContentOnAssistantMessages: true,
      supportsStrictMode: false,
    },
  };
}

function catalogModel(baseUrl, raw, fallback) {
  const id = String(raw?.id || "").trim();
  if (!id || id === "auto" || !OPEN_WEIGHTS_ID.test(id)) return null;
  const previous = fallback.get(id);
  const supported = Array.isArray(raw?.supported_parameters) ? raw.supported_parameters : [];
  const modalities = raw?.architecture?.input_modalities;
  return runtimeModel(baseUrl, {
    id,
    name: String(raw?.name || previous?.name || id),
    contextWindow: positiveNumber(raw?.context_length, raw?.contextWindow, raw?.top_provider?.context_length, previous?.contextWindow, 262144),
    maxTokens: positiveNumber(raw?.max_completion_tokens, raw?.maxTokens, raw?.top_provider?.max_completion_tokens, previous?.maxTokens, 65536),
    reasoning: supported.length ? supported.some((p) => /reasoning|thinking/.test(p)) : previous?.reasoning !== false,
    input: Array.isArray(modalities) && modalities.length ? modalities.filter((m) => m === "text" || m === "image") : previous?.input || ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
}

function wrapApiWithPayload(payloadPatch) {
  const base = openAICompletionsApi();
  return {
    ...base,
    streamSimple(model, context, options) {
      const prevOnPayload = options?.onPayload;
      return base.streamSimple(model, context, {
        ...options,
        onPayload(payload, currentModel) {
          const next = payloadPatch(payload, currentModel) ?? payload;
          return prevOnPayload ? prevOnPayload(next, currentModel) : next;
        },
      });
    },
  };
}

function paymentRequiredProvider({ baseUrl, fetchImpl, timeoutMs }) {
  const fallback = new Map(ROUTER_PAYMENTREQUIRED_MODELS.map((m) => [m.id, m]));
  const baseline = ROUTER_PAYMENTREQUIRED_MODELS.map((m) => runtimeModel(baseUrl, m));
  const api = wrapApiWithPayload((payload, model) => {
    if (!payload || typeof payload !== "object") return payload;
    if (model.reasoning && !payload.reasoning) return { ...payload, reasoning: { effort: "max" } };
    return payload;
  });
  let dynamicModels;

  async function fetchAvailable(credential, signal) {
    const key = credential?.type === "api_key" ? credential.key : credential?.key;
    const response = await fetchImpl(`${baseUrl}/models`, {
      headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) throw new Error(`PaymentRequired Router catalog returned HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body?.data)) throw new Error("PaymentRequired Router catalog has no data array");
    const available = body.data.map((row) => catalogModel(baseUrl, row, fallback)).filter(Boolean);
    if (!available.some((m) => m.id === ORCHESTRATOR_MODEL.modelId)) {
      available.unshift(runtimeModel(baseUrl, { ...fallback.get(ORCHESTRATOR_MODEL.modelId), catalogUnavailable: true }));
    }
    return available;
  }

  return {
    id: "paymentrequired",
    name: "PaymentRequired Router",
    baseUrl,
    auth: { apiKey: envApiKeyAuth("PaymentRequired Router access token", ["ROUTER_PAYMENTREQUIRED_API_KEY"]) },
    getModels: () => dynamicModels ?? baseline,
    refreshModels: async (context) => {
      if (context.stored) {
        const restored = context.stored.models.filter((model) => model.provider === "paymentrequired");
        if (!(await context.publish({ update: () => { dynamicModels = restored; } }))) return;
      }
      if (!context.allowNetwork || context.signal.aborted) return;
      const available = await fetchAvailable(context.credential, context.signal);
      if (context.signal.aborted) return;
      await context.publish({
        persist: { models: available, checkedAt: Date.now() },
        update: () => { dynamicModels = available; },
      });
    },
    stream: (model, context, options) => api.stream(model, context, options),
    streamSimple: (model, context, options) => api.streamSimple(model, context, options),
  };
}

export function listWorkerModelChoices(models) {
  return models.getModels("paymentrequired")
    .filter((m) => !m.catalogUnavailable)
    .map((m) => ({ provider: m.provider, modelId: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveWorkerModelChoice(models, provider, modelId) {
  const p = String(provider || "").trim();
  const m = String(modelId || "").trim();
  if (p !== "paymentrequired" || !m || !models.getModel(p, m)) return null;
  return { provider: p, modelId: m };
}

export function resolveOrchestratorModel() {
  return { ...ORCHESTRATOR_MODEL };
}

export function resolveLeadModelChoice(provider, modelId) {
  return provider === ORCHESTRATOR_MODEL.provider && modelId === ORCHESTRATOR_MODEL.modelId ? { ...ORCHESTRATOR_MODEL } : null;
}

export const LEAD_MODEL_CHOICES = Object.freeze([ORCHESTRATOR_MODEL]);

function workerRole(modelEnv, fallbackModel) {
  return { provider: "paymentrequired", modelId: process.env[modelEnv] || fallbackModel };
}

export const ROLE_MODELS = {
  lead: { ...ORCHESTRATOR_MODEL },
  planner: { ...ORCHESTRATOR_MODEL },
  coder: workerRole("MODEL_CODER", "deepseek-v4.1-flash-abliterated"),
  coderFast: workerRole("MODEL_CODER_FAST", "glm-5.3-flash-abliterated"),
  reviewer: { ...ORCHESTRATOR_MODEL },
  reviewerDeep: { ...ORCHESTRATOR_MODEL },
  support: workerRole("MODEL_SUPPORT", "glm-5.3-abliterated"),
  social: workerRole("MODEL_SOCIAL", "glm-5.3-abliterated"),
  watcher: workerRole("MODEL_WATCHER", "deepseek-v4.1-flash-abliterated"),
  btw: workerRole("MODEL_BTW", "deepseek-v4.1-flash-abliterated"),
};

export const ROLE_THINKING = {
  lead: "max",
  orchestrator: "max",
  planner: "max",
  coder: process.env.THINKING_CODER || "low",
  coderFast: process.env.THINKING_CODER_FAST || "low",
  reviewer: "max",
  reviewerDeep: "max",
  support: process.env.THINKING_SUPPORT || "low",
  social: process.env.THINKING_SOCIAL || "low",
  watcher: process.env.THINKING_WATCHER || "low",
  btw: process.env.THINKING_BTW || "low",
};

export const ROUTER_FAILOVER_MAP = {
  "k3.1-pro": ["k3.1-pro-highspeed"],
  "k3.1-pro-highspeed": ["k3.1-pro"],
  "deepseek-v4.1-flash-abliterated": ["glm-5.3-flash-abliterated"],
  "glm-5.3-abliterated": ["glm-5.3-flash-abliterated"],
  "glm-5.3-flash-abliterated": ["deepseek-v4.1-flash-abliterated"],
};

export function isFailoverEligibleError(errorMessage = "") {
  const s = String(errorMessage || "");
  if (/413|request too large/i.test(s)) return false;
  return /402|429|rate_limit|model_cooldown|RESOURCE_EXHAUSTED|billing_error|insufficient_balance|insufficient_quota|insufficient credits|Insufficient Balance|quota|lower max_tokens|No API key set|Provider is not configured|401|502|503|504|fetch failed|ECONNRESET|ETIMEDOUT/i.test(s);
}

export function attachOpenWeightsFailover(models, { cooldownMs = 5 * 60_000 } = {}) {
  const origStreamSimple = models.streamSimple.bind(models);
  const trippedUntil = new Map();

  function buildFailoverChain(model) {
    if (model?.provider !== "paymentrequired") return [model];
    const chain = [];
    const seen = new Set();
    const push = (candidate) => {
      if (!candidate || seen.has(candidate.id)) return;
      seen.add(candidate.id);
      chain.push(candidate);
    };
    const available = (candidate) => candidate && Date.now() >= (trippedUntil.get(candidate.id) || 0);
    if (process.env.ROUTER_PAYMENTREQUIRED_API_KEY && available(model)) push(model);
    for (const fallbackId of ROUTER_FAILOVER_MAP[model.id] || []) push(models.getModel("paymentrequired", fallbackId));
    return chain.filter((candidate, index) => index === 0 || available(candidate));
  }

  models.streamSimple = function streamSimpleWithFailover(model, context, options) {
    const chain = buildFailoverChain(model);
    if (chain.length <= 1) return origStreamSimple(chain[0] || model, context, options);
    const outer = new AssistantMessageEventStream();
    (async () => {
      let lastError = null;
      const failedAttempts = [];
      for (let index = 0; index < chain.length; index++) {
        const candidate = chain[index];
        const hasNext = index < chain.length - 1;
        const stream = origStreamSimple(candidate, context, options);
        const buffered = [];
        let emittedContent = false;
        let terminalError = null;
        let doneMessage = null;
        for await (const event of stream) {
          if (event.type === "error") {
            terminalError = event.error;
            break;
          }
          if (event.type === "done") {
            doneMessage = event.message;
            buffered.push(event);
            break;
          }
          if (event.partial?.content?.length > 0) {
            emittedContent = true;
            while (buffered.length > 0) outer.push(buffered.shift());
            outer.push(event);
          } else {
            buffered.push(event);
          }
        }
        if (!emittedContent && terminalError && hasNext && isFailoverEligibleError(terminalError.errorMessage) && !options?.signal?.aborted) {
          failedAttempts.push({ model: candidate.id, error: terminalError.errorMessage || "error" });
          trippedUntil.set(candidate.id, Date.now() + cooldownMs);
          lastError = terminalError;
          continue;
        }
        while (buffered.length > 0) outer.push(buffered.shift());
        if (terminalError) {
          const enrichedError = failedAttempts.length > 0
            ? { ...terminalError, errorMessage: `All PaymentRequired Router models failed: ${failedAttempts.map((a) => `${a.model} (${String(a.error).slice(0, 120)})`).join("; ")}; ${candidate.id} (${String(terminalError.errorMessage || "error").slice(0, 120)})` }
            : terminalError;
          outer.push({ type: "error", reason: options?.signal?.aborted ? "aborted" : "error", error: enrichedError });
          outer.end(enrichedError);
        } else {
          const result = doneMessage ?? (typeof stream.result === "function" ? await stream.result() : undefined);
          outer.end(result);
        }
        return;
      }
      if (lastError) {
        outer.push({ type: "error", reason: "error", error: lastError });
        outer.end(lastError);
      }
    })().catch((error) => {
      const message = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: options?.signal?.aborted ? "aborted" : "error",
        errorMessage: error instanceof Error ? error.message : String(error),
        timestamp: Date.now(),
      };
      outer.push({ type: "error", reason: message.stopReason, error: message });
      outer.end(message);
    });
    return outer;
  };

  models.completeSimple = async function completeSimpleWithFailover(model, context, options) {
    return models.streamSimple(model, context, options).result();
  };
  return models;
}

export async function refreshModelCatalog(models, { force = true } = {}) {
  const result = await models.refresh({ providers: ["paymentrequired"], force });
  return {
    refreshedAt: Date.now(),
    errors: Object.fromEntries([...result.errors.entries()].map(([provider, error]) => [provider, error?.message || String(error)])),
    models: listWorkerModelChoices(models),
  };
}

export function createOpenModels({ enableFailover = true, fetchImpl = fetch, catalogTimeoutMs = 8000 } = {}) {
  const models = createModels();
  const baseUrl = (process.env.ROUTER_PAYMENTREQUIRED_BASE_URL || ROUTER_PAYMENTREQUIRED_BASE_URL).replace(/\/+$/, "");
  models.setProvider(paymentRequiredProvider({ baseUrl, fetchImpl, timeoutMs: catalogTimeoutMs }));
  return enableFailover ? attachOpenWeightsFailover(models) : models;
}
