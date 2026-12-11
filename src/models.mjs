import { createModels, envApiKeyAuth } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

/**
 * One model, one endpoint. `auto.paymentrequired.com` picks the model and the
 * effort for every request, so this harness never selects, ranks, or fails over.
 */
export const MODEL_PROVIDERS = Object.freeze(["auto"]);
export const AUTO_BASE_URL = "https://auto.paymentrequired.com/v1";
export const AUTO_CONTEXT_WINDOW = 262_144;
export const AUTO_MAX_TOKENS = 32_768;

export const ORCHESTRATOR_MODEL = Object.freeze({
  provider: "auto",
  modelId: process.env.OPENAI_MODEL || "auto",
});

export const ROLE_MODELS = Object.freeze(
  Object.fromEntries(
    ["lead", "planner", "coder", "coderFast", "reviewer", "reviewerDeep", "support", "social", "watcher", "btw"].map(
      (role) => [role, { ...ORCHESTRATOR_MODEL }],
    ),
  ),
);

/** The router decides effort; the harness never asks for one. */
export const ROLE_THINKING = Object.freeze(
  Object.fromEntries(Object.keys(ROLE_MODELS).map((role) => [role, "off"])),
);

function autoModel(baseUrl) {
  return {
    id: ORCHESTRATOR_MODEL.modelId,
    name: "Auto router",
    api: "openai-completions",
    provider: "auto",
    baseUrl,
    type: "chat",
    contextWindow: AUTO_CONTEXT_WINDOW,
    maxTokens: AUTO_MAX_TOKENS,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
      requiresReasoningContentOnAssistantMessages: true,
    },
  };
}

function autoProvider(baseUrl) {
  const api = openAICompletionsApi();
  const model = autoModel(baseUrl);
  return {
    id: "auto",
    name: "Auto router",
    baseUrl,
    auth: { apiKey: envApiKeyAuth("Auto router access token", ["OPENAI_API_KEY"]) },
    getModels: () => [model],
    stream: (m, context, options) => api.stream(m, context, options),
    streamSimple: (m, context, options) => api.streamSimple(m, context, options),
  };
}

export function createOpenModels() {
  const models = createModels();
  const baseUrl = (process.env.OPENAI_BASE_URL || AUTO_BASE_URL).replace(/\/+$/, "");
  models.setProvider(autoProvider(baseUrl));
  return models;
}

export function listWorkerModelChoices(models) {
  return models
    .getModels("auto")
    .map((m) => ({ provider: m.provider, modelId: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens }));
}

export function resolveWorkerModelChoice(models, provider, modelId) {
  const p = String(provider || "").trim();
  const m = String(modelId || "").trim();
  if (p !== ORCHESTRATOR_MODEL.provider || !m || !models.getModel(p, m)) return null;
  return { provider: p, modelId: m };
}

export function resolveOrchestratorModel() {
  return { ...ORCHESTRATOR_MODEL };
}

export function resolveLeadModelChoice(provider, modelId) {
  return provider === ORCHESTRATOR_MODEL.provider && modelId === ORCHESTRATOR_MODEL.modelId ? { ...ORCHESTRATOR_MODEL } : null;
}

export const LEAD_MODEL_CHOICES = Object.freeze([ORCHESTRATOR_MODEL]);

/** No catalog exists on the auto endpoint, so a refresh only reports the static model. */
export async function refreshModelCatalog(models) {
  return { refreshedAt: Date.now(), errors: {}, models: listWorkerModelChoices(models) };
}
