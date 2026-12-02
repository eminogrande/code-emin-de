import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SELF_REPO_DIR = process.env.SWARM_SELF_REPO || "/opt/pi-durable-swarm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  configure,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  ToolTask,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { openAgentBus } from "./bus.mjs";
import { handleDeterministicCommand, probeProviderHealth } from "./commands.mjs";
import { createBuiltinGuardHooks, HookRegistry } from "./hooks.mjs";
import { decodeImage, imageId, sanitizeCorruptDurableImages } from "./image-util.mjs";
import { createOpenModels, listWorkerModelChoices, refreshModelCatalog, resolveWorkerModelChoice, ROLE_MODELS, ROLE_THINKING } from "./models.mjs";
import { createOptMem } from "./optmem.mjs";
import {
  AGENT_PRESETS,
  DEFAULT_ORCHESTRATION_ID,
  dedupeSlugs,
  MIN_WORKER_INTERVAL_MS,
  nextRunAt,
  normalizeSkillIds,
  publicOrchestration,
  validateOrchestrationInput,
  validateWorkerInput,
} from "./orchestrations.mjs";
import { ROLE_INSTRUCTIONS } from "./prompts.mjs";
import { classifyUserPrompt, triageWatcherEvent } from "./triage.mjs";
import { createSupervisor, NOISE_TOPICS, SUPERVISOR_DEFAULTS, terminalDigest } from "./supervisor.mjs";
import { describeWorker, sortWorkers } from "./worker-meta.mjs";
import { createSkillStore, formatPinnedSkills, formatSkillIndex } from "./skills.mjs";
import { createX402Store, formatX402ToolIndex } from "./x402.mjs";

export const SwarmDoc = defineDoc({
  kind: "swarm.registry",
  version: 1,
  scope: "session",
  initial: () => ({
    workers: {},
    drafts: {}, // keyed by `${channel}:${humanKey}` -> enforces 1 ticket/draft per human on support!
    alerts: [],
    approvals: [],
    cronJobs: {},
    orchestrations: {}, // named durable Lead conversations; workers point back by orchestrationId
    parallelRequests: {}, // optional caller requestId -> isolated busy-Lead worker (dedupe across retries)
    leadModelOverride: null, // retired: orchestrators always use ROLE_MODELS.lead
    workerModelOverride: null, // { provider, modelId } for new workers, validated against the live catalog
  }),
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 16,
});

// Durable auto-continue supervisor defaults: only `turn_limit` is retried, `auth`/`billing`/`policy` never.
const RETRYABLE_FAILURES = new Set(["turn_limit"]);

export const RoleMetaDoc = defineDoc({
  kind: "swarm.role",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ role: "lead", workerId: "lead", orchestrationId: DEFAULT_ORCHESTRATION_ID, requireVerified: false }),
  checkpointWhen: () => true,
});

export function extractAssistantText(entryOrMsg) {
  const msg = Array.isArray(entryOrMsg?.model) ? entryOrMsg.model[0] : entryOrMsg;
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content.trim();
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b) => b.type === "text" || typeof b === "string")
    .map((b) => (typeof b === "string" ? b : b.text || ""))
    .join("\n")
    .trim();
}

export function extractAssistantThinking(entryOrMsg) {
  const msg = Array.isArray(entryOrMsg?.model) ? entryOrMsg.model[0] : entryOrMsg;
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b) => b && b.type === "thinking" && typeof b.thinking === "string")
    .map((b) => b.thinking)
    .join("\n")
    .trim();
}

export function extractAssistantToolCalls(entryOrMsg) {
  const msg = Array.isArray(entryOrMsg?.model) ? entryOrMsg.model[0] : entryOrMsg;
  if (!msg || !Array.isArray(msg.content)) return [];
  return msg.content
    .filter((b) => b && b.type === "toolCall")
    .map((b) => `${b.name}(${JSON.stringify(b.arguments || {})})`);
}

export function summarizeLiveProgress(live) {
  if (!live || (!live.run && !live.generation && !live.tools?.length)) return null;
  const msg = live.generation?.message;
  const thinking = extractAssistantThinking(msg);
  const text = extractAssistantText(msg);
  const toolCalls = extractAssistantToolCalls(msg);
  const tools = (live.tools || []).map((t) => ({
    callId: String(t.callId || ""),
    name: String(t.name || ""),
    status: String(t.status || "pending"),
    ...(t.output ? { output: String(t.output).slice(-1200) } : {}),
  }));
  return {
    running: Boolean(live.run),
    turns: Number(live.run?.turns) || 0,
    ...(thinking ? { thinking } : {}),
    ...(text ? { text } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(tools.length ? { tools } : {}),
  };
}

function roleToolSet(role, preset) {
  return roleToolNames(role, preset).map((name) => ({ name }));
}

function roleToolNames(role, preset = "custom") {
  switch (role) {
    case "lead":
      return [
        "spawn_worker",
        "list_workers",
        "list_agents",
        "ask_agent",
        "read_sibling",
        "bus_send",
        "bus_inbox",
        "memory_wake",
        "memory_note",
        "memory_recall",
        "list_drafts",
        "schedule_forever_agent",
        "read",
        "write",
        "edit",
        "bash",
        "list_skills",
        "load_skill",
        "wallet_balance",
        "list_x402_tools",
        "x402_call",
      ];
    case "orchestrator":
      if (preset === "security") {
        return [
          "spawn_worker",
          "list_workers",
          "list_agents",
          "ask_agent",
          "read_sibling",
          "bus_send",
          "bus_inbox",
          "memory_wake",
          "memory_note",
          "memory_recall",
          "request_review",
          "read",
          "bash",
          "list_skills",
          "load_skill",
          "wallet_balance",
          "list_x402_tools",
        ];
      }
      if (preset === "marketing") {
        return [
          "spawn_worker",
          "list_workers",
          "list_agents",
          "ask_agent",
          "read_sibling",
          "bus_send",
          "bus_inbox",
          "memory_wake",
          "memory_note",
          "memory_recall",
          "save_draft",
          "list_drafts",
          "schedule_forever_agent",
          "read",
          "list_skills",
          "load_skill",
          "wallet_balance",
          "list_x402_tools",
        ];
      }
      return [
        "spawn_worker",
        "list_workers",
        "list_agents",
        "ask_agent",
        "read_sibling",
        "bus_send",
        "bus_inbox",
        "memory_wake",
        "memory_note",
        "memory_recall",
        "save_draft",
        "list_drafts",
        "schedule_forever_agent",
        "request_review",
        "read",
        "write",
        "edit",
        "bash",
        "list_skills",
        "load_skill",
        "wallet_balance",
        "list_x402_tools",
        "x402_call",
      ];
    case "coder":
      return ["read", "write", "edit", "bash", "bus_send", "bus_inbox", "read_sibling", "request_review", "list_skills", "load_skill", "wallet_balance", "list_x402_tools", "x402_call"];
    case "reviewer":
    case "planner":
      return ["read", "bash", "bus_send", "bus_inbox", "read_sibling", "list_skills", "load_skill", "wallet_balance", "list_x402_tools"];
    case "support":
    case "social":
      return ["read", "bus_inbox", "bus_send", "read_sibling", "save_draft", "list_drafts", "list_skills", "load_skill", "wallet_balance", "list_x402_tools"];
    case "watcher":
      return ["read", "bash", "bus_send", "bus_inbox", "save_draft", "list_skills", "load_skill", "wallet_balance", "list_x402_tools", "x402_call"];
    case "btw":
      return ["read", "bus_inbox", "read_sibling", "list_workers", "list_drafts", "memory_recall", "list_skills", "load_skill", "wallet_balance", "list_x402_tools"];
    default:
      return ["read", "bus_inbox", "read_sibling", "list_skills", "load_skill", "wallet_balance", "list_x402_tools"];
  }
}

async function readGitContext(dir) {
  if (!dir || !existsSync(join(dir, ".git"))) return null;
  try {
    const [{ stdout: branch }, { stdout: head }, { stdout: st }] = await Promise.all([
      execFileAsync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 2000 }),
      execFileAsync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { timeout: 2000 }),
      execFileAsync("git", ["-C", dir, "status", "--porcelain"], { timeout: 2000 }),
    ]);
    const dirty = st.trim() ? st.trim().split("\n").length : 0;
    return { branch: branch.trim(), head: head.trim(), dirty };
  } catch {
    return null;
  }
}

function buildOrchestrationInstructions({ id, name, preset, cwd, repoUrl, instructions }) {
  const presetInfo = AGENT_PRESETS[preset] || AGENT_PRESETS.custom;
  const lines = [
    ROLE_INSTRUCTIONS.lead,
    `- AGENT_ORCHESTRATOR=${id} (${name}) | PRESET=${preset} (${presetInfo.label}) | CWD=${cwd}`,
    `- Scope: own only this agent/domain. Spawned workers inherit CWD=${cwd}. Use \`list_agents\` and \`ask_agent\` to coordinate with other specialist agents (e.g. security-review-agent, marketers, repo owners).`,
  ];
  if (repoUrl) lines.push(`- Git Repository: ${repoUrl}. Verify build/tests before pushing; never force-push or run \`swarm-ctl\`.`);
  if (preset === "marketing") {
    lines.push("- Marketing Policy: strictly DRAFT-ONLY. Save every post/campaign/reply with `save_draft`; never publish externally.");
  } else if (preset === "security") {
    lines.push("- Security Policy: strictly READ-ONLY audit agent. Never edit files; report concrete file/line findings and severities.");
  } else if (preset === "repo") {
    lines.push("- Repo GitOps Policy: always state exact repo + branch. Run repo tests/build, update `CHANGELOG.md` and `README.md` (when present) on every meaningful change, commit cleanly (no secrets/scratch files), and push non-force to a staging/feature branch (e.g. `preview` or `agent/<task>`) unless the user explicitly approves `main` — let the user merge/promote production on GitHub.");
  }
  if (instructions) lines.push(`\nCustom Agent Brief:\n${instructions}`);
  return lines.join("\n");
}

