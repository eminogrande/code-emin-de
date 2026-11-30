import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openSwarmDaemon, SwarmDoc } from "../src/daemon.mjs";
import { createBuiltinGuardHooks, HookRegistry } from "../src/hooks.mjs";
import { classifyUserPrompt } from "../src/triage.mjs";
import {
  AGENT_PRESETS,
  MIN_WORKER_INTERVAL_MS,
  nextRunAt,
  publicOrchestration,
  resolveSafeAgentCwd,
  validateOrchestrationInput,
  validateOrchestrationName,
  validateWorkerInput,
} from "../src/orchestrations.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}

function fakeRuntime(root) {
  const faux = fauxProvider({ provider: "faux-orchestration", models: [{ id: "faux-1" }] });
  faux.appendResponses(Array.from({ length: 20 }, (_, i) => fauxAssistantMessage(`run ${i + 1} done. Verified: PASS (fake)`)));
  const models = createModels();
  models.setProvider(faux.provider);
  const ref = { provider: "faux-orchestration", modelId: "faux-1" };
  const roleModels = Object.fromEntries(["lead", "planner", "coder", "coderFast", "reviewer", "reviewerDeep", "support", "social", "watcher", "btw"].map((k) => [k, ref]));
  return { models, roleModels, faux, dataDir: join(root, "data"), workspaceDir: join(root, "workspace") };
}

test("validation bounds orchestration names, goals, roles and schedules", () => {
  assert.equal(validateOrchestrationName("  Research  "), "Research");
  assert.throws(() => validateOrchestrationName(" "), /required/);
  assert.throws(() => validateOrchestrationName("x".repeat(61)), /60/);
  assert.deepEqual(validateWorkerInput({ name: "Build", goal: "Ship it", role: "coder", mode: "once" }), {
    name: "Build", role: "coder", goal: "Ship it", mode: "once", everyMs: null, skillIds: [],
  });
  assert.deepEqual(validateWorkerInput({ name: "B", goal: "g", skillIds: ["a", "a", "../x", "b"] }).skillIds, ["a", "b"]);
  assert.deepEqual(validateOrchestrationInput({ name: "O", skillIds: ["a", "a"] }).skillIds, ["a"]);
  assert.equal(publicOrchestration({ id: "a", name: "A", convId: 2, skillIds: ["s"], usedSkills: ["s", "t"] }, null).usedSkills.length, 2);
  const recurring = validateWorkerInput({ name: "Watch", goal: "Check", role: "watcher", mode: "recurring", everyMs: 10000 });
  assert.equal(recurring.everyMs, MIN_WORKER_INTERVAL_MS);
  assert.throws(() => validateWorkerInput({ name: "x", goal: "x", mode: "recurring", everyMs: 9999 }), /everyMs/);
  assert.throws(() => validateWorkerInput({ name: "x", goal: "x", role: "root" }), /role/);
  assert.throws(() => validateWorkerInput({ name: "x", goal: "x", mode: "sometimes" }), /mode/);
  assert.equal(publicOrchestration({ id: "a", name: "A", convId: 2 }, { run: {} }).state, "running");
  assert.equal(nextRunAt({ mode: "recurring", enabled: true, everyMs: 10000, lastRunAt: 100 }, 200), 10100);
  assert.equal(nextRunAt({ mode: "recurring", enabled: false, everyMs: 10000 }, 200), null);
});

test("repo grouping derives from durable cwd/repo binding, not display names", () => {
  const workspaceDir = "/opt/pi-durable-swarm/workspace";
  const bound = publicOrchestration({
    id: "frontend", name: "Emin Code Frontend", preset: "custom", group: "Agents",
    cwd: "/opt/pi-durable-swarm",
  }, null, workspaceDir);
  assert.equal(bound.group, "Repos");
  assert.equal(bound.preset, "repo");
  assert.equal(bound.cwd, "/opt/pi-durable-swarm");

  const repoLess = publicOrchestration({
    id: "helper", name: "nuri-website", preset: "custom", group: "Agents", cwd: workspaceDir,
  }, null, workspaceDir);
  assert.equal(repoLess.group, "Agents");
  assert.equal(repoLess.preset, "custom");
});

