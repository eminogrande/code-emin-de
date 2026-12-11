/**
 * Deterministic routing only. The auto router already picks model and effort,
 * so this harness spends no tokens deciding how to route a prompt or an event.
 */

export function fallbackWatcherTriage(kind, text) {
  const s = String(text || "");
  if (kind === "support" || kind === "social") {
    return s.trim().length > 0 ? { action: "draft_only", source: "deterministic" } : { action: "stay_silent", source: "deterministic" };
  }
  if (/\b(50[0234]|SQLITE_FULL|ENOSPC|OOM|panic|fatal|ECONNREFUSED|segfault|unauthorized root)\b/i.test(s)) {
    return { action: "page_immediately", source: "deterministic" };
  }
  if (/\b(error|exception|unhandled|failed)\b/i.test(s) && !/\b0\s+(new\s+)?(5xx|errors?)\b/i.test(s)) {
    return { action: "draft_only", source: "deterministic" };
  }
  return { action: "stay_silent", source: "deterministic" };
}

export async function triageWatcherEvent(kind, eventText) {
  if (!eventText || !String(eventText).trim()) {
    return { action: "stay_silent", confidence: 1, source: "empty", costUsd: 0 };
  }
  return { ...fallbackWatcherTriage(kind, eventText), confidence: 1, costUsd: 0 };
}

export async function classifyUserPrompt(promptText) {
  const trimmed = String(promptText || "").trim();
  if (/^\/btw(?:\s+|$)/i.test(trimmed)) {
    return { route: "side_chat_readonly", cleanPrompt: trimmed.replace(/^\/btw\s*/i, ""), source: "prefix" };
  }
  // Two or more concrete actionable items fan out; questions and single tasks do not.
  const noCode = trimmed.replace(/```[\s\S]*?```/g, "");
  const items = (noCode.match(/^(?:\d+[.)]|[-*])\s+\S.*$/gm) || []).filter((line) => !/\?\s*$/.test(line.trim()));
  return { route: items.length >= 2 ? "fanout_parallel" : "single_agent", cleanPrompt: trimmed, confidence: 1, source: "deterministic" };
}