export async function openSwarmDaemon({
  dataDir,
  workspaceDir,
  models = createOpenModels(),
  roleModels = ROLE_MODELS,
  triageOpts = {},
  supervisor: supervisorOverride = {},
  retry: retryOverride = { enabled: true, maxRetries: 2, baseDelayMs: 1000 },
  streamTimeoutMs = 120_000,
  onReport,
  hooks: customHooks = [],
  probeCredits = probeProviderHealth,
  x402: x402Opts = {},
} = {}) {
  const supervisorOpts = { ...SUPERVISOR_DEFAULTS, ...supervisorOverride };
  if (!dataDir || !workspaceDir) throw new Error("openSwarmDaemon requires dataDir and workspaceDir");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });

  const dbPath = join(dataDir, "durable.sqlite");
  sanitizeCorruptDurableImages(dbPath);
  const busPath = join(dataDir, "bus.sqlite");
  const memoryDir = join(dataDir, "optmem");
  const skills = createSkillStore({ skillsDir: join(dataDir, "skills") });
  const x402 = createX402Store({ dataDir, ...x402Opts });

  const bus = openAgentBus(busPath);
  const wakeLines = Number(process.env.OPTMEM_WAKE_LINES) || 24;
  const wakeMaxChars = Number(process.env.OPTMEM_WAKE_CHARS) || 3000;
  const optmem = createOptMem({ memoryDir, wakeLines });
  await optmem.init();

  let harnessRef = null;
  const yieldRetries = new Map(); // convId -> count
  const syncedMemoryVersion = new Map(); // convId -> optmem version last injected
  const syncedSkillSignature = new Map(); // convId -> `${memVer}|${skillsVersion}|${x402Version}|${pinned}`
  let skillsVersion = 0;
  let x402Version = 0;
  let cachedWakeVersion = -1;
  let cachedWakeBlock = "";
  let modelCatalog = { refreshedAt: 0, errors: {}, models: listWorkerModelChoices(models) };
  let modelRefreshPromise = null;

  async function refreshModels({ force = false } = {}) {
    if (!force && Date.now() - modelCatalog.refreshedAt < 60_000) return modelCatalog;
    if (modelRefreshPromise) return modelRefreshPromise;
    modelRefreshPromise = refreshModelCatalog(models, { force: true })
      .then((next) => {
        modelCatalog = next;
        return modelCatalog;
      })
      .finally(() => {
        modelRefreshPromise = null;
      });
    return modelRefreshPromise;
  }

  await refreshModels({ force: true });

  async function getSharedMemoryBlock() {
    const ver = await optmem.refreshVersion();
    if (cachedWakeVersion === ver) return cachedWakeBlock;
    try {
      const wake = (await optmem.wake()).trim();
      cachedWakeBlock = wake
        ? `\n\n--- SHARED MEMORY (OptMem, cross-agent) ---\n${wake.slice(0, wakeMaxChars)}\n(Save durable facts with \`memory_note\`; search history with \`memory_recall\`.)`
        : "";
      cachedWakeVersion = optmem.getVersion();
    } catch {
      cachedWakeBlock = "";
    }
    return cachedWakeBlock;
  }

  async function composeInstructionsWithMemory(base) {
    const mem = await getSharedMemoryBlock();
    return mem ? `${base}${mem}` : base;
  }

  async function syncOrchestratorMemory(convId, _orchestration = null) {
    await refreshSkillContext(convId);
  }

  /** Owner record (orchestration or worker) whose conversation is `convId`. */
  function skillOwnerFor(swarm, convId) {
    const all = [...Object.values(swarm?.orchestrations || {}), ...Object.values(swarm?.workers || {})];
    return all.find((r) => r && (r.convId ?? r.conversationId) === convId) || null;
  }

  /**
   * Re-derive a conversation's instructions with memory wake + pinned skills + tiny skill index.
   * Skips active runs and unchanged signatures so busy turns are never interrupted.
   */
  async function refreshSkillContext(convId, { force = false } = {}) {
    if (!harnessRef || !convId) return;
    const live = await harnessRef.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT).catch(() => null);
    if (live?.run) return;
    const swarm = (await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) || {};
    const meta = (await harnessRef.snapshot(RoleMetaDoc, convId, BACKGROUND_CONTEXT)) || {};
    const orch = Object.values(swarm.orchestrations || {}).find((o) => o?.convId === convId) || null;
    const owner = orch || skillOwnerFor({ workers: swarm.workers }, convId);
    const pinned = normalizeSkillIds(owner?.skillIds || []);
    const memVer = await optmem.refreshVersion();
    const curX402Ver = x402Version + x402.getVersion();
    const sig = `${memVer}|${skillsVersion}|${curX402Ver}|${pinned.join(",")}`;
    if (!force && syncedSkillSignature.get(convId) === sig) return;
    const base = orch && convId !== ROOT_CONVERSATION_ID
      ? buildOrchestrationInstructions({
          id: orch.id,
          name: orch.name,
          preset: orch.preset || "custom",
          cwd: orch.cwd || workspaceDir,
          repoUrl: orch.repoUrl || "",
          instructions: orch.instructions || "",
        })
      : ROLE_INSTRUCTIONS[meta.role || "lead"] || ROLE_INSTRUCTIONS.lead;
    const [all, enabledX402] = await Promise.all([skills.list(), x402.listEnabled()]);
    const full = `${await composeInstructionsWithMemory(base)}${formatPinnedSkills(all, pinned)}${formatSkillIndex(all)}${formatX402ToolIndex(enabledX402)}`;
    await harnessRef.commit(async (tx) => {
      await configure(tx, convId, { instructions: full });
    }, BACKGROUND_CONTEXT);
    syncedMemoryVersion.set(convId, memVer);
    syncedSkillSignature.set(convId, sig);
  }

  /** Merge pinned ids into `usedSkills` of the owning record (UI always sees what is active). */
  function recordUsedSkills(record, ids) {
    if (!record) return;
    const used = [];
    for (const v of [...(record.usedSkills || []), ...ids]) {
      const slug = String(v || "").trim().toLowerCase();
      if (slug && !used.includes(slug)) used.push(slug);
    }
    record.usedSkills = used;
  }

  // Durable Forever-Agent Task (`sleepUntil` state machine — 0 tokens when Jev says `stay_silent`)
  const ForeverWatchTask = defineTask({
    name: "swarm.forever_watch",
    version: 1,
    initial: (input) => ({ phase: "tick", ticks: 0, lastOffset: 0, jobId: input.jobId }),
    phases: {
      async tick(task, runtime, context) {
        const { jobId, kind, sourcePath, everyMs, humanKeyField } = task.input;
        const cp = task.state.checkpoint;
        const now = runtime.now();
        let rawEvent = "";
        let nextOffset = cp.lastOffset || 0;

        if (sourcePath) {
          try {
            const full = await readFile(sourcePath, "utf8");
            if (full.length > nextOffset) {
              rawEvent = full.slice(nextOffset).trim();
            }
            nextOffset = full.length;
          } catch {}
        } else {
          const unread = bus.inbox(`watcher:${jobId}`, { unreadOnly: true });
          for (const m of unread) bus.ack(`watcher:${jobId}`, m.id);
          rawEvent = unread.map((m) => `[${m.from}] ${m.topic}: ${m.body}`).join("\n");
        }

        if (rawEvent) {
          const decision = await triageWatcherEvent(kind, rawEvent, triageOpts);
          if (decision.action === "page_immediately") {
            bus.send({ from: `watcher:${jobId}`, to: "lead", topic: "ALERT_CRITICAL", body: rawEvent });
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(SwarmDoc);
              doc.alerts.push({ jobId, kind, at: now, severity: "critical", summary: rawEvent.slice(0, 500) });
              doc.cronJobs[jobId] = { ...(doc.cronJobs[jobId] || {}), lastAction: "page_immediately", lastEventAction: "page_immediately", lastTickAt: now };
            }, context);
          } else if (decision.action === "draft_only") {
            // Spawn/reuse draft-only worker (never auto-sends!)
            const role = kind === "support" ? "support" : kind === "social" ? "social" : "watcher";
            let convId;
            const workerId = `auto-${jobId}-${(cp.ticks || 0) + 1}`;
            const mRef = await resolveWorkerModel(role);
            await runtime.commit(async (tx) => {
              const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
              convId = c.id;
              await configure(tx, convId, {
                model: mRef,
                thinkingLevel: ROLE_THINKING[role] || "low",
                cwd: workspaceDir,
                maxTurns: 6,
                tools: roleToolSet(role),
                instructions: ROLE_INSTRUCTIONS[role],
              });
              const rDoc = await tx.doc(RoleMetaDoc, convId);
              rDoc.role = role;
              rDoc.workerId = workerId;
              rDoc.requireVerified = false;
              const sDoc = await tx.doc(SwarmDoc);
              sDoc.workers[workerId] = { workerId, role, convId, createdAt: now, status: "running" };
              sDoc.cronJobs[jobId] = { ...(sDoc.cronJobs[jobId] || {}), lastAction: "draft_only", lastEventAction: "draft_only", lastTickAt: now };
            }, context);
            const h = await runtime.conversation(convId, context);
            if (h) {
              await h.submit(
                {
                  type: "input",
                  content: `Handle incoming ${kind} event and store a human-reviewable draft via \`save_draft\` (1 ticket per human${humanKeyField ? `, key by ${humanKeyField}` : ""}; NEVER send externally):\n\n${rawEvent}`,
                },
                context,
              );
            }
          } else {
            await runtime.commit(async (tx) => {
              const sDoc = await tx.doc(SwarmDoc);
              sDoc.cronJobs[jobId] = { ...(sDoc.cronJobs[jobId] || {}), lastAction: "stay_silent", lastEventAction: "stay_silent", lastTickAt: now };
            }, context);
          }
        } else {
          await runtime.commit(async (tx) => {
            const sDoc = await tx.doc(SwarmDoc);
            sDoc.cronJobs[jobId] = { ...(sDoc.cronJobs[jobId] || {}), lastAction: "idle_empty", lastTickAt: now };
          }, context);
        }

        const safeEvery = Math.max(250, Number(everyMs) || 60_000);
        await runtime.sleepUntil(
          now + safeEvery,
          { phase: "tick", ticks: (cp.ticks || 0) + 1, lastOffset: nextOffset, jobId },
          context,
        );
      },
    },
    async abort(_task, runtime, context) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  // Durable recurring worker: permanent conversation, zero-token sleep between runs.
  // A busy worker is skipped rather than queued, preventing unbounded overlapping submissions.
  const ForeverWorkTask = defineTask({
    name: "swarm.forever_work",
    version: 1,
    initial: (input) => ({ phase: "tick", runs: 0, workerId: input.workerId }),
    phases: {
      async tick(task, runtime, context) {
        const { workerId } = task.input;
        const now = runtime.now();
        const swarm = (await runtime.snapshot(SwarmDoc, context)) || { workers: {} };
        const worker = swarm.workers?.[workerId];
        if (!worker) return runtime.commit(() => ({ status: "terminal", outcome: { status: "done", reason: "worker_missing" } }), context);
        const everyMs = Math.max(MIN_WORKER_INTERVAL_MS, Number(worker.everyMs) || 60_000);
        let runs = task.state.checkpoint.runs || 0;
        if (worker.enabled === false) {
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(SwarmDoc);
            if (doc.workers[workerId]) doc.workers[workerId].lastAction = "paused";
          }, context);
          return runtime.sleepUntil(now + everyMs, { phase: "tick", runs: task.state.checkpoint.runs || 0, workerId }, context);
        }
        const live = await runtime.snapshot(LiveDoc, worker.convId, context);
        if (live?.run) {
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(SwarmDoc);
            if (doc.workers[workerId]) doc.workers[workerId].lastAction = "skipped_overlap";
          }, context);
        } else {
          runs += 1;
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(SwarmDoc);
            const w = doc.workers[workerId];
            if (w) Object.assign(w, { lastRunAt: now, lastAction: "submitted", runCount: (w.runCount || 0) + 1 });
          }, context);
          const conv = await runtime.conversation(worker.convId, context);
          if (conv) {
            await conv.submit({
              type: "input",
              content: `[RECURRING RUN ${runs} | ORCHESTRATION=${worker.orchestrationId} | WORKER=${workerId}]\n${worker.goal}\n\nPerform this run now. Keep prior conversation context; do not repeat completed work unless the goal requires it.`,
            }, context);
          }
        }
        await runtime.sleepUntil(now + everyMs, { phase: "tick", runs, workerId }, context);
      },
    },
    async abort(_task, runtime, context) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  // A busy Lead must not swallow an independent new request as steering. Keep its original
  // user entry in the requester transcript, work in an isolated durable conversation, and
  // append the answer back passively. This task owns delivery so restart/retry cannot lose it.
  const ParallelInboxTask = defineTask({
    name: "swarm.parallel_inbox",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      async deliver(task, runtime, context) {
        const { workerId, requesterConvId } = task.input;
        const swarm = (await runtime.snapshot(SwarmDoc, context)) || { workers: {} };
        const worker = swarm.workers?.[workerId];
        if (!worker) throw new Error(`Missing parallel inbox worker: ${workerId}`);
        const live = await runtime.snapshot(LiveDoc, worker.convId, context);
        if (!worker.parallelSubmissionId) {
          if (live?.run) return runtime.sleepUntil(runtime.now() + 100, { phase: "deliver" }, context);
          const workerConv = await runtime.conversation(worker.convId, context);
          const sub = await workerConv.submit({
            type: "input", requestId: `parallel-inbox-work-${workerId}`, content: worker.parallelContent,
          }, context);
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(SwarmDoc);
            if (doc.workers[workerId]) doc.workers[workerId].parallelSubmissionId = sub.id;
          }, context);
          return runtime.sleepUntil(runtime.now() + 100, { phase: "deliver" }, context);
        }
        const settled = await (await harnessRef.submission(worker.parallelSubmissionId, context)).status(context);
        if (settled.status !== "done" && settled.status !== "unanswered") {
          return runtime.sleepUntil(runtime.now() + 100, { phase: "deliver" }, context);
        }
        let text;
        let failed = settled.status !== "done";
        if (failed) text = `Parallel request failed (${settled.reason || settled.status}).`;
        else {
          const answer = await workerConvEntry(worker.convId, settled.answer);
          text = extractAssistantText(answer) || "Parallel request finished without an answer.";
        }
        const requester = await runtime.conversation(requesterConvId, context);
        await requester.submit({
          type: "write",
          requestId: `parallel-inbox-result-${workerId}`,
          entry: {
            kind: "swarm.parallel_result",
            data: { role: "assistant", text, workerId, conversationId: worker.convId },
          },
        }, context);
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(SwarmDoc);
          const w = doc.workers[workerId];
          if (w) Object.assign(w, { parallelAnswer: text, parallelStatus: failed ? "failed" : "done" });
          return { status: "terminal", outcome: { status: "completed", result: { workerId, status: failed ? "failed" : "done" } } };
        }, context);
      },
    },
    async abort(_task, runtime, context) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  async function workerConvEntry(convId, entryId) {
    const conv = await harnessRef.conversation(convId, BACKGROUND_CONTEXT);
    return conv.commit((tx) => tx.entry(AssistantEntry, entryId), BACKGROUND_CONTEXT);
  }

  // Old inline images are replayed with every turn and alone can exceed the upstream body limit
  // ("413: Request too large"). Only the current turn keeps its bytes; older image blocks are
  // replaced by a marker text block so the text history stays complete.
  const IMAGE_MARKER_RE = /\[image ([a-f0-9]{32}) omitted from history\]/g;

  function hasImageBlocks(messages) {
    return messages.some((m) => Array.isArray(m?.content) && m.content.some((b) => b?.type === "image"));
  }

  function withoutImageBlocks(message) {
    if (!Array.isArray(message?.content)) return message;
    const content = message.content.map((block) =>
      block?.type === "image"
        ? { type: "text", text: `[image ${imageId(Buffer.from(String(block.data || ""), "base64"))} omitted from history]` }
        : block,
    );
    return { ...message, content };
  }

  /** Strip image payloads from every entry already in the conversation. Returns edited entry count. */
  async function pruneReplayedImages(conv) {
    const ctx = await conv.context(BACKGROUND_CONTEXT);
    const edits = [];
    for (const entry of ctx.entries) {
      const messages = entry.model ?? [];
      if (!hasImageBlocks(messages)) continue;
      edits.push({ target: entry.id, action: "replace", messages: messages.map(withoutImageBlocks) });
    }
    if (!edits.length) return 0;
    await conv.submit({ type: "write", entry: { kind: "swarm.image_prune", edits } }, BACKGROUND_CONTEXT);
    return edits.length;
  }

  // Read full non-truncated transcript of any sibling conversation
  async function readConversationTranscript(convId, maxEntries = 40) {
    if (!harnessRef) return [];
    const conv = await harnessRef.conversation(convId, BACKGROUND_CONTEXT);
    if (!conv) return [];
    const ctx = await conv.context(BACKGROUND_CONTEXT);
    return ctx.entries.slice(-maxEntries).map((e) => {
      const m = e.model?.[0];
      if (!m) return { id: e.id, kind: e.kind, ...(e.data || {}) };
      if (e.kind === "swarm.parallel_result") {
        return { id: e.id, kind: e.kind, role: "assistant", text: extractAssistantText(m), ...(e.data || {}) };
      }
      if (m.role === "user") {
        if (typeof m.content === "string") return { id: e.id, role: "user", text: m.content };
        const blocks = m.content || [];
        const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
        // History carries content-addressed ids only, never the base64 payload; pruned turns keep the id in text.
        const images = [
          ...blocks.filter((b) => b.type === "image").map((b) => imageId(Buffer.from(String(b.data || ""), "base64"))),
          ...[...text.matchAll(IMAGE_MARKER_RE)].map((m) => m[1]),
        ];
        return { id: e.id, role: "user", text, ...(images.length ? { images: [...new Set(images)] } : {}) };
      }
      if (m.role === "assistant") {
        const texts = (m.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
        const thinking = extractAssistantThinking(m);
        const calls = extractAssistantToolCalls(m);
        return {
          id: e.id,
          role: "assistant",
          text: texts,
          ...(thinking ? { thinking } : {}),
          toolCalls: calls,
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
          ...(m.errorMessage ? { errorMessage: m.errorMessage } : {}),
        };
      }
      if (m.role === "toolResult") {
        const text = (m.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
        return { id: e.id, role: "toolResult", toolName: m.toolName, isError: !!m.isError, text: text.slice(0, 4000) };
      }
      return { id: e.id, kind: e.kind };
    });
  }

  async function resolveWorkerModel(role, modelInput = null) {
    if (modelInput?.provider || modelInput?.modelId) {
      const chosen = resolveWorkerModelChoice(models, modelInput.provider, modelInput.modelId);
      if (!chosen) throw new Error(`Unknown or unavailable worker model ${modelInput.provider}/${modelInput.modelId}`);
      return chosen;
    }
    const swarm = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
    const saved = swarm?.workerModelOverride;
    return resolveWorkerModelChoice(models, saved?.provider, saved?.modelId) || roleModels[role] || roleModels.coder;
  }

  async function setWorkerModel(provider, modelId) {
    await refreshModels();
    const chosen = resolveWorkerModelChoice(models, provider, modelId);
    if (!chosen) {
      return {
        error: `Unknown or unavailable worker model \`${String(provider || "")}/${String(modelId || "")}\` in the live PaymentRequired Router catalog`,
        statusCode: 400,
      };
    }
    await harnessRef.commit(async (tx) => {
      const sDoc = await tx.doc(SwarmDoc);
      sDoc.workerModelOverride = { provider: chosen.provider, modelId: chosen.modelId, updatedAt: Date.now() };
    }, BACKGROUND_CONTEXT);
    return { ok: true, active: chosen };
  }

  async function createNamedOrchestration(input) {
    const args = validateOrchestrationInput(input, workspaceDir);
    const chosenModel = roleModels.lead;
    const swarm = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
    if (Object.keys(swarm?.orchestrations || {}).length >= 50) throw new Error("Orchestration limit reached (50)");
    if (args.cwd && args.cwd.startsWith(workspaceDir)) {
      await mkdir(args.cwd, { recursive: true });
    }
    const id = `orch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    const initialInstructions = await composeInstructionsWithMemory(
      buildOrchestrationInstructions({ id, ...args, cwd: args.cwd || workspaceDir }),
    );
    let convId;
    await harnessRef.commit(async (tx) => {
      const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
      convId = c.id;
      await configure(tx, convId, {
        model: chosenModel,
        thinkingLevel: "max",
        cwd: args.cwd || workspaceDir,
        maxTurns: 20,
        tools: roleToolSet("orchestrator", args.preset),
        instructions: initialInstructions,
      });
      const meta = await tx.doc(RoleMetaDoc, convId);
      Object.assign(meta, {
        role: "orchestrator",
        workerId: id,
        orchestrationId: id,
        preset: args.preset,
        cwd: args.cwd || workspaceDir,
        requireVerified: false,
      });
      const doc = await tx.doc(SwarmDoc);
      doc.orchestrations ||= {};
      doc.orchestrations[id] = {
        id,
        name: args.name,
        convId,
        createdAt: now,
        preset: args.preset,
        group: args.group,
        cwd: args.cwd || workspaceDir,
        repoUrl: args.repoUrl,
        instructions: args.instructions,
        skillIds: args.skillIds,
        usedSkills: [...args.skillIds],
        ...(args.model ? { model: chosenModel } : {}),
      };
    }, BACKGROUND_CONTEXT);
    await refreshSkillContext(convId, { force: true });
    return {
      id,
      name: args.name,
      conversationId: convId,
      preset: args.preset,
      group: args.group,
      cwd: args.cwd || workspaceDir,
      repoUrl: args.repoUrl,
      instructions: args.instructions,
      skillIds: args.skillIds,
      usedSkills: [...args.skillIds],
      ...(args.model ? { model: chosenModel } : {}),
    };
  }

  async function updateNamedOrchestration(id, patch) {
    if (!id) throw new Error("id is required");
    const swarm = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
    if (id === DEFAULT_ORCHESTRATION_ID) {
      const general = swarm?.orchestrations?.[DEFAULT_ORCHESTRATION_ID] || null;
      const skillIds = patch?.skillIds !== undefined
        ? normalizeSkillIds(patch.skillIds)
        : normalizeSkillIds(general?.skillIds || []);
      await harnessRef.commit(async (tx) => {
        const doc = await tx.doc(SwarmDoc);
        doc.orchestrations ||= {};
        doc.orchestrations[DEFAULT_ORCHESTRATION_ID] = {
          ...(doc.orchestrations[DEFAULT_ORCHESTRATION_ID] || {
            id: DEFAULT_ORCHESTRATION_ID,
            name: "code-emin-de",
            convId: ROOT_CONVERSATION_ID,
            createdAt: 0,
          }),
          skillIds,
        };
        recordUsedSkills(doc.orchestrations[DEFAULT_ORCHESTRATION_ID], skillIds);
      }, BACKGROUND_CONTEXT);
      await refreshSkillContext(ROOT_CONVERSATION_ID, { force: true });
      return { ok: true, id: DEFAULT_ORCHESTRATION_ID, conversationId: ROOT_CONVERSATION_ID, skillIds };
    }
    const existing = swarm?.orchestrations?.[id];
    if (!existing) throw new Error(`Unknown orchestration: ${id}`);
    const merged = {
      name: patch?.name ?? existing.name,
      preset: patch?.preset ?? existing.preset ?? "custom",
      group: patch?.group ?? existing.group,
      cwd: patch?.cwd !== undefined ? patch.cwd : (existing.cwd || ""),
      repoUrl: patch?.repoUrl !== undefined ? patch.repoUrl : (existing.repoUrl || ""),
      instructions: patch?.instructions !== undefined ? patch.instructions : (existing.instructions || ""),
      skillIds: patch?.skillIds !== undefined ? patch.skillIds : (existing.skillIds || []),
      provider: patch?.provider !== undefined ? patch.provider : existing.model?.provider,
      modelId: patch?.modelId !== undefined ? patch.modelId : existing.model?.modelId,
    };
    const args = validateOrchestrationInput(merged, workspaceDir);
    const chosenModel = roleModels.lead;
    if (args.cwd && args.cwd.startsWith(workspaceDir)) {
      await mkdir(args.cwd, { recursive: true });
    }
    const updatedInstructions = await composeInstructionsWithMemory(
      buildOrchestrationInstructions({ id, ...args, cwd: args.cwd || workspaceDir }),
    );
    await harnessRef.commit(async (tx) => {
      await configure(tx, existing.convId, {
        model: chosenModel,
        thinkingLevel: "max",
        cwd: args.cwd || workspaceDir,
        maxTurns: 20,
        tools: roleToolSet("orchestrator", args.preset),
        instructions: updatedInstructions,
      });
      const meta = await tx.doc(RoleMetaDoc, existing.convId);
      Object.assign(meta, {
        role: "orchestrator",
        workerId: id,
        orchestrationId: id,
        preset: args.preset,
        cwd: args.cwd || workspaceDir,
        requireVerified: false,
      });
      const doc = await tx.doc(SwarmDoc);
      const nextOrch = {
        ...doc.orchestrations[id],
        name: args.name,
        preset: args.preset,
        group: args.group,
        cwd: args.cwd || workspaceDir,
        repoUrl: args.repoUrl,
        instructions: args.instructions,
        skillIds: args.skillIds,
        ...(typeof patch?.archived === "boolean" ? { archived: patch.archived } : {}),
      };
      recordUsedSkills(nextOrch, args.skillIds);
      if (args.model) nextOrch.model = chosenModel;
      else delete nextOrch.model;
      doc.orchestrations[id] = nextOrch;
    }, BACKGROUND_CONTEXT);
    await refreshSkillContext(existing.convId, { force: true });
    return {
      ok: true,
      id,
      name: args.name,
      conversationId: existing.convId,
      preset: args.preset,
      group: args.group,
      cwd: args.cwd || workspaceDir,
      repoUrl: args.repoUrl,
      instructions: args.instructions,
      skillIds: args.skillIds,
      usedSkills: dedupeSlugs([...(existing.usedSkills || []), ...args.skillIds]),
    };
  }

  async function createPersistentWorker(orchestrationId, input) {
    const args = validateWorkerInput(input);
    let targetCwd = workspaceDir;
    if (orchestrationId !== DEFAULT_ORCHESTRATION_ID) {
      const snap = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
      const orch = snap?.orchestrations?.[orchestrationId];
      if (!orch) throw new Error(`Unknown orchestration: ${orchestrationId}`);
      if (orch.cwd) targetCwd = orch.cwd;
    }
    const workerId = `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const mRef = await resolveWorkerModel(args.role, args.model);
    const requireVerified = args.role === "coder";
    const now = Date.now();
    let convId;
    let taskId = null;
    await harnessRef.commit(async (tx) => {
      const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
      convId = c.id;
      await configure(tx, convId, {
        model: mRef,
        thinkingLevel: args.mode === "recurring" ? (ROLE_THINKING.watcher || "low") : (ROLE_THINKING[args.role] || "low"),
        cwd: targetCwd,
        maxTurns: args.role === "coder" ? 40 : 16,
        tools: roleToolSet(args.role),
        instructions: ROLE_INSTRUCTIONS[args.role] || ROLE_INSTRUCTIONS.coder,
      });
      const meta = await tx.doc(RoleMetaDoc, convId);
      Object.assign(meta, { role: args.role, workerId, orchestrationId, cwd: targetCwd, requireVerified });
      if (args.mode === "recurring") {
        taskId = await tx.createTask(ForeverWorkTask, { workerId }, {
          ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true,
        });
      }
      const doc = await tx.doc(SwarmDoc);
      doc.workers[workerId] = {
        workerId, orchestrationId, name: args.name, role: args.role, modelId: mRef.modelId,
        convId, requireVerified, goal: args.goal, mode: args.mode, everyMs: args.everyMs,
        skillIds: args.skillIds, usedSkills: [...args.skillIds],
        enabled: true, runCount: 0, taskId, createdAt: now,
        supervisor: { status: "supervising", autoResumes: 0, nextAt: 0 },
      };
    }, BACKGROUND_CONTEXT);
    await refreshSkillContext(convId, { force: true });
    const conv = await harnessRef.conversation(convId, BACKGROUND_CONTEXT);
    if (args.mode === "once") {
      await conv.submit({ type: "input", content: `[ONE-SHOT | ORCHESTRATION=${orchestrationId} | WORKER=${workerId}]\n${args.goal}` }, BACKGROUND_CONTEXT);
    }
    harnessRef.resume();
    return { id: workerId, orchestrationId, conversationId: convId, taskId, ...args };
  }

  async function triggerPersistentWorker(workerId) {
    const snap = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
    const worker = snap?.workers?.[workerId];
    if (!worker?.orchestrationId || worker.enabled === false) throw new Error("Worker is unknown or paused");
    const live = await harnessRef.snapshot(LiveDoc, worker.convId, BACKGROUND_CONTEXT);
    if (live?.run) throw new Error("Worker is already running");
    const conv = await harnessRef.conversation(worker.convId, BACKGROUND_CONTEXT);
    await harnessRef.commit(async (tx) => {
      const doc = await tx.doc(SwarmDoc);
      const w = doc.workers[workerId];
      Object.assign(w, { lastRunAt: Date.now(), lastAction: "manual", runCount: (w.runCount || 0) + 1 });
    }, BACKGROUND_CONTEXT);
    await conv.submit({ type: "input", content: `[MANUAL RUN | ORCHESTRATION=${worker.orchestrationId} | WORKER=${workerId}]\n${worker.goal}` }, BACKGROUND_CONTEXT);
    harnessRef.resume();
    return { ok: true, workerId, conversationId: worker.convId };
  }

  const spawnWorkerTool = defineTool({
    name: "spawn_worker",
    description:
      "Spawn an isolated parallel background subagent conversation (`coder`, `reviewer`, `planner`, `support`, `social`, `watcher`). Returns immediately without blocking chat.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        workerId: { type: "string", description: "Unique short ID, e.g. 'w-auth' or 'rev-auth'" },
        role: { type: "string", enum: ["coder", "reviewer", "planner", "support", "social", "watcher"] },
        provider: { type: "string", enum: ["paymentrequired"], description: "Optional PaymentRequired Router provider for this worker." },
        modelId: { type: "string", description: "Optional live-catalog model for this worker; defaults to the selected worker model." },
        brief: { type: "string", description: "Complete task instructions, target files, and bus coordination topics." },
        requireVerified: { type: "boolean", description: "Require `Verified: PASS` before worker can finish (default true for coder)." },
        skillIds: { type: "array", items: { type: "string" }, description: "Optional pinned skill slugs (max 10)." },
      },
      required: ["workerId", "role", "brief"],
    },
    async execute(args, api, context) {
      const role = args.role;
      const mRef = await resolveWorkerModel(role, args.provider || args.modelId ? { provider: args.provider, modelId: args.modelId } : null);
      const requireVerified = args.requireVerified ?? role === "coder";
      const pinnedSkills = normalizeSkillIds(args.skillIds);
      const parentMeta = await api.snapshot(RoleMetaDoc, api.conversationId, context);
      const orchestrationId = parentMeta?.orchestrationId || DEFAULT_ORCHESTRATION_ID;
      const targetCwd = parentMeta?.cwd || workspaceDir;
      let convId;
      await api.commit(async (tx) => {
        const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
        convId = c.id;
        await configure(tx, convId, {
          model: mRef,
          thinkingLevel: ROLE_THINKING[role] || "low",
          cwd: targetCwd,
          maxTurns: role === "coder" ? 40 : 16,
          tools: roleToolSet(role),
          instructions: ROLE_INSTRUCTIONS[role] || ROLE_INSTRUCTIONS.coder,
        });
        const rDoc = await tx.doc(RoleMetaDoc, convId);
        rDoc.role = role;
        rDoc.workerId = args.workerId;
        rDoc.orchestrationId = orchestrationId;
        rDoc.cwd = targetCwd;
        rDoc.requireVerified = requireVerified;

        const sDoc = await tx.doc(SwarmDoc);
        sDoc.workers[args.workerId] = {
          workerId: args.workerId,
          orchestrationId,
          name: args.workerId,
          mode: "once",
          role,
          modelId: mRef.modelId,
          convId,
          requireVerified,
          goal: args.brief, // original goal survives every auto-resume
          skillIds: pinnedSkills,
          usedSkills: [...pinnedSkills],
          createdAt: Date.now(),
          supervisor: { status: "supervising", autoResumes: 0, nextAt: 0 },
        };
      }, context);

      await refreshSkillContext(convId);
      const handle = await api.conversation(convId, context);
      await handle.submit(
        {
          type: "input",
          content: `[WORKER_ID=${args.workerId} | ROLE=${role} | WORKSPACE=${targetCwd}]\n${args.brief}`,
        },
        context,
      );
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({ spawned: true, workerId: args.workerId, role, modelId: mRef.modelId, conversationId: convId }),
          },
        ],
      };
    },
  });

  const requestReviewTool = defineTool({
    name: "request_review",
    description: "Spawn the dedicated Security Reviewer (`GLM-5.3` / `DeepSeek V4 Pro`) on files you finished.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        fromWorkerId: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        deep: { type: "boolean", description: "Use DeepSeek V4 Pro instead of GLM-5.3 for deep audit." },
      },
      required: ["fromWorkerId", "files"],
    },
    async execute(args, api, context) {
      const reviewerId = `rev-${args.fromWorkerId}-${Date.now().toString(36).slice(-4)}`;
      const mRef = args.deep ? roleModels.reviewerDeep : roleModels.reviewer;
      let convId;
      await api.commit(async (tx) => {
        const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
        convId = c.id;
        await configure(tx, convId, {
          model: mRef,
          thinkingLevel: "max",
          cwd: workspaceDir,
          maxTurns: 8,
          tools: roleToolSet("reviewer"),
          instructions: ROLE_INSTRUCTIONS.reviewer,
        });
        const rDoc = await tx.doc(RoleMetaDoc, convId);
        rDoc.role = "reviewer";
        rDoc.workerId = reviewerId;
        rDoc.requireVerified = false;
        const sDoc = await tx.doc(SwarmDoc);
        sDoc.workers[reviewerId] = { workerId: reviewerId, role: "reviewer", modelId: mRef.modelId, convId, createdAt: Date.now() };
      }, context);

      await refreshSkillContext(convId);
      const handle = await api.conversation(convId, context);
      await handle.submit(
        {
          type: "input",
          content: `Audit files ${args.files.join(", ")} for worker ${args.fromWorkerId}. Post verdict to \`${args.fromWorkerId}\` via \`bus_send\` under topic \`review\` and end with VERDICT: APPROVE or VERDICT: REQUEST_CHANGES.`,
        },
        context,
      );
      return { output: [{ type: "text", text: JSON.stringify({ reviewerId, conversationId: convId, modelId: mRef.modelId }) }] };
    },
  });

  const readSiblingTool = defineTool({
    name: "read_sibling",
    description: "Read full non-summarized messages and tool outputs of another session/worker by workerId or conversationId.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        workerId: { type: "string" },
        conversationId: { type: "number" },
        maxEntries: { type: "number" },
      },
    },
    async execute(args, api, context) {
      let targetId = args.conversationId;
      if (!targetId && args.workerId) {
        const s = (await api.snapshot(SwarmDoc, context)) ?? { workers: {} };
        targetId = args.workerId === "lead" ? ROOT_CONVERSATION_ID : s.workers?.[args.workerId]?.convId;
      }
      if (!targetId) {
        return { isError: true, output: [{ type: "text", text: `Unknown sibling worker: ${args.workerId || args.conversationId}` }] };
      }
      const [transcript, usageSnap, liveSnap] = await Promise.all([
        readConversationTranscript(targetId, args.maxEntries || 30),
        api.snapshot(UsageDoc, targetId, context),
        api.snapshot(LiveDoc, targetId, context),
      ]);
      const state = liveSnap?.run ? "running" : liveSnap?.runFailure ? `failed:${liveSnap.runFailure.reason}` : "idle_done";
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({ conversationId: targetId, state, runFailure: liveSnap?.runFailure ?? null, usage: usageSnap ?? null, entries: transcript }),
          },
        ],
      };
    },
  });

  const listWorkersTool = defineTool({
    name: "list_workers",
    description: "List all workers with live run state (`running` / `idle_done` / `failed:turn_limit`), exact per-worker token/cost telemetry, cron jobs, and alerts.",
    replay: "safe",
    parameters: { type: "object", properties: {} },
    async execute(_args, api, context) {
      const s = (await api.snapshot(SwarmDoc, context)) ?? { workers: {}, cronJobs: {}, alerts: [], approvals: [] };
      const enrichedWorkers = {};
      for (const [wid, w] of Object.entries(s.workers || {})) {
        const [uSnap, lSnap] = await Promise.all([
          api.snapshot(UsageDoc, w.convId, context),
          api.snapshot(LiveDoc, w.convId, context),
        ]);
        let tokens = 0;
        let costUsd = 0;
        for (const m of Object.values(uSnap?.models || {})) {
          tokens += m.totalTokens ?? 0;
          costUsd += m.cost?.total ?? 0;
        }
        enrichedWorkers[wid] = {
          ...w,
          liveState: lSnap?.run ? "running" : lSnap?.runFailure ? `stopped:${lSnap.runFailure.reason}` : "done",
          turnsUsed: lSnap?.run?.turns ?? null,
          runFailure: lSnap?.runFailure ?? null,
          usage: { totalTokens: tokens, costUsd: +costUsd.toFixed(5), models: uSnap?.models ?? {} },
        };
      }
      const leadUsage = await api.snapshot(UsageDoc, ROOT_CONVERSATION_ID, context);
      return { output: [{ type: "text", text: JSON.stringify({ ...s, workers: enrichedWorkers, leadUsage }) }] };
    },
  });

  const busSendTool = defineTool({
    name: "bus_send",
    description: "Send a message on the shared SQLite AgentBus (`to: '*'` broadcasts to all agents).",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        topic: { type: "string" },
        body: { type: "string" },
        replyTo: { type: "number" },
      },
      required: ["from", "to", "topic", "body"],
    },
    async execute(args) {
      const msg = bus.send(args);
      return { output: [{ type: "text", text: JSON.stringify(msg) }] };
    },
  });

  const busInboxTool = defineTool({
    name: "bus_inbox",
    description: "Read or FTS5-search messages on the shared SQLite AgentBus.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        unreadOnly: { type: "boolean" },
        ackRead: { type: "boolean" },
        searchQuery: { type: "string" },
      },
      required: ["agentId"],
    },
    async execute(args) {
      const rows = args.searchQuery
        ? bus.search(args.searchQuery)
        : bus.inbox(args.agentId, { unreadOnly: args.unreadOnly ?? false });
      if (args.ackRead && !args.searchQuery) {
        for (const r of rows) bus.ack(args.agentId, r.id);
      }
      return { output: [{ type: "text", text: JSON.stringify(rows) }] };
    },
  });

  const saveDraftTool = defineTool({
    name: "save_draft",
    description:
      "Save or update a human-approval draft (`support` enforces strictly 1 open ticket/draft per humanKey; never sends externally).",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["support", "social", "incident"] },
        humanKey: { type: "string", description: "Customer email/handle or post slug (deduplicated 1-per-human for support)." },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["channel", "humanKey", "body"],
    },
    async execute(args, api, context) {
      const key = `${args.channel}:${args.humanKey.trim().toLowerCase()}`;
      let saved;
      await api.commit(async (tx) => {
        const sDoc = await tx.doc(SwarmDoc);
        const prev = sDoc.drafts[key];
        saved = {
          key,
          channel: args.channel,
          humanKey: args.humanKey.trim().toLowerCase(),
          subject: args.subject || prev?.subject || "",
          body: args.body,
          status: "draft_pending_human",
          revisions: (prev?.revisions || 0) + 1,
          updatedAt: Date.now(),
        };
        sDoc.drafts[key] = saved;
      }, context);
      bus.send({ from: args.channel, to: "lead", topic: "DRAFT_READY", body: `${key} (rev ${saved.revisions})` });
      return { output: [{ type: "text", text: JSON.stringify(saved) }] };
    },
  });

  const listDraftsTool = defineTool({
    name: "list_drafts",
    description: "List pending support/social/incident drafts awaiting human review.",
    replay: "safe",
    parameters: { type: "object", properties: {} },
    async execute(_args, api, context) {
      const s = (await api.snapshot(SwarmDoc, context)) ?? { drafts: {} };
      return { output: [{ type: "text", text: JSON.stringify(Object.values(s.drafts)) }] };
    },
  });

  const memoryWakeTool = defineTool({
    name: "memory_wake",
    description: "Read permanent cross-session OptMem binary summary tree (`memo wake`) shared across all agents.",
    replay: "safe",
    parameters: { type: "object", properties: {} },
    async execute() {
      const out = await optmem.wake();
      return { output: [{ type: "text", text: out }] };
    },
  });

  const memoryNoteTool = defineTool({
    name: "memory_note",
    description: "Record one permanent cross-session memory (`<=275` chars) shared across all agents and auto-drain OptMem `nap` merges.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: { note: { type: "string" } },
      required: ["note"],
    },
    async execute(args, api, context) {
      let text = String(args.note || "").trim();
      const meta = await api.snapshot(RoleMetaDoc, api.conversationId, context).catch(() => null);
      if (meta?.role === "orchestrator" && meta?.orchestrationId && !text.startsWith("[")) {
        const snap = await api.snapshot(SwarmDoc, context).catch(() => null);
        const label = snap?.orchestrations?.[meta.orchestrationId]?.name || meta.orchestrationId;
        text = `[${label}] ${text}`;
      }
      const res = await optmem.note(text);
      return { output: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  const memoryRecallTool = defineTool({
    name: "memory_recall",
    description: "Regex search across every raw memory ever recorded in OptMem (`memo recall`).",
    replay: "safe",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" } },
      required: ["pattern"],
    },
    async execute(args) {
      const out = await optmem.recall(args.pattern);
      return { output: [{ type: "text", text: out || "(no matches)" }] };
    },
  });

  const listSkillsTool = defineTool({
    name: "list_skills",
    description: "List available reusable playbook skills (slug + 1-line when-to-use). Load one with `load_skill` only when relevant.",
    replay: "safe",
    parameters: { type: "object", properties: {} },
    async execute() {
      const all = await skills.list();
      const out = all.map(({ slug, name, description }) => ({ slug, name, description }));
      return { output: [{ type: "text", text: JSON.stringify({ skills: out }) }] };
    },
  });

  const loadSkillTool = defineTool({
    name: "load_skill",
    description: "Load one skill's markdown playbook by slug (on-demand; records it in the session's usedSkills).",
    replay: "safe",
    parameters: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
    async execute(args, api, context) {
      const slug = String(args.slug || "").trim().toLowerCase();
      const skill = await skills.get(slug);
      if (!skill) {
        return { isError: true, output: [{ type: "text", text: `Unknown skill: ${slug}` }] };
      }
      await api.commit(async (tx) => {
        const sDoc = await tx.doc(SwarmDoc);
        let owner = skillOwnerFor(sDoc, api.conversationId);
        if (!owner && api.conversationId === ROOT_CONVERSATION_ID) {
          sDoc.orchestrations ||= {};
          sDoc.orchestrations[DEFAULT_ORCHESTRATION_ID] ||= {
            id: DEFAULT_ORCHESTRATION_ID,
            name: "code-emin-de",
            convId: ROOT_CONVERSATION_ID,
            createdAt: 0,
            skillIds: [],
          };
          owner = sDoc.orchestrations[DEFAULT_ORCHESTRATION_ID];
        }
        recordUsedSkills(owner, [skill.slug]);
      }, context);
      return {
        output: [{ type: "text", text: JSON.stringify({ slug: skill.slug, name: skill.name, description: skill.description, body: skill.body }) }],
      };
    },
  });

  const walletBalanceTool = defineTool({
    name: "wallet_balance",
    description: "Check Agent Wallet (wallet.paymentrequired.com) USDC balance, address, and daily x402 spend cap usage.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Bypass 30s balance cache." },
      },
    },
    async execute(args) {
      const status = await x402.getWalletStatus({ refresh: Boolean(args?.refresh) });
      return { output: [{ type: "text", text: JSON.stringify(status) }] };
    },
  });

  const listX402ToolsTool = defineTool({
    name: "list_x402_tools",
    description: "List connected x402 / treg.to paid tools with slugs, protocols, per-call caps, and remaining daily USD budget.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        includeDisabled: { type: "boolean", description: "Include disabled tools." },
      },
    },
    async execute(args) {
      const [tools, spend] = await Promise.all([
        args?.includeDisabled ? x402.list() : x402.listEnabled(),
        x402.getSpend(),
      ]);
      return { output: [{ type: "text", text: JSON.stringify({ tools, spend }) }] };
    },
  });

  const x402CallTool = defineTool({
    name: "x402_call",
    description: "Call a registered & enabled x402 or treg.to tool by slug with enforced per-call and daily USD caps (optional dryRun).",
    replay: "unsafe",
    parameters: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Registered tool slug (from list_x402_tools)." },
        path: { type: "string", description: "Optional relative path (no '..' or host override; for treg: 'catalog/...' for free GET or tool route)." },
        query: { type: "object", description: "Optional query string key/value pairs." },
        body: { description: "Optional JSON request body." },
        maxPriceUsd: { type: "number", description: "Optional per-call cap override (cannot exceed tool/global cap)." },
        dryRun: { type: "boolean", description: "Estimate/preview without spending USDC." },
      },
      required: ["slug"],
    },
    async execute(args, api, context) {
      const meta = await api.snapshot(RoleMetaDoc, api.conversationId, context).catch(() => null);
      const caller = meta?.workerId || meta?.role || "lead";
      try {
        const res = await x402.callTool({
          slug: args.slug,
          path: args.path,
          query: args.query,
          body: args.body,
          maxPriceUsd: args.maxPriceUsd,
          dryRun: Boolean(args.dryRun),
          caller,
        });
        return { isError: !res.ok, output: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { isError: true, output: [{ type: "text", text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }] };
      }
    },
  });

  const listAgentsTool = defineTool({
    name: "list_agents",
    description: "List all durable Agent-Orchestrators (General, repo owners, marketers, security reviewers) with id, name, group, preset, cwd, and state.",
    replay: "safe",
    parameters: { type: "object", properties: {} },
    async execute() {
      const agents = await listOrchestrationsSnapshot();
      return { output: [{ type: "text", text: JSON.stringify(agents) }] };
    },
  });

  const askAgentTool = defineTool({
    name: "ask_agent",
    description: "Delegate a task or question to another Agent-Orchestrator by id or name (e.g. 'security-review-agent', 'linkedin-marketer', 'nuri-website', 'general'). Queues non-blocking into its durable conversation and logs on AgentBus.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target agent orchestration id or name (case-insensitive)." },
        brief: { type: "string", description: "Concrete request, file paths, or context for the target agent." },
      },
      required: ["target", "brief"],
    },
    async execute(args, api, context) {
      const callerMeta = await api.snapshot(RoleMetaDoc, api.conversationId, context);
      const fromId = callerMeta?.workerId || "lead";
      const needle = String(args.target || "").trim().toLowerCase();
      const all = await listOrchestrationsSnapshot();
      const target = all.find((a) => a.id.toLowerCase() === needle || a.name.toLowerCase() === needle);
      if (!target) {
        return { output: [{ type: "text", text: JSON.stringify({ delegated: false, error: `Unknown agent: ${args.target}` }) }] };
      }
      if (target.conversationId === api.conversationId) {
        return { output: [{ type: "text", text: JSON.stringify({ delegated: false, error: "Cannot delegate to self" }) }] };
      }
      const body = String(args.brief || "").trim();
      bus.send({ from: fromId, to: target.id, topic: "AGENT_DELEGATE", body });
      const snap = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT).catch(() => null);
      await syncOrchestratorMemory(target.conversationId, target.id === DEFAULT_ORCHESTRATION_ID ? null : snap?.orchestrations?.[target.id]);
      const conv = await harnessRef.conversation(target.conversationId, BACKGROUND_CONTEXT);
      await conv.submit(
        {
          type: "input",
          content: `[DELEGATED FROM ${fromId}]\n${body}\n\n(Reply via \`bus_send\` to \`${fromId}\` when finished.)`,
        },
        BACKGROUND_CONTEXT,
      );
      harnessRef.resume();
      return {
        output: [{ type: "text", text: JSON.stringify({ delegated: true, targetId: target.id, targetName: target.name, conversationId: target.conversationId }) }],
      };
    },
  });

  const scheduleForeverTool = defineTool({
    name: "schedule_forever_agent",
    description: "Start a durable `sleepUntil` forever-agent (`logs`, `support`, `social`) gated by System-1 Jev triage.",
    replay: "safe",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        kind: { type: "string", enum: ["logs", "support", "social"] },
        sourcePath: { type: "string", description: "Optional log/inbox file path to tail incrementally." },
        everyMs: { type: "number", description: "Poll interval in ms (min 250)." },
      },
      required: ["jobId", "kind", "everyMs"],
    },
    async execute(args, api, context) {
      let taskId;
      await api.commit(async (tx) => {
        taskId = await tx.createTask(
          ForeverWatchTask,
          { jobId: args.jobId, kind: args.kind, sourcePath: args.sourcePath || "", everyMs: args.everyMs },
          { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true },
        );
        const sDoc = await tx.doc(SwarmDoc);
        sDoc.cronJobs[args.jobId] = {
          jobId: args.jobId,
          kind: args.kind,
          sourcePath: args.sourcePath || "",
          everyMs: args.everyMs,
          taskId,
          createdAt: Date.now(),
        };
      }, context);
      return { output: [{ type: "text", text: JSON.stringify({ scheduled: true, jobId: args.jobId, taskId }) }] };
    },
  });

  // Durable auto-continue supervisor: bounded turn_limit recovery + lead notifications
  const supervisor = createSupervisor({
    opts: supervisorOpts,
    workers: async () => {
      const s = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) ?? { workers: {} };
      return s.workers || {};
    },
    live: (convId) => harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT),
    patch: async (workerId, mutate) => {
      await harness.commit(async (tx) => {
        const s = await tx.doc(SwarmDoc);
        const w = s.workers[workerId];
        if (w) mutate(w);
      }, BACKGROUND_CONTEXT);
    },
    transcript: readConversationTranscript,
    resumeWorker: async (worker, { notice, summary }) => {
      const conv = await harness.conversation(worker.convId, BACKGROUND_CONTEXT);
      // Never resume over a live run: the scheduler would queue a second input behind it.
      const liveNow = await harness.snapshot(LiveDoc, worker.convId, BACKGROUND_CONTEXT);
      if (!conv || liveNow?.run) return false;
      // A run that keeps asking for more tests must not be starved by its own maxTurns.
      const grown = (worker.maxTurns || 40) + 20;
      await conv.commit(async (tx) => {
        const agent = await tx.doc(RoleMetaDoc, conv.id);
        agent.role = agent.role || worker.role;
        await configure(tx, conv.id, { maxTurns: grown });
        const s = await tx.doc(SwarmDoc);
        const w = s.workers[worker.workerId];
        if (w) w.maxTurns = grown;
      }, BACKGROUND_CONTEXT);
      const ctx = summary?.commit || summary?.tests?.length
        ? `${notice}\n\nAlready reached (authoritative, do not redo): ${summary.commit ? `commit ${summary.commit}; ` : ""}${summary.tests.join(" | ") || "no test output"}.`
        : notice;
      const resumed = await conv.submit({ type: "input", content: ctx }, BACKGROUND_CONTEXT);
      if (worker.parallelInbox) {
        await harness.commit(async (tx) => {
          const s = await tx.doc(SwarmDoc);
          if (s.workers[worker.workerId]) s.workers[worker.workerId].parallelSubmissionId = resumed.id;
        }, BACKGROUND_CONTEXT);
      }
      harness.resume();
      return true;
    },
    notify: async (worker, topic, body, meta = {}) => {
      // Start/resume noise never enters a chat or the bus: only the durable worker patch matters.
      if (NOISE_TOPICS.has(topic)) return;
      const ownerId = String(worker.orchestrationId || DEFAULT_ORCHESTRATION_ID);
      const general = ownerId === DEFAULT_ORCHESTRATION_ID;
      const snap = general ? null : await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT).catch(() => null);
      const orch = general ? null : snap?.orchestrations?.[ownerId];
      // Fail closed: an unknown named owner never falls back to the root chat.
      if (!general && !orch?.convId) {
        console.warn(`[supervisor] unknown orchestration ${ownerId} for ${worker.workerId}: right-panel status only`);
        return;
      }
      const ownerConvId = general ? ROOT_CONVERSATION_ID : orch.convId;
      bus.send({ from: "supervisor", to: general ? "lead" : ownerId, topic, body });
      // Full detail: owning conversation only, and only when it is idle (never interrupt a run).
      const ownerLive = await harness.snapshot(LiveDoc, ownerConvId, BACKGROUND_CONTEXT).catch(() => null);
      if (!ownerLive?.run) {
        const conv = ownerConvId === ROOT_CONVERSATION_ID ? lead : await harness.conversation(ownerConvId, BACKGROUND_CONTEXT);
        if (conv) {
          await conv.submit({ type: "input", content: `[BUS ${topic}]\n${body}` }, BACKGROUND_CONTEXT);
          harness.resume();
        }
      }
      // General keeps only one digest line; root busy -> bus-only digest for the Lead.
      if (general) return;
      const digest = terminalDigest({ workerId: worker.workerId, name: orch.name || ownerId, kind: meta.kind, detail: meta.detail, summary: meta.summary });
      bus.send({ from: "supervisor", to: "lead", topic: "WORKER_DIGEST", body: digest });
      const rootLive = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT).catch(() => null);
      if (rootLive?.run) return;
      await lead.submit({ type: "input", content: `[BUS WORKER_DIGEST]\n${digest}` }, BACKGROUND_CONTEXT);
      harness.resume();
    },
  });

  // Out-of-Core Guardrail & Lifecycle Hook Registry (`src/hooks.mjs`)
  const hookRegistry = new HookRegistry(
    createBuiltinGuardHooks({
      x402,
      onYieldHardTestGate: async (answer, { meta, api }) => {
        if (!meta?.requireVerified) return;
        const txt = extractAssistantText(answer);
        const prevRetries = yieldRetries.get(api.conversationId) || 0;
        const passed = /Verified:\s*PASS/i.test(txt);
        if (!passed && prevRetries < 1) {
          yieldRetries.set(api.conversationId, prevRetries + 1);
          return {
            continue:
              "VERIFICATION GATE: Run ALL syntax checks (`for f in src/*.mjs; do node --check \"$f\"; done`) AND ALL unit test files (`test/*.test.mjs` except `test/swarm.test.mjs`) via `bash`, fix any failing assertion, and end with `Verified: PASS (<test command>)`.",
          };
        }
        if (passed && meta.role === "coder") {
          const gateKey = `hardtest:${api.conversationId}`;
          const prevHard = yieldRetries.get(gateKey) || 0;
          if (prevHard < 2) {
            try {
              await execFileAsync(
                "bash",
                [
                  "-lc",
                  'shopt -s nullglob; ran=0; srcs=0; ' +
                    'for f in src/*.mjs src/*.js src/*.cjs *.mjs *.js *.cjs; do [ -f "$f" ] || continue; srcs=$((srcs+1)); node --no-warnings --check "$f" || exit 1; done; ' +
                    'for t in test/*.test.mjs test/*.test.js test/*.test.cjs src/*.test.mjs src/*.test.js src/*.test.cjs *.test.mjs *.test.js *.test.cjs; do ' +
                    '[ "$t" = "test/swarm.test.mjs" ] && continue; ran=$((ran+1)); node --no-warnings --test "$t" || exit 1; done; ' +
                    'if [ "$ran" -eq 0 ]; then ' +
                    'if [ -f go.mod ]; then go test ./... || exit 1; ran=1; ' +
                    'elif [ -f pyproject.toml ] || [ -f pytest.ini ]; then pytest -q || exit 1; ran=1; fi; fi; ' +
                    'if [ "$ran" -eq 0 ] && [ "$srcs" -gt 0 ]; then echo "HARD GATE: zero test files found/executed for $srcs source file(s)" >&2; exit 1; fi',
                ],
                { cwd: meta?.cwd || workspaceDir, timeout: 45_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
              );
              yieldRetries.delete(gateKey);
              yieldRetries.delete(api.conversationId);
            } catch (err) {
              yieldRetries.set(gateKey, prevHard + 1);
              const out = `${err?.stdout || ""}\n${err?.stderr || err?.message || err}`.trim().slice(-1200);
              return {
                continue: `HARD TEST GATE FAILED — you claimed \`Verified: PASS\`, but automated syntax/unit tests failed in \`${meta?.cwd || workspaceDir}\`. Fix every failure and re-verify before finishing:\n${out}`,
              };
            }
          }
        }
      },
      onYieldAutoBackupGate: async (_answer, { meta, api }) => {
        if (meta?.role !== "lead" || !existsSync(join(SELF_REPO_DIR, ".git"))) return;
        try {
          const { stdout } = await execFileAsync("git", ["-C", SELF_REPO_DIR, "status", "--porcelain"], {
            timeout: 5000,
          });
          if (stdout.trim()) {
            const syncKey = `git:${api.conversationId}`;
            const prevSync = yieldRetries.get(syncKey) || 0;
            if (prevSync < 2) {
              yieldRetries.set(syncKey, prevSync + 1);
              try {
                await execFileAsync(
                  "sudo",
                  ["/usr/local/bin/swarm-ctl", "apply", `auto(${meta.workerId || meta.role}): verified self-update`],
                  { timeout: 45_000 },
                );
              } catch (err) {
                const msg = String(err?.stderr || err?.stdout || err?.message || err).slice(0, 600);
                return {
                  continue: `AUTO-BACKUP GATE FAILED (\`swarm-ctl apply\`): fix syntax/test error before finishing:\n${msg}`,
                };
              }
            }
          }
        } catch {}
      },
    }),
  );
  for (const h of customHooks) hookRegistry.register(h);

  const swarmExtension = defineExtension({
    name: "swarm-core",
    tasks: [ForeverWatchTask, ForeverWorkTask, ParallelInboxTask],
    tools: [
      spawnWorkerTool,
      requestReviewTool,
      readSiblingTool,
      listWorkersTool,
      listAgentsTool,
      askAgentTool,
      busSendTool,
      busInboxTool,
      saveDraftTool,
      listDraftsTool,
      memoryWakeTool,
      memoryNoteTool,
      memoryRecallTool,
      listSkillsTool,
      loadSkillTool,
      walletBalanceTool,
      listX402ToolsTool,
      x402CallTool,
      scheduleForeverTool,
    ],
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          const meta = (await api.snapshot(RoleMetaDoc, api.conversationId, context)) ?? {
            role: "lead",
            workerId: "lead",
            requireVerified: false,
          };
          const res = await hookRegistry.runBeforeTool(call, { meta, api, context, workspaceDir });
          if (res?.block) return { block: res.block };
          if (res?.arguments) return { arguments: res.arguments };
        },
        async afterTool(call, result, api, context) {
          const meta = (await api.snapshot(RoleMetaDoc, api.conversationId, context)) ?? {
            role: "lead",
            workerId: "lead",
            requireVerified: false,
          };
          return hookRegistry.runAfterTool(call, result, { meta, api, context, workspaceDir });
        },
      }),
      hook(GenerationTask, {
        async onYield(answer, api, context) {
          const meta = (await api.snapshot(RoleMetaDoc, api.conversationId, context)) ?? {
            role: "lead",
            requireVerified: false,
          };
          const res = await hookRegistry.runOnYield(answer, { meta, api, context, workspaceDir });
          if (res?.continue) return { continue: res.continue };
        },
      }),
    ],
  });

  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(swarmExtension);

  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        toolExecution: "parallel",
        retry: retryOverride,
        stream: { timeoutMs: streamTimeoutMs },
      onReport,
      },
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd || workspaceDir, shellEnv: { NODE_TEST_CONTEXT: undefined } }),
    },
    BACKGROUND_CONTEXT,
  );
  harnessRef = harness;

  // Ensure Root Lead conversation is configured with Lead profile + V3 Caveman/ADHD + live shared OptMem wake
  const initialLeadInstructions = await composeInstructionsWithMemory(ROLE_INSTRUCTIONS.lead);
  const lead = await harness.root(BACKGROUND_CONTEXT, {
    agent: {
      model: roleModels.lead,
      thinkingLevel: "max",
      cwd: workspaceDir,
      maxTurns: 16,
      tools: roleToolSet("lead"),
      instructions: initialLeadInstructions,
    },
  });
  await lead.commit(async (tx) => {
    await configure(tx, lead.id, {
      model: roleModels.lead,
      thinkingLevel: "max",
      cwd: workspaceDir,
      maxTurns: 16,
      tools: roleToolSet("lead"),
      instructions: initialLeadInstructions,
    });
    const rDoc = await tx.doc(RoleMetaDoc, lead.id);
    rDoc.role = "lead";
    rDoc.workerId = "lead";
    rDoc.orchestrationId = DEFAULT_ORCHESTRATION_ID;
    rDoc.requireVerified = false;
    const sDoc = await tx.doc(SwarmDoc);
    sDoc.leadModelOverride = null;
  }, BACKGROUND_CONTEXT);
  syncedMemoryVersion.set(lead.id, optmem.getVersion());

  // Sync existing named orchestrations on startup so all agents get shared OptMem + memory_note tools
  {
    const snap = await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
    for (const o of Object.values(snap?.orchestrations || {})) {
      if (!o?.convId) continue;
      const base = buildOrchestrationInstructions({
        id: o.id,
        name: o.name,
        preset: o.preset || "custom",
        cwd: o.cwd || workspaceDir,
        repoUrl: o.repoUrl || "",
        instructions: o.instructions || "",
      });
      const full = await composeInstructionsWithMemory(base);
      const chosenModel = roleModels.lead;
      await harness.commit(async (tx) => {
        await configure(tx, o.convId, {
          model: chosenModel,
          thinkingLevel: "max",
          tools: roleToolSet("orchestrator", o.preset || "custom"),
          instructions: full,
        });
        const doc = await tx.doc(SwarmDoc);
        if (doc.orchestrations?.[o.id]) doc.orchestrations[o.id].model = chosenModel;
      }, BACKGROUND_CONTEXT);
      syncedMemoryVersion.set(o.convId, optmem.getVersion());
    }
  }

  // Create/reuse dedicated `/btw` read-only Side-Chat conversation
  let btwConv = null;
  async function getBtwConversation() {
    if (btwConv) return btwConv;
    const snap = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) ?? { workers: {} };
    if (snap.workers?.["btw-sidechat"]?.convId) {
      btwConv = await harness.conversation(snap.workers["btw-sidechat"].convId, BACKGROUND_CONTEXT);
      if (btwConv) return btwConv;
    }
    btwConv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: roleModels.btw,
          thinkingLevel: "low",
          cwd: workspaceDir,
          maxTurns: 6,
          tools: roleToolSet("btw"),
          instructions: ROLE_INSTRUCTIONS.btw,
        },
      },
      BACKGROUND_CONTEXT,
    );
    await btwConv.commit(async (tx) => {
      const rDoc = await tx.doc(RoleMetaDoc, btwConv.id);
      rDoc.role = "btw";
      rDoc.workerId = "btw-sidechat";
      rDoc.requireVerified = false;
      const sDoc = await tx.doc(SwarmDoc);
      sDoc.workers["btw-sidechat"] = {
        workerId: "btw-sidechat",
        role: "btw",
        modelId: roleModels.btw.modelId,
        convId: btwConv.id,
        createdAt: Date.now(),
      };
    }, BACKGROUND_CONTEXT);
    return btwConv;
  }



  async function getStatusSnapshot() {
    const [swarm, inspection, usage, leadCtx, leadLive] = await Promise.all([
      harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT),
      harness.inspect(BACKGROUND_CONTEXT),
      harness.usage(BACKGROUND_CONTEXT),
      lead.context(BACKGROUND_CONTEXT).catch(() => null),
      harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT).catch(() => null),
    ]);
    let totalTokens = 0;
    let costUsd = 0;
    for (const u of Object.values(usage?.models || {})) {
      totalTokens += u.totalTokens ?? 0;
      costUsd += u.cost?.total ?? 0;
    }
    let contextTokens = 0;
    for (let i = (leadCtx?.entries?.length || 0) - 1; i >= 0; i--) {
      const m = leadCtx.entries[i]?.model?.[0];
      if (m?.role === "assistant") {
        const u = m.usage;
        const ctxTok = (u?.input || 0) + (u?.cacheRead || 0) + (u?.cacheWrite || 0) + (u?.output || 0);
        if (ctxTok > 0) {
          contextTokens = ctxTok;
          break;
        }
      }
    }
    const modelSpec = models.getModel(roleModels.lead.provider, roleModels.lead.modelId);
    const contextWindow = modelSpec?.contextWindow || 1_048_576;
    const workerModel = resolveWorkerModelChoice(models, swarm?.workerModelOverride?.provider, swarm?.workerModelOverride?.modelId) || roleModels.coder;
    void refreshModels().catch(() => {});
    return {
      swarm: swarm ?? { workers: {}, drafts: {}, alerts: [], cronJobs: {} },
      liveTasks: inspection.tasks.length,
      pendingSubmissions: inspection.submissions.length,
      lead: {
        provider: roleModels.lead.provider,
        model: roleModels.lead.modelId,
        thinking: "max",
        overridden: false,
        lastUsed: null,
        contextTokens,
        contextWindow,
        busy: Boolean(leadLive?.run),
      },
      worker: {
        provider: workerModel.provider,
        model: workerModel.modelId,
        overridden: Boolean(swarm?.workerModelOverride),
      },
      availableModels: modelCatalog.models,
      modelCatalog: { refreshedAt: modelCatalog.refreshedAt, errors: modelCatalog.errors },
      hooks: hookRegistry.list(),
      usage: { totalTokens, costUsd: +costUsd.toFixed(5), byModel: usage?.models ?? {} },
    };
  }

  async function listWorkersSnapshot() {
    const swarm = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) ?? { workers: {} };
    const out = [];
    for (const w of Object.values(swarm.workers || {})) {
      if (!w) continue;
      const convId = w.convId ?? w.conversationId;
      const live = convId ? await harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT) : null;
      const liveProgress = summarizeLiveProgress(live);
      out.push({ ...describeWorker(w, live), nextRunAt: nextRunAt(w), ...(liveProgress ? { live: liveProgress } : {}) });
    }
    return sortWorkers(out);
  }

  async function readLiveConversationSnapshot(convId) {
    if (!harnessRef) return null;
    const live = await harnessRef.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT).catch(() => null);
    return summarizeLiveProgress(live);
  }

  async function listOrchestrationsSnapshot({ includeArchived = false } = {}) {
    const snap = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) || {};
    const general = snap.orchestrations?.[DEFAULT_ORCHESTRATION_ID] || {};
    const all = [
      {
        id: DEFAULT_ORCHESTRATION_ID,
        name: "code-emin-de",
        convId: ROOT_CONVERSATION_ID,
        createdAt: 0,
        preset: "repo",
        group: "Repos",
        cwd: SELF_REPO_DIR,
        repoUrl: "https://github.com/eminogrande/code-emin-de",
        skillIds: normalizeSkillIds(general.skillIds || []),
        usedSkills: dedupeSlugs([...(general.skillIds || []), ...(general.usedSkills || [])]),
      },
      ...Object.values(snap.orchestrations || {}).filter(
        (o) => o?.id !== DEFAULT_ORCHESTRATION_ID && (includeArchived || !o?.archived),
      ),
    ];
    const out = [];
    for (const o of all) {
      const [live, git] = await Promise.all([
        harness.snapshot(LiveDoc, o.convId, BACKGROUND_CONTEXT),
        o.cwd ? readGitContext(o.cwd) : Promise.resolve(null),
      ]);
      const item = publicOrchestration(o, live, workspaceDir);
      if (git?.branch) item.branch = git.branch;
      if (git) item.dirty = git.dirty;
      out.push(item);
    }
    return out;
  }

  supervisor.start();

  return {
    harness,
    lead,
    bus,
    hooks: hookRegistry,
    supervisor,
    optmem,
    x402,
    workspaceDir,
    dataDir,

    /**
     * Submit user message:
     * - Deterministic zero-LLM slash commands (`/help`, `/status`, `/workers`, `/hooks`, `/credits`)
     *   execute in <50ms with 0 LLM calls even if every cloud & local provider is down!
     * - `/btw ...` routes immediately to isolated read-only Side-Chat without touching Lead!
     * - `steer: true` (`Ctrl+S` live feedback) injects mid-run into Lead or named `targetWorkerId`!
     * - Multi-task prompt gets tagged via System-1 Jev so Lead fans out parallel background workers without blocking!
     */
    async chat(text, { steer = false, targetWorkerId = "lead", wait = true, images = [], requestId } = {}) {
      const hasImages = Array.isArray(images) && images.length > 0;
      if (text == null || typeof text !== "string" || (!text.trim() && !hasImages)) {
        return {
          route: "invalid",
          conversationId: ROOT_CONVERSATION_ID,
          status: "rejected",
          text: "",
          error: "Empty or non-string message",
        };
      }
      if (requestId !== undefined && (typeof requestId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(requestId))) {
        return { route: "invalid", conversationId: ROOT_CONVERSATION_ID, status: "rejected", text: "", error: "Invalid requestId" };
      }
      const trimmed = text.trim();
      // Build one provider-ready payload for every model route (Lead, workers, and /btw).
      const modelContent = (promptText) => {
        const validatedImages = hasImages
          ? images.map((i) => {
              const { buf, mimeType } = decodeImage({ data: String(i?.data || ""), mimeType: String(i?.mimeType || "") });
              return { type: "image", data: buf.toString("base64"), mimeType };
            })
          : [];
        return validatedImages.length
          ? [...(promptText.trim() ? [{ type: "text", text: promptText }] : []), ...validatedImages]
          : promptText;
      };
      if (targetWorkerId === "lead" && !steer) {
        const cmdRes = await handleDeterministicCommand(trimmed, {
          getStatus: getStatusSnapshot,
          listWorkers: listWorkersSnapshot,
          listHooks: () => hookRegistry.list(),
          probeCredits,
          setWorkerModel: (p2, m2) => setWorkerModel(p2, m2),
          conversationId: ROOT_CONVERSATION_ID,
        });
        if (cmdRes) return cmdRes;
      }
      if (/^\/reinforce(?:\s|$)/i.test(trimmed) && targetWorkerId === "lead" && !steer) {
        const arg = trimmed.replace(/^\/reinforce\s*/i, "").trim().toLowerCase();
        const { runReinforceTournament, DEFAULT_CANDIDATES } = await import("./reinforce.mjs");
        const selected =
          arg === "quick"
            ? DEFAULT_CANDIDATES.slice(0, 2)
            : arg
              ? DEFAULT_CANDIDATES.filter((c) => c.id.includes(arg) || c.leadModel.includes(arg) || c.coderModel.includes(arg))
              : DEFAULT_CANDIDATES;
        const cands = selected.length ? selected : DEFAULT_CANDIDATES.slice(0, 2);
        const jobId = `reinforce-${Date.now().toString(36)}`;
        runReinforceTournament({
          repoDir: SELF_REPO_DIR,
          envFile: join(SELF_REPO_DIR, ".env"),
          optmemMirrorDir: memoryDir,
          candidates: cands,
        })
          .then((res) => {
            bus.send({
              from: "reinforce",
              to: "lead",
              topic: "REINFORCE_DONE",
              body: `[/reinforce ${jobId}] Winner: ${res.winner?.candidateId} (Judge ${res.winner?.judge?.meanScore}/100, Cost $${res.winner?.metrics?.costUsd}). Report written to docs/REINFORCE_BENCHMARK.md`,
            });
          })
          .catch((err) => {
            bus.send({
              from: "reinforce",
              to: "lead",
              topic: "REINFORCE_ERROR",
              body: `[/reinforce ${jobId}] Failed: ${err?.message || err}`,
            });
          });
        return {
          route: "reinforce",
          conversationId: ROOT_CONVERSATION_ID,
          status: "started",
          text: `Started isolated Docker \`/reinforce\` replay (\`${jobId}\`) across ${cands.length} open-weights candidate(s): ${cands.map((c) => `\`${c.id}\``).join(", ")}.\nJudges: \`claude-fable-5-2\` + \`gpt-6.2-astra\` (3 personas, blinded). Results will land in \`docs/REINFORCE_BENCHMARK.md\` and notify Lead via \`REINFORCE_DONE\`.`,
        };
      }
      const routeInfo = await classifyUserPrompt(text, triageOpts);
      if (routeInfo.route === "side_chat_readonly" && targetWorkerId === "lead" && !steer) {
        const side = await getBtwConversation();
        // Keep only this turn's image bytes in the replayed side-chat request.
        await pruneReplayedImages(side).catch(() => {});
        const sub = await side.submit(
          { type: "input", content: modelContent(`[LIVE SIDE-CHAT /btw]\n${routeInfo.cleanPrompt}`) },
          BACKGROUND_CONTEXT,
        );
        if (!wait) return { route: "btw", submissionId: sub.id, conversationId: side.id };
        const settled = await sub.wait(BACKGROUND_CONTEXT);
        const entry =
          settled.status === "done"
            ? await side.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT)
            : null;
        const errMsg = settled.status !== "done" ? settled.detail || settled.reason || settled.status : undefined;
        const thinking = extractAssistantThinking(entry);
        const toolCalls = extractAssistantToolCalls(entry);
        return {
          route: "btw",
          conversationId: side.id,
          status: settled.status,
          text: extractAssistantText(entry),
          ...(thinking ? { thinking } : {}),
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(errMsg ? { error: errMsg } : {}),
        };
      }

      let targetConv = lead;
      let targetOrch = null;
      const isOrchestrationTarget = targetWorkerId.startsWith("orchestration:");
      if (isOrchestrationTarget) {
        const id = targetWorkerId.slice("orchestration:".length);
        const snap = await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
        const orchestration = snap?.orchestrations?.[id];
        if (!orchestration) throw new Error(`Unknown orchestration: ${id}`);
        targetOrch = orchestration;
        targetConv = await harness.conversation(orchestration.convId, BACKGROUND_CONTEXT);
        await syncOrchestratorMemory(orchestration.convId, orchestration);
      } else if (targetWorkerId === "lead") {
        await syncOrchestratorMemory(lead.id, null);
      } else if (targetWorkerId !== "lead") {
        const snap = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) ?? { workers: {} };
        const w = snap.workers?.[targetWorkerId];
        if (!w) throw new Error(`Unknown targetWorkerId: ${targetWorkerId}`);
        targetConv = await harness.conversation(w.convId, BACKGROUND_CONTEXT);
      }

      const gitDir = targetOrch?.cwd || (targetWorkerId === "lead" ? SELF_REPO_DIR : "");
      const gitName = targetOrch?.name || "code-emin-de";
      const gitCtx = gitDir ? await readGitContext(gitDir) : null;
      const gitPrefix = gitCtx
        ? `[GIT_CONTEXT: repo=${gitName} | branch=${gitCtx.branch} | head=${gitCtx.head} | dirty=${gitCtx.dirty}]\n`
        : "";
      // Only an actually busy Lead gets transparent isolation. Explicit steering,
      // direct-worker/orchestration targets, commands and /btw retain their semantics.
      if (targetWorkerId === "lead" && !steer) {
        const leadLive = await harness.snapshot(LiveDoc, lead.id, BACKGROUND_CONTEXT);
        if (leadLive?.run) {
          const snap = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) || {};
          if (requestId && snap.parallelRequests?.[requestId]) {
            const prior = snap.parallelRequests[requestId];
            const w = snap.workers?.[prior.workerId];
            return { route: "parallel_inbox", status: w?.parallelStatus || "running", text: w?.parallelAnswer || "Started in parallel.", ...prior };
          }
          const workerId = `w-inbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          const workerModel = await resolveWorkerModel("coder");
          await pruneReplayedImages(targetConv).catch(() => {});
          let convId;
          await harness.commit(async (tx) => {
            // Admission of the original message is atomic with worker/task creation.
            await targetConv.submit(tx, {
              type: "write",
              requestId: requestId ? `parallel-inbox-${requestId}` : undefined,
              entry: { kind: "swarm.parallel_input", data: { role: "user", text } },
            });
            const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
            convId = c.id;
            await configure(tx, convId, {
              model: workerModel,
              thinkingLevel: ROLE_THINKING.coder || "low",
              cwd: workspaceDir,
              maxTurns: 40,
              tools: roleToolSet("coder"),
              instructions: ROLE_INSTRUCTIONS.coder,
            });
            const meta = await tx.doc(RoleMetaDoc, convId);
            Object.assign(meta, { role: "coder", workerId, orchestrationId: DEFAULT_ORCHESTRATION_ID, cwd: workspaceDir, requireVerified: false });
            const doc = await tx.doc(SwarmDoc);
            doc.parallelRequests ||= {};
            doc.workers[workerId] = {
              workerId, orchestrationId: DEFAULT_ORCHESTRATION_ID, name: workerId, role: "coder",
              modelId: workerModel.modelId, convId, requireVerified: false, goal: text, mode: "once",
              enabled: true, runCount: 0, createdAt: Date.now(), parallelInbox: true, parallelStatus: "running",
              parallelContent: modelContent(`[WORKER_ID=${workerId} | ROLE=coder | WORKSPACE=${workspaceDir}]\nIndependent request from the original Lead conversation. Do not edit shared files unless the request requires it; coordinate via AgentBus before touching files owned by another worker.\n\n${text}`),
              supervisor: { status: "supervising", autoResumes: 0, nextAt: 0 },
            };
            if (requestId) doc.parallelRequests[requestId] = { workerId, conversationId: lead.id, workerConversationId: convId };
            await tx.createTask(ParallelInboxTask, { workerId, requesterConvId: lead.id }, {
              ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true,
            });
          }, BACKGROUND_CONTEXT);
          // The delivery task performs initial submission too, closing the restart gap.
          harness.resume();
          return { route: "parallel_inbox", status: "running", text: "Started in parallel; the result will appear in this conversation.", conversationId: lead.id, workerId, workerConversationId: convId };
        }
      }

      // Re-derive pinned skills + tiny skill index only when submitting directly to an idle target.
      await refreshSkillContext(targetConv.id).catch(() => {});

      const promptText =
        gitPrefix +
        ((targetWorkerId === "lead" || isOrchestrationTarget) && routeInfo.route === "fanout_parallel"
          ? `[ROUTER_HINT: fanout_parallel — spawn separate parallel workers via spawn_worker for each concrete task and return immediately]\n${text}`
          : text);
      // Only this turn's images are sent as bytes; earlier ones are pruned to markers.
      await pruneReplayedImages(targetConv).catch(() => {});
      const sub = await targetConv.submit(
        {
          type: "input",
          // Real image content blocks: provider sees the actual bytes, not filenames.
          content: modelContent(promptText),
          ...(requestId ? { requestId } : {}),
          ...(steer ? { whenBusy: "steer" } : {}),
        },
        BACKGROUND_CONTEXT,
      );
      if (!wait) return { route: routeInfo.route, submissionId: sub.id, conversationId: targetConv.id };
      const settled = await sub.wait(BACKGROUND_CONTEXT);
      const entry =
        settled.status === "done"
          ? await targetConv.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT)
          : null;
      const errMsg = settled.status !== "done" ? settled.detail || settled.reason || settled.status : undefined;
      const thinking = extractAssistantThinking(entry);
      const toolCalls = extractAssistantToolCalls(entry);
      return {
        route: routeInfo.route,
        conversationId: targetConv.id,
        status: settled.status,
        text: extractAssistantText(entry),
        ...(thinking ? { thinking } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(errMsg ? { error: errMsg } : {}),
      };
    },

    async listSkills() {
      return skills.list();
    },

    async saveSkill(input) {
      const saved = await skills.save(input);
      skillsVersion += 1;
      return saved;
    },

    async deleteSkill(slug) {
      const out = await skills.remove(slug);
      skillsVersion += 1;
      // Prune the deleted slug from every orchestration and worker, then refresh affected conversations.
      const affected = [];
      await harness.commit(async (tx) => {
        const doc = await tx.doc(SwarmDoc);
        for (const rec of [...Object.values(doc.orchestrations || {}), ...Object.values(doc.workers || {})]) {
          if (!rec) continue;
          if (Array.isArray(rec.skillIds) && rec.skillIds.includes(out.slug)) {
            rec.skillIds = rec.skillIds.filter((id) => id !== out.slug);
            affected.push(rec.convId);
          }
        }
      }, BACKGROUND_CONTEXT);
      for (const convId of new Set(affected)) await refreshSkillContext(convId, { force: true }).catch(() => {});
      return out;
    },

    async getWalletStatus(opts) {
      return x402.getWalletStatus(opts);
    },

    async connectWallet(opts) {
      return x402.connectWallet(opts);
    },

    async listX402Tools() {
      return x402.list();
    },

    async saveX402Tool(input) {
      const saved = await x402.save(input);
      x402Version += 1;
      return saved;
    },

    async toggleX402Tool(slug, enabled) {
      const updated = await x402.setEnabled(slug, enabled);
      x402Version += 1;
      return updated;
    },

    async deleteX402Tool(slug) {
      const out = await x402.remove(slug);
      x402Version += 1;
      return out;
    },

    async setOrchestrationWorkerSkills(workerId, skillIds) {
      const snap = await harnessRef.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
      const worker = snap?.workers?.[workerId];
      if (!worker?.orchestrationId) throw new Error(`Unknown orchestration worker: ${workerId}`);
      const next = normalizeSkillIds(skillIds);
      await harness.commit(async (tx) => {
        const doc = await tx.doc(SwarmDoc);
        const w = doc.workers[workerId];
        if (!w) return;
        w.skillIds = next;
        recordUsedSkills(w, next);
      }, BACKGROUND_CONTEXT);
      await refreshSkillContext(worker.convId, { force: true });
      return { ok: true, workerId, skillIds: next };
    },

    createOrchestration: createNamedOrchestration,
    updateOrchestration: updateNamedOrchestration,
    listOrchestrations: listOrchestrationsSnapshot,
    createOrchestrationWorker: createPersistentWorker,

    async setOrchestrationWorkerEnabled(workerId, enabled) {
      const snap = await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
      if (!snap?.workers?.[workerId]?.orchestrationId) throw new Error(`Unknown orchestration worker: ${workerId}`);
      if (snap.workers[workerId].mode !== "recurring") throw new Error("Only recurring workers can be paused");
      await harness.commit(async (tx) => {
        const doc = await tx.doc(SwarmDoc);
        Object.assign(doc.workers[workerId], { enabled: Boolean(enabled), lastAction: enabled ? "resumed" : "paused" });
      }, BACKGROUND_CONTEXT);
      return { ok: true, workerId, enabled: Boolean(enabled) };
    },

    triggerOrchestrationWorker: triggerPersistentWorker,

    async scheduleForever({ jobId, kind, sourcePath = "", everyMs = 60_000 }) {
      let taskId;
      await harness.commit(async (tx) => {
        taskId = await tx.createTask(
          ForeverWatchTask,
          { jobId, kind, sourcePath, everyMs },
          { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true },
        );
        const sDoc = await tx.doc(SwarmDoc);
        sDoc.cronJobs[jobId] = { jobId, kind, sourcePath, everyMs, taskId, createdAt: Date.now() };
      }, BACKGROUND_CONTEXT);
      harness.resume();
      return { jobId, taskId };
    },

    status: getStatusSnapshot,

    async scheduleForever({ jobId, kind, sourcePath = "", everyMs = 60_000 }) {
      let taskId;
      await harness.commit(async (tx) => {
        taskId = await tx.createTask(
          ForeverWatchTask,
          { jobId, kind, sourcePath, everyMs },
          { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true },
        );
        const sDoc = await tx.doc(SwarmDoc);
        sDoc.cronJobs[jobId] = { jobId, kind, sourcePath, everyMs, taskId, createdAt: Date.now() };
      }, BACKGROUND_CONTEXT);
      harness.resume();
      return { jobId, taskId };
    },

    status: getStatusSnapshot,

    setWorkerModel,

    /** Read-only sidebar list: authoritative swarm registry + live run state, running first. */
    listWorkers: listWorkersSnapshot,

    listHooks() {
      return hookRegistry.list();
    },

    async waitForWorker(workerId, timeoutMs = 120_000) {
      const snap = (await harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT)) ?? { workers: {} };
      const w = snap.workers?.[workerId];
      if (!w) throw new Error(`Unknown worker: ${workerId}`);
      const conv = await harness.conversation(w.convId, BACKGROUND_CONTEXT);
      let timer;
      try {
        await Promise.race([
          conv.waitForIdle(BACKGROUND_CONTEXT),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error(`Timeout waiting for ${workerId}`)), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        const transcript = await readConversationTranscript(w.convId, 30).catch(() => []);
        const failed = [...transcript].reverse().find((e) => e.role === "assistant" && e.stopReason === "error" && e.errorMessage);
        if (failed) throw new Error(`${error.message}: ${failed.errorMessage}`, { cause: error });
        throw error;
      } finally {
        clearTimeout(timer);
      }
      const transcript = await readConversationTranscript(w.convId, 30);
      const failed = [...transcript].reverse().find((e) => e.role === "assistant" && e.stopReason === "error" && e.errorMessage);
      if (failed) throw new Error(`Worker ${workerId} failed: ${failed.errorMessage}`);
      return transcript;
    },

    readTranscript: readConversationTranscript,
    readLiveConversation: readLiveConversationSnapshot,

    async close() {
      supervisor.stop();
      try {
        await harness.close(BACKGROUND_CONTEXT);
      } finally {
        bus.close();
      }
    },
  };
}
