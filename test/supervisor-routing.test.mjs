// Hybrid notification model: project chats keep full detail, General gets one digest line,
// start/resume noise never enters any chat. Real daemon, faux models, no network.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { openSwarmDaemon, SwarmDoc } from "../src/daemon.mjs";
import { DIGEST_MAX, terminalDigest } from "../src/supervisor.mjs";
import { describeWorker } from "../src/worker-meta.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error("timed out");
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function runtime(root, respond) {
  const faux = fauxProvider({ provider: "faux-routing", models: [{ id: "faux-1" }] });
  faux.setResponses(Array.from({ length: 40 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  const ref = { provider: "faux-routing", modelId: "faux-1" };
  const roleModels = Object.fromEntries(
    ["lead", "planner", "coder", "coderFast", "reviewer", "reviewerDeep", "support", "social", "watcher", "btw"].map((k) => [k, ref]),
  );
  return { models, roleModels, faux, dataDir: join(root, "data"), workspaceDir: join(root, "workspace"), supervisor: { intervalMs: 100_000 } };
}

function promptOf(context) {
  const message = [...context.messages].reverse().find((m) => m.role === "user");
  if (typeof message?.content === "string") return message.content;
  return message?.content?.filter((b) => b.type === "text").map((b) => b.text).join("\n") || "";
}

/** Arm a worker record the supervisor will act on, without a real harness spawn. */
async function seedWorker(daemon, { workerId, orchestrationId, convId, goal, autoResumes = 0, done = false }) {
  await daemon.harness.commit(async (tx) => {
    const s = await tx.doc(SwarmDoc);
    s.workers[workerId] = {
      workerId,
      convId,
      orchestrationId,
      name: workerId,
      role: "coder",
      mode: "once",
      enabled: true,
      goal,
      createdAt: Date.now(),
      supervisor: { status: done ? "done" : "supervising", autoResumes, nextAt: 0, startedAnnounced: true, seenRun: true },
    };
  }, BACKGROUND_CONTEXT);
}

/** Append a plain transcript entry (no model run) to a conversation. */
async function seedEntry(daemon, convId, entry) {
  const conv = await daemon.harness.conversation(convId, BACKGROUND_CONTEXT);
  await conv.submit({ type: "write", entry }, BACKGROUND_CONTEXT);
}

/** Fake a live run / run failure on a conversation without starting a real task. */
async function seedLive(daemon, convId, live) {
  const conv = await daemon.harness.conversation(convId, BACKGROUND_CONTEXT);
  await conv.commit(async (tx) => {
    const doc = await tx.doc(LiveDoc, convId);
    Object.assign(doc, live);
  }, BACKGROUND_CONTEXT);
}

const userTexts = (entries) => entries.filter((e) => e.role === "user").map((e) => String(e.text || ""));
const digestEntries = async (daemon) => (await daemon.readTranscript(1, 200)).filter((e) => e.text?.includes("WORKER_DIGEST"));

test("terminal event: owner gets full detail, General gets one digest line, other project stays silent", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-"));
  const rt = runtime(root, () => fauxAssistantMessage("ok. Verified: PASS (true)"));
  const daemon = await openSwarmDaemon(rt);
  try {
    const a = await daemon.createOrchestration("alpha-project");
    const b = await daemon.createOrchestration("nuri-website");
    // one passing test line so the digest carries the count
    await seedEntry(daemon, b.conversationId, {
      kind: "message",
      model: [{ role: "assistant", content: [{ type: "text", text: "ok 168 - all suites passed" }] }],
    });
    daemon.harness.resume();
    await waitFor(async () => (await daemon.readTranscript(b.conversationId, 50)).some((e) => e.text?.includes("168")));

    await seedWorker(daemon, { workerId: "w-b", orchestrationId: b.id, convId: b.conversationId, goal: "GOAL-BRAVO rebuild the pricing page" });
    await seedWorker(daemon, { workerId: "w-a", orchestrationId: a.id, convId: a.conversationId, goal: "GOAL-ALPHA unrelated", done: true });
    await seedWorker(daemon, { workerId: "w-g", orchestrationId: "general", convId: 1, goal: "GOAL-GENERAL tidy scripts" });

    await daemon.supervisor.tick();
    await sleep(300); // submits are async; keep ticks manual (interval 100s)
    await waitFor(async () => (await digestEntries(daemon)).length > 0);

    const bUsers = userTexts(await daemon.readTranscript(b.conversationId, 200));
    const terminals = bUsers.filter((t) => t.includes("BUS WORKER_DONE"));
    assert.equal(terminals.length, 1, "owner conversation gets exactly one terminal notice");
    assert.match(terminals[0], /GOAL-BRAVO/, "owner keeps full detail incl. goal");
    assert.match(terminals[0], /tests: /, "owner keeps the transcript summary");

    const aUsers = userTexts(await daemon.readTranscript(a.conversationId, 200));
    assert.deepEqual(aUsers, [], "non-owner project conversation stays empty");

    const digests = await digestEntries(daemon);
    assert.equal(digests.length, 1, "exactly one General digest");
    const line = digests[0].text.split("\n").slice(1).join("\n");
    assert.match(line, /^✓ nuri-website: worker w-b finished \(168 tests\) — details in that session$/);
    assert.ok(line.length <= DIGEST_MAX);
    assert.ok(!line.includes("GOAL-BRAVO"), "digest never pastes the full goal");

    // The digest submit makes root briefly busy, so the General-owned worker's own notice is deferred a tick.
    // General-owned workers still get full detail and no digest about themselves.
    await waitFor(async () => !(await daemon.harness.snapshot(LiveDoc, 1, BACKGROUND_CONTEXT))?.run, 20_000);
    await daemon.supervisor.tick();
    await waitFor(async () => userTexts(await daemon.readTranscript(1, 200)).some((t) => t.includes("GOAL-GENERAL")));
    assert.equal((await digestEntries(daemon)).length, 1);

    // No start/resume noise anywhere, in chats or on the bus.
    const busTopics = daemon.bus.inbox("lead", {}).map((m) => m.topic);
    assert.ok(!busTopics.includes("SUPERVISOR_START"), "start never on the bus");
    assert.ok(!busTopics.includes("SUPERVISOR_RESUME"), "resume never on the bus");
    for (const conv of [1, a.conversationId, b.conversationId]) {
      const texts = userTexts(await daemon.readTranscript(conv, 200));
      assert.ok(!texts.some((t) => t.includes("SUPERVISOR_START") || t.includes("SUPERVISOR_RESUME")), `no noise in conv ${conv}`);
    }
    // Bus recipient is the owning orchestration, never "lead" for a project worker.
    const doneMsg = daemon.bus.inbox(b.id, {}).find((m) => m.topic === "WORKER_DONE");
    assert.ok(doneMsg, "terminal notice addressed to the owner orchestration");
    assert.equal(doneMsg.from, "supervisor");
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("failure digest is a one-liner and dedupes to a single terminal delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-fail-"));
  const rt = runtime(root, () => fauxAssistantMessage("ok. Verified: PASS (true)"));
  const daemon = await openSwarmDaemon(rt);
  try {
    const b = await daemon.createOrchestration("beta-project");
    await seedWorker(daemon, { workerId: "w-f", orchestrationId: b.id, convId: b.conversationId, goal: "GOAL-FAIL long brief" });
    // Non-retryable failure surfaces through LiveDoc on the owning conversation.
    await seedLive(daemon, b.conversationId, { runFailure: { reason: "model_error", detail: "401 invalid api key" } });

    await daemon.supervisor.tick();
    await daemon.supervisor.tick(); // second tick must not duplicate
    await sleep(300);

    const digests = await digestEntries(daemon);
    assert.equal(digests.length, 1, "one digest for one terminal event");
    assert.match(digests[0].text, /✗ beta-project: worker w-f failed \(401 invalid api key\) — details in that session/);
    assert.ok(digests[0].text.length <= DIGEST_MAX + 40);
    assert.equal(userTexts(await daemon.readTranscript(b.conversationId, 200)).filter((t) => t.includes("BUS SUPERVISOR_FAILED")).length, 1);
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("busy owner: notice waits for the owner run to end, then arrives exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-busy-owner-"));
  const gate = deferred();
  const rt = runtime(root, (context) => {
    const prompt = promptOf(context);
    if (prompt.includes("owner-block")) return gate.promise;
    return fauxAssistantMessage("ok. Verified: PASS (true)");
  });
  const daemon = await openSwarmDaemon(rt);
  try {
    const b = await daemon.createOrchestration("busy-project");
    await seedWorker(daemon, { workerId: "w-busy", orchestrationId: b.id, convId: b.conversationId, goal: "GOAL-BUSY" });
    await daemon.chat("owner-block", { wait: false, targetWorkerId: `orchestration:${b.id}` });
    const ownerLive = await waitFor(async () => {
      const l = await daemon.harness.snapshot(LiveDoc, b.conversationId, BACKGROUND_CONTEXT);
      return l?.run ? l : null;
    });
    assert.ok(ownerLive, "owner conversation is running");
    const beforeOwner = userTexts(await daemon.readTranscript(b.conversationId, 200)).length;

    await daemon.supervisor.tick();
    await sleep(200);
    assert.equal(userTexts(await daemon.readTranscript(b.conversationId, 200)).length, beforeOwner, "no submit while owner busy");
    assert.equal((await digestEntries(daemon)).length, 0, "no digest while owner busy");

    gate.resolve(fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limited" }));
    await waitFor(async () => !(await daemon.harness.snapshot(LiveDoc, b.conversationId, BACKGROUND_CONTEXT))?.run, 8000);

    await daemon.supervisor.tick();
    await sleep(300);
    await daemon.supervisor.tick();
    await sleep(200);
    const terminals = userTexts(await daemon.readTranscript(b.conversationId, 200)).filter((t) => t.includes("BUS SUPERVISOR_FAILED") || t.includes("BUS WORKER_DONE"));
    assert.equal(terminals.length, 1, "exactly one terminal notice once idle");
    assert.equal((await digestEntries(daemon)).length, 1, "exactly one digest once idle");
  } finally {
    gate.resolve(fauxAssistantMessage("done"));
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("busy root: digest is bus-only, owner still gets full detail", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-busy-root-"));
  const rt = runtime(root, () => fauxAssistantMessage("ok. Verified: PASS (true)"));
  const daemon = await openSwarmDaemon(rt);
  try {
    const b = await daemon.createOrchestration("root-busy-project");
    await seedWorker(daemon, { workerId: "w-rb", orchestrationId: b.id, convId: b.conversationId, goal: "GOAL-RB" });
    await seedLive(daemon, 1, { run: { turns: 1 } });
    const beforeRoot = userTexts(await daemon.readTranscript(1, 200)).length;

    await daemon.supervisor.tick();
    await sleep(300);
    assert.equal(userTexts(await daemon.readTranscript(b.conversationId, 200)).filter((t) => t.includes("BUS WORKER_DONE")).length, 1, "owner is idle: gets detail");
    assert.equal(userTexts(await daemon.readTranscript(1, 200)).length, beforeRoot, "busy root is never interrupted");
    const busDigest = daemon.bus.inbox("lead", {}).filter((m) => m.topic === "WORKER_DIGEST");
    assert.equal(busDigest.length, 1, "bus-only digest");
    await daemon.supervisor.tick();
    await sleep(200);
    assert.equal(daemon.bus.inbox("lead", {}).filter((m) => m.topic === "WORKER_DIGEST").length, 1, "no duplicate digest");
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("restart before delivery still routes to the same owner exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-restart-"));
  const rt = runtime(root, () => fauxAssistantMessage("ok. Verified: PASS (true)"));
  let daemon = await openSwarmDaemon(rt);
  let b;
  try {
    b = await daemon.createOrchestration("restart-project");
    await seedWorker(daemon, { workerId: "w-r", orchestrationId: b.id, convId: b.conversationId, goal: "GOAL-RESTART" });
    await daemon.close(); // nothing delivered yet

    daemon = await openSwarmDaemon(rt);
    await daemon.supervisor.tick();
    await sleep(300);
    await daemon.supervisor.tick();
    await sleep(200);

    assert.equal(userTexts(await daemon.readTranscript(b.conversationId, 200)).filter((t) => t.includes("BUS WORKER_DONE")).length, 1);
    assert.equal((await digestEntries(daemon)).length, 1);
    assert.deepEqual(userTexts(await daemon.readTranscript(1, 200)).filter((t) => t.includes("BUS WORKER_DONE")), [], "root gets no full notice for a project worker");
  } finally {
    await daemon?.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("unknown named owner fails closed: no root fallback, bus only under the owner id", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-unknown-"));
  const rt = runtime(root, () => fauxAssistantMessage("ok. Verified: PASS (true)"));
  const daemon = await openSwarmDaemon(rt);
  try {
    await seedWorker(daemon, { workerId: "w-x", orchestrationId: "ghost-orch", convId: 1, goal: "GOAL-GHOST" });
    await daemon.supervisor.tick();
    await sleep(300);
    assert.deepEqual(userTexts(await daemon.readTranscript(1, 200)), [], "no root fallback");
    assert.equal((await digestEntries(daemon)).length, 0, "no digest for a nameless owner");
    assert.equal((await daemon.status()).swarm.workers["w-x"].supervisor.status, "done", "durable patch still landed");
    assert.equal(describeWorker((await daemon.status()).swarm.workers["w-x"]).supervisorStatus, "done");
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("digest helper stays short, sanitized and bounded", () => {
  const long = "x".repeat(400);
  const d = terminalDigest({ workerId: "w-1", name: "nuri-website", kind: "failed", detail: long });
  assert.ok(d.length <= DIGEST_MAX);
  assert.match(d, /^✗ nuri-website: worker w-1 failed \(/);
  assert.equal(terminalDigest({ workerId: "w-1", name: "n", kind: "done", summary: { tests: ["171 passing"] } }), "✓ n: worker w-1 finished (171 tests) — details in that session");
  assert.equal(terminalDigest({ workerId: "w-1", name: "n", kind: "done" }), "✓ n: worker w-1 finished — details in that session");
  assert.match(terminalDigest({ workerId: "w-1", name: "n", kind: "exhausted", detail: "turn_limit" }), /exhausted \(turn_limit\)/);
});

test("ask_agent A->B and A->general stay unchanged (bus + target transcript)", async () => {
  const root = await mkdtemp(join(tmpdir(), "routing-ask-"));
  let turn = 0;
  const rt = runtime(root, () => {
    turn += 1;
    if (turn === 1) return fauxAssistantMessage(fauxToolCall("ask_agent", { target: "beta-agent", brief: "BRIEF-TO-B" }), { stopReason: "toolUse" });
    if (turn === 2) return fauxAssistantMessage(fauxToolCall("ask_agent", { target: "general", brief: "BRIEF-TO-GENERAL" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("delegated. Verified: PASS (true)");
  });
  const daemon = await openSwarmDaemon(rt);
  try {
    const a = await daemon.createOrchestration("alpha-agent");
    const b = await daemon.createOrchestration("beta-agent");
    await daemon.chat("delegate-now", { wait: true, targetWorkerId: `orchestration:${a.id}` });
    await waitFor(async () => userTexts(await daemon.readTranscript(b.conversationId, 100)).some((t) => t.includes("BRIEF-TO-B")));
    await waitFor(async () => userTexts(await daemon.readTranscript(1, 100)).some((t) => t.includes("BRIEF-TO-GENERAL")));
    assert.match(userTexts(await daemon.readTranscript(b.conversationId, 100)).find((t) => t.includes("BRIEF-TO-B")), new RegExp(`DELEGATED FROM ${a.id}`));
    assert.ok(daemon.bus.inbox(b.id, {}).some((m) => m.topic === "AGENT_DELEGATE" && m.body === "BRIEF-TO-B"));
    assert.ok(daemon.bus.inbox("general", {}).some((m) => m.topic === "AGENT_DELEGATE" && m.body === "BRIEF-TO-GENERAL"), "general target still uses its own id on the bus");
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});