test("binding an existing orchestration preserves id and conversation history", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestrations-rebind-"));
  const rt = fakeRuntime(root);
  const daemon = await openSwarmDaemon(rt);
  try {
    const original = await daemon.createOrchestration({ name: "Emin Code Frontend" });
    const marker = "preserve-this-existing-history-7482";
    await daemon.chat(marker, { targetWorkerId: `orchestration:${original.id}` });
    assert.ok((await daemon.readTranscript(original.conversationId, 20)).some((e) => e.text?.includes(marker)));

    const bound = await daemon.updateOrchestration(original.id, {
      preset: "repo", cwd: "/opt/pi-durable-swarm",
    });
    assert.equal(bound.id, original.id);
    assert.equal(bound.conversationId, original.conversationId);
    assert.equal((await daemon.listOrchestrations()).filter((o) => o.name === original.name).length, 1);
    const listed = (await daemon.listOrchestrations()).find((o) => o.id === original.id);
    assert.equal(listed.group, "Repos");
    assert.equal(listed.cwd, "/opt/pi-durable-swarm");
    assert.ok((await daemon.readTranscript(original.conversationId, 20)).some((e) => e.text?.includes(marker)));
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("named Lead + one-shot/recurring workers persist across real daemon restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestrations-restart-"));
  const rt = fakeRuntime(root);
  let daemon = await openSwarmDaemon(rt);
  try {
    assert.deepEqual((await daemon.listOrchestrations()).map((o) => o.id), ["general"]);
    const orch = await daemon.createOrchestration("Infrastructure");
    assert.ok(orch.conversationId > 1);
    // Historical workers are archival records, never a creation quota.
    await daemon.harness.commit(async (tx) => {
      const doc = await tx.doc(SwarmDoc);
      for (let i = 0; i < 35; i++) {
        const workerId = `archived-${i}`;
        doc.workers[workerId] = { workerId, orchestrationId: orch.id, name: workerId, role: "coder", mode: "once", enabled: false, createdAt: i };
      }
      for (let i = 0; i < 2; i++) {
        const workerId = `active-${i}`;
        doc.workers[workerId] = { workerId, orchestrationId: orch.id, name: workerId, role: "coder", mode: "once", enabled: true, createdAt: 100 + i };
      }
    }, BACKGROUND_CONTEXT);
    assert.ok((await daemon.listWorkers()).length > 25, "history alone already exceeds the old 25 cap");
    // Real admission errors must still surface instead of being swallowed by history.
    await assert.rejects(() => daemon.createOrchestrationWorker("missing", { name: "x", goal: "x" }), /Unknown orchestration/);
    const once = await daemon.createOrchestrationWorker(orch.id, {
      name: "Release", role: "coder", goal: "Prepare release", mode: "once",
    });
    const recurring = await daemon.createOrchestrationWorker(orch.id, {
      name: "Health", role: "watcher", goal: "Check health", mode: "recurring", everyMs: 10000,
    });
    assert.ok(recurring.taskId, "recurring worker owns a durable task");
    await daemon.setOrchestrationWorkerEnabled(recurring.id, false);
    await assert.rejects(() => daemon.triggerOrchestrationWorker(recurring.id), /paused/);
    const beforeRestartRunCount = (await daemon.listWorkers()).find((w) => w.id === recurring.id).runCount;
    await daemon.close();

    daemon = await openSwarmDaemon(rt);
    const sessions = await daemon.listOrchestrations();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].name, "Infrastructure");
    assert.equal(sessions[1].conversationId, orch.conversationId);
    const workers = (await daemon.listWorkers()).filter((w) => w.orchestrationId === orch.id);
    assert.equal(workers.length, 39, "35 archived + 2 active records plus both new workers survive restart");
    assert.equal(workers.filter((w) => w.id.startsWith("archived-")).length, 35);
    assert.equal(workers.filter((w) => w.id.startsWith("active-")).length, 2);
    assert.equal(workers.find((w) => w.id === once.id).mode, "once");
    const persisted = workers.find((w) => w.id === recurring.id);
    assert.equal(persisted.mode, "recurring");
    assert.equal(persisted.enabled, false);
    assert.equal(persisted.everyMs, 10000);
    assert.equal(persisted.nextRunAt, null);
    assert.ok(persisted.runCount >= beforeRestartRunCount, "durable run counter survives restart without resetting");
    assert.ok(!JSON.stringify(persisted).includes("Check health"), "public list does not expose private goals");
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("general orchestration keeps admitting workers past the old 25 cap and still dispatches", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestrations-general-"));
  const rt = fakeRuntime(root);
  const daemon = await openSwarmDaemon(rt);
  try {
    await daemon.harness.commit(async (tx) => {
      const doc = await tx.doc(SwarmDoc);
      for (let i = 0; i < 30; i++) {
        const workerId = `hist-${i}`;
        doc.workers[workerId] = { workerId, orchestrationId: "general", name: workerId, role: "coder", mode: "once", enabled: false, createdAt: i };
      }
      for (let i = 0; i < 2; i++) {
        const workerId = `busy-${i}`;
        doc.workers[workerId] = { workerId, orchestrationId: "general", name: workerId, role: "coder", mode: "once", enabled: true, createdAt: 100 + i };
      }
    }, BACKGROUND_CONTEXT);
    const worker = await daemon.createOrchestrationWorker("general", {
      name: "General fix", role: "coder", goal: "GENERAL-GOAL", mode: "once",
    });
    assert.ok(worker.id);
    assert.ok(await waitFor(async () => (await daemon.readTranscript(worker.conversationId, 10)).some((e) => e.role === "user" && e.text.includes("GENERAL-GOAL"))), "one-shot goal reaches the worker turn");
    assert.equal((await daemon.listWorkers()).filter((w) => w.orchestrationId === "general").length, 33);
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("durable scheduler executes recurring work and pause prevents submissions", async () => {  const root = await mkdtemp(join(tmpdir(), "orchestrations-schedule-"));
  const rt = fakeRuntime(root);
  const daemon = await openSwarmDaemon(rt);
  try {
    const orch = await daemon.createOrchestration("Monitor");
    const worker = await daemon.createOrchestrationWorker(orch.id, {
      name: "Pulse", role: "watcher", goal: "Report one pulse", mode: "recurring", everyMs: 10000,
    });
    daemon.harness.resume();
    assert.ok(await waitFor(async () => (await daemon.listWorkers()).find((w) => w.id === worker.id)?.runCount === 1), "initial durable tick runs");
    await daemon.setOrchestrationWorkerEnabled(worker.id, false);
    const before = (await daemon.listWorkers()).find((w) => w.id === worker.id).runCount;
    await sleep(150);
    assert.equal((await daemon.listWorkers()).find((w) => w.id === worker.id).runCount, before);
    assert.equal((await daemon.readTranscript(worker.conversationId, 10)).filter((e) => e.role === "user").length, 1);
    await assert.rejects(() => daemon.createOrchestrationWorker("missing", { name: "x", goal: "x" }), /Unknown orchestration/);
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("typed agent-orchestrators: presets, safe cwd, update persistence, and preset guard hooks", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestrations-presets-"));
  const ws = join(root, "workspace");
  assert.ok(AGENT_PRESETS.repo && AGENT_PRESETS.marketing && AGENT_PRESETS.security);
  assert.equal(resolveSafeAgentCwd("nuri-website", ws), join(ws, "nuri-website"));
  assert.throws(() => resolveSafeAgentCwd("../../etc", ws), /inside/);
  assert.throws(() => validateOrchestrationInput({ name: "Bad", preset: "nope" }, ws), /Unknown preset/);
  assert.throws(() => validateOrchestrationInput({ name: "Bad", repoUrl: "javascript:alert(1)" }, ws), /repoUrl/);

  // Preset guard hooks: security=readonly, marketing=draft-only, repo=git push ok (never force / never swarm-ctl)
  const reg = new HookRegistry(createBuiltinGuardHooks());
  assert.ok((await reg.runBeforeTool({ name: "edit", arguments: {} }, { meta: { role: "orchestrator", preset: "security" } }))?.block);
  assert.ok((await reg.runBeforeTool({ name: "bash", arguments: { command: "curl https://api.linkedin.com/v2/ugcPosts" } }, { meta: { role: "orchestrator", preset: "marketing" } }))?.block);
  assert.ok((await reg.runBeforeTool({ name: "bash", arguments: { command: "curl https://open.tiktokapis.com/v2/post/publish" } }, { meta: { role: "orchestrator", preset: "marketing" } }))?.block);
  assert.equal(await reg.runBeforeTool({ name: "bash", arguments: { command: "git push origin preview" } }, { meta: { role: "orchestrator", preset: "repo" } }), undefined);
  assert.ok((await reg.runBeforeTool({ name: "bash", arguments: { command: "git push --force origin main" } }, { meta: { role: "orchestrator", preset: "repo" } }))?.block);
  assert.ok((await reg.runBeforeTool({ name: "bash", arguments: { command: "sudo /usr/local/bin/swarm-ctl apply" } }, { meta: { role: "orchestrator", preset: "repo" } }))?.block);
  assert.ok((await reg.runBeforeTool({ name: "bash", arguments: { command: "git push origin main" } }, { meta: { role: "coder" } }))?.block);

  const rt = fakeRuntime(root);
  let daemon = await openSwarmDaemon(rt);
  try {
    const repo = await daemon.createOrchestration({
      name: "nuri-website",
      preset: "repo",
      cwd: "nuri-website",
      repoUrl: "https://github.com/nuri-com/nuri-website",
      instructions: "Push preview for staging GH Actions.",
    });
    assert.equal(repo.preset, "repo");
    assert.equal(repo.group, "Repos");
    assert.equal(repo.cwd, join(ws, "nuri-website"));

    const mkt = await daemon.createOrchestration({ name: "linkedin-marketer", preset: "marketing" });
    assert.equal(mkt.group, "Marketing");

    await daemon.updateOrchestration(mkt.id, { group: "Growth", instructions: "Weekly LinkedIn drafts only." });
    await daemon.close();

    daemon = await openSwarmDaemon(rt);
    const list = await daemon.listOrchestrations();
    const persistedRepo = list.find((o) => o.id === repo.id);
    const persistedMkt = list.find((o) => o.id === mkt.id);
    assert.equal(persistedRepo.cwd, join(ws, "nuri-website"));
    assert.equal(persistedRepo.repoUrl, "https://github.com/nuri-com/nuri-website");
    assert.equal(persistedMkt.group, "Growth");
    assert.equal(persistedMkt.instructions, "Weekly LinkedIn drafts only.");
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("shared OptMem serializes concurrent writes and auto-injects into General and named agents", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestrations-optmem-"));
  const seenPrompts = [];
  const faux = fauxProvider({ provider: "faux-optmem", models: [{ id: "faux-1" }] });
  const extractSys = (ctx) =>
    String(ctx?.systemPrompt || ctx?.messages?.find((m) => m.role === "system")?.sections?.instructions || "");
  faux.appendResponses([
    (ctx) => {
      seenPrompts.push(extractSys(ctx));
      return fauxAssistantMessage("ack-1");
    },
    (ctx) => {
      seenPrompts.push(extractSys(ctx));
      return fauxAssistantMessage("ack-2");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const ref = { provider: "faux-optmem", modelId: "faux-1" };
  const roleModels = Object.fromEntries(["lead", "planner", "coder", "coderFast", "reviewer", "reviewerDeep", "support", "social", "watcher", "btw"].map((k) => [k, ref]));
  const daemon = await openSwarmDaemon({
    models,
    roleModels,
    dataDir: join(root, "data"),
    workspaceDir: join(root, "workspace"),
    triageOpts: { fallbackOnly: true },
  });
  try {
    const repo = await daemon.createOrchestration({ name: "nuri-website", preset: "repo", cwd: "nuri-website" });
    // Concurrent writes must serialize cleanly without lock races
    const writes = await Promise.all([
      daemon.optmem.note("[nuri-website] preview branch auto-deploys staging"),
      daemon.optmem.note("[router] 1M context active across frontier models"),
      daemon.optmem.note("[security] never commit secrets to git"),
    ]);
    assert.equal(writes.length, 3);
    assert.ok(daemon.optmem.getVersion() >= 4);

    // Next turn on General AND on named repo agent automatically receives shared OptMem wake in systemPrompt
    await daemon.chat("check status", { targetWorkerId: "lead", wait: true });
    await daemon.chat("check repo", { targetWorkerId: `orchestration:${repo.id}`, wait: true });
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[0], /SHARED MEMORY \(OptMem, cross-agent\)/);
    assert.match(seenPrompts[0], /preview branch auto-deploys staging/);
    assert.match(seenPrompts[1], /1M context active across frontier models/);

    // Archiving hides repoless/old orchestrations from active list without losing history
    await daemon.updateOrchestration(repo.id, { archived: true });
    assert.equal((await daemon.listOrchestrations()).some((o) => o.id === repo.id), false);
    assert.equal((await daemon.listOrchestrations({ includeArchived: true })).some((o) => o.id === repo.id), true);

    // Triage does not fan out on multi-question brainstorming; still fans out on concrete multi-tasks
    const qRoute = await classifyUserPrompt("- Should we use preview branch?\n- How does deploy work?", { apiKey: "" });
    assert.equal(qRoute.route, "single_agent");
    const tRoute = await classifyUserPrompt("1. Build slug.mjs\n2. Fix clamp.mjs", { apiKey: "" });
    assert.equal(tRoute.route, "fanout_parallel");
  } finally {
    await daemon.close();
    faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});
