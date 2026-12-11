/**
 * Deterministic Zero-LLM Slash Commands (`src/commands.mjs`)
 *
 * Inspired by `system-on-an-agent`'s rule-based control plane:
 * Operational inspection commands execute deterministically BEFORE any LLM call,
 * spending 0 tokens and responding in <50ms even when the model router is offline.
 *
 * Supported zero-LLM commands:
 *   - `/help`     -> Lists all deterministic zero-LLM commands + LLM-routed slash commands (`/btw`, `/reinforce`)
 *   - `/status`   -> Live Lead model/context, token/USD usage, active tasks, pending drafts, cron watchers
 *   - `/workers`  -> Authoritative worker roster (status, role, model, turns, live state)
 *   - `/hooks`    -> Registered lifecycle hooks (priority, events, block/trigger counts)
 */

export const DETERMINISTIC_COMMAND_NAMES = Object.freeze([
  "/help",
  "/status",
  "/workers",
  "/hooks",
]);

export function parseSlashCommand(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("/")) return null;
  const m = trimmed.match(/^(\/[a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  return {
    name: m[1].toLowerCase(),
    args: (m[2] || "").trim(),
    raw: trimmed,
  };
}

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function fmtPct(used, total) {
  if (!total || total <= 0) return "0%";
  return `${Math.min(100, Math.round((Number(used || 0) / Number(total)) * 100))}%`;
}

function formatHelp() {
  return [
    "**Deterministic Zero-LLM Commands** (0 tokens, `<50ms`, work even during total LLM outages):",
    "- `/help` — Show this command reference",
    "- `/status` — Live Lead model, context usage, token/USD totals, active tasks, drafts, and watchers",
    "- `/workers` — List all registered swarm workers with role, model, state, and turn counts",
    "- `/hooks` — Inspect active lifecycle hooks (`beforeTool`, `afterTool`, `onYield`, `onError`)",
    "",
    "**LLM-Routed Commands:**",
    "- `/btw <question>` — Concurrent read-only side-chat (does not interrupt Lead)",
    "- `/reinforce [quick|<candidate>]` — Launch isolated Docker replay benchmark",
  ].join("\n");
}

function formatStatus(st) {
  const lead = st?.lead || {};
  const usage = st?.usage || {};
  const swarm = st?.swarm || {};
  const workers = Object.values(swarm.workers || {});
  const drafts = Object.values(swarm.drafts || {});
  const crons = Object.values(swarm.cronJobs || {});
  const pct = fmtPct(lead.contextTokens, lead.contextWindow);

  const lines = [
    `**Swarm Status** _(deterministic, 0 LLM tokens)_`,
    `- **Lead:** \`${lead.provider || "unknown"}/${lead.model || "unknown"}\` (${lead.busy ? "busy" : "idle"}) · ctx \`${fmtTokens(lead.contextTokens)}/${fmtTokens(lead.contextWindow)}\` (${pct})`,
    `- **Session Usage:** \`${fmtTokens(usage.totalTokens)}\` tokens · \`$${Number(usage.costUsd || 0).toFixed(5)}\` USD · live tasks: \`${st?.liveTasks ?? 0}\` · queued: \`${st?.pendingSubmissions ?? 0}\``,
    `- **Registry:** \`${workers.length}\` worker(s) · \`${drafts.length}\` pending draft(s) · \`${crons.length}\` forever-watcher(s)`,
  ];

  const byModel = Object.entries(usage.byModel || {});
  if (byModel.length > 0) {
    lines.push("", "**Usage by Model:**");
    for (const [m, u] of byModel) {
      lines.push(`- \`${m}\`: ${fmtTokens(u.totalTokens)} tok ($${Number(u.cost?.total || 0).toFixed(5)})`);
    }
  }
  return lines.join("\n");
}

function formatWorkers(workers) {
  if (!workers || workers.length === 0) {
    return "**Swarm Workers** _(0 registered)_ — idle.";
  }
  const lines = [`**Swarm Workers** _(${workers.length} registered, running first)_:`];
  for (const w of workers) {
    const id = w.id || w.workerId || "unknown";
    const rawState = w.state || (w.running ? "running" : w.status || "idle");
    const state = String(rawState).toUpperCase();
    const modelName = w.model || w.modelId;
    const model = modelName ? ` · \`${modelName}\`` : "";
    const err = w.lastError ? ` · err: ${w.lastError}` : "";
    lines.push(`- \`${id}\` [${w.role || "worker"}] — **${state}**${model}${err}`);
  }
  return lines.join("\n");
}

function formatHooks(hooks) {
  if (!hooks || hooks.length === 0) {
    return "**Lifecycle Hooks** _(0 registered)_.";
  }
  const lines = [`**Lifecycle Hooks** _(${hooks.length} registered)_:`];
  for (const h of hooks) {
    const badge = h.enabled ? "ON" : "OFF";
    const evs = (h.events || []).join(", ");
    const st = h.stats || {};
    const metrics = `calls=${st.invocations ?? 0}, blocks=${st.blocks ?? 0}, continues=${st.continues ?? 0}, errors=${st.errors ?? 0}`;
    lines.push(`- \`${h.id}\` [${badge} · p${h.priority} · ${evs}] — ${h.description} _(${metrics})_`);
  }
  return lines.join("\n");
}

/**
 * Execute a deterministic zero-LLM slash command if `text` matches one.
 * Returns `null` when `text` is not a deterministic command (caller proceeds to triage/LLM).
 */
export async function handleDeterministicCommand(
  text,
  { getStatus, listWorkers, listHooks, conversationId = 1 } = {},
) {
  const parsed = parseSlashCommand(text);
  if (!parsed || !DETERMINISTIC_COMMAND_NAMES.includes(parsed.name)) return null;

  const t0 = Date.now();
  let replyText = "";
  let data = null;

  switch (parsed.name) {
    case "/help": {
      replyText = formatHelp();
      data = { commands: [...DETERMINISTIC_COMMAND_NAMES] };
      break;
    }
    case "/status": {
      const st = await getStatus();
      replyText = formatStatus(st);
      data = st;
      break;
    }
    case "/workers": {
      const workers = await listWorkers();
      replyText = formatWorkers(workers);
      data = { workers };
      break;
    }
    case "/hooks": {
      const hooks = listHooks ? listHooks() : [];
      replyText = formatHooks(hooks);
      data = { hooks };
      break;
    }
    default:
      return null;
  }

  return {
    route: "command",
    command: parsed.name,
    deterministic: true,
    llmCalls: 0,
    latencyMs: Date.now() - t0,
    conversationId,
    status: "done",
    text: replyText,
    data,
  };
}
