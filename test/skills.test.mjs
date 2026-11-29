import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { startUnixSocketServer, unixRpc } from "../src/cli.mjs";
import { openSwarmDaemon } from "../src/daemon.mjs";
import {
  createSkillStore,
  formatPinnedSkills,
  formatSkillIndex,
  normalizeSkillIds,
  SKILL_SLUG_RE,
  validateSkillInput,
} from "../src/skills.mjs";

const SKILL_MARKER = "PLAYBOOK-BODY-MARKER";

function fakeRuntime(root, responses = 30) {
  const faux = fauxProvider({ provider: "faux-skills", models: [{ id: "faux-1" }] });
  faux.appendResponses(Array.from({ length: responses }, (_, i) => fauxAssistantMessage(`run ${i + 1} done. Verified: PASS (fake)`)));
  const models = createModels();
  models.setProvider(faux.provider);
  const ref = { provider: "faux-skills", modelId: "faux-1" };
  const roleModels = Object.fromEntries(
    ["lead", "planner", "coder", "coderFast", "reviewer", "reviewerDeep", "support", "social", "watcher", "btw"].map((k) => [k, ref]),
  );
  return {
    models,
    roleModels,
    faux,
    dataDir: join(root, "data"),
    workspaceDir: join(root, "workspace"),
    triageOpts: { fallbackOnly: true },
  };
}

// The harness appends a system message per reconfigure; only the newest one is authoritative.
const extractSystem = (ctx) => {
  const sys = (ctx?.messages || []).filter((m) => m.role === "system").pop();
  return JSON.stringify(sys ?? {});
};

/** One faux turn that captures the system prompt actually sent to the model. */
function captureTurn(rt) {
  const seen = [];
  return {
    seen,
    step: (ctx) => {
      seen.push(extractSystem(ctx));
      return fauxAssistantMessage("captured");
    },
  };
}

test("skill store: slug/traversal validation and frontmatter round-trip", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-store-"));
  const skillsDir = join(root, "skills");
  const store = createSkillStore({ skillsDir });
  try {
    assert.equal(SKILL_SLUG_RE.test("git-flow"), true);
    assert.equal(SKILL_SLUG_RE.test("../etc"), false);
    assert.equal(SKILL_SLUG_RE.test("Upper"), false);
    assert.throws(() => validateSkillInput({ name: "Bad Slug", slug: "../escape", body: "b" }), /invalid slug/);
    assert.throws(() => validateSkillInput({ name: "x" }), /body is required/);
    assert.throws(() => validateSkillInput({ name: "x", body: "b", description: "d".repeat(181) }), /description/);
    assert.throws(() => validateSkillInput({ name: "x".repeat(81), body: "b" }), /name/);
    assert.deepEqual(validateSkillInput({ name: "Git Flow!", body: "b" }).slug, "git-flow");
    assert.deepEqual(normalizeSkillIds(["b", "a", "b", "../x", "A", 3]), ["b", "a"]);

    const saved = await store.save({ name: "Git Flow", description: "when landing a branch", body: `step one\n\n${SKILL_MARKER}` });
    assert.equal(saved.slug, "git-flow");
    assert.ok(saved.updatedAt);
    const files = (await readdir(skillsDir)).sort();
    assert.deepEqual(files, ["git-flow.md"], "atomic write leaves no temp file behind");
    const raw = await readFile(join(skillsDir, "git-flow.md"), "utf8");
    assert.match(raw, /^---\nname: "Git Flow"\ndescription: "when landing a branch"\nupdatedAt: "/);
    assert.equal((await store.get("git-flow")).body, `step one\n\n${SKILL_MARKER}`);
    assert.equal((await store.get("../etc")), null);
    assert.equal((await store.list()).length, 1);
    await store.save({ name: "Alpha", body: "b" });
    assert.deepEqual((await store.list()).map((s) => s.slug), ["alpha", "git-flow"], "list sorted by name");
    assert.deepEqual(await store.remove("alpha"), { ok: true, slug: "alpha" });
    await assert.rejects(() => store.remove("alpha"), /Unknown skill/);
    await assert.rejects(() => store.remove("../x"), /invalid slug/);
    assert.deepEqual(await createSkillStore({ skillsDir: join(root, "missing") }).list(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill formatting is zero-bloat: empty index is '', index is one line per skill, pinning injects only pinned", () => {
  assert.equal(formatSkillIndex([]), "");
  assert.equal(formatSkillIndex(null), "");
  const skills = [
    { slug: "git-flow", name: "Git Flow", description: "land a branch safely", body: `BODY-A ${SKILL_MARKER}` },
    { slug: "incident", name: "Incident", description: "page on call", body: "BODY-B" },
  ];
  const idx = formatSkillIndex(skills);
  assert.match(idx, /^\n\n--- AVAILABLE SKILLS/);
  assert.match(idx, /- git-flow: land a branch safely\n- incident: page on call$/);
  assert.ok(!idx.includes(SKILL_MARKER), "index never carries bodies");
  assert.ok(formatSkillIndex(skills, { maxSkills: 1 }).includes("git-flow"));
  assert.ok(!formatSkillIndex(skills, { maxSkills: 1 }).includes("incident"));

  const pinned = formatPinnedSkills(skills, ["git-flow"]);
  assert.match(pinned, /--- PINNED SKILLS ---\n### Git Flow \(git-flow\)\nBODY-A/);
  assert.ok(!pinned.includes("BODY-B"), "unpinned bodies are never injected");
  assert.equal(formatPinnedSkills(skills, []), "");
  assert.equal(formatPinnedSkills(skills, ["nope"]), "");
  assert.ok(formatPinnedSkills(skills, ["git-flow"], { maxChars: 60 }).endsWith("…"));
});

test("pinning skills on general, named orchestrations and workers survives restart and prunes on delete", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-pinning-"));
  const rt = fakeRuntime(root);
  let daemon = await openSwarmDaemon(rt);
  try {
    const skill = await daemon.saveSkill({ name: "Git Flow", description: "land a branch", body: SKILL_MARKER });
    assert.equal(skill.slug, "git-flow");
    assert.deepEqual((await daemon.listSkills()).map((s) => s.slug), ["git-flow"]);

    const general = await daemon.updateOrchestration("general", { skillIds: ["git-flow", "git-flow"] });
    assert.deepEqual(general.skillIds, ["git-flow"]);
    const generalListed = (await daemon.listOrchestrations()).find((o) => o.id === "general");
    assert.deepEqual(generalListed.skillIds, ["git-flow"]);
    assert.deepEqual(generalListed.usedSkills, ["git-flow"]);
    let cap = captureTurn(rt);
    rt.faux.setResponses([cap.step]);
    await daemon.chat("first turn", { wait: true });
    assert.ok(cap.seen[0].includes(SKILL_MARKER), "pinned body is in conv 1 instructions");

    const orch = await daemon.createOrchestration({ name: "Infra", skillIds: ["git-flow"] });
    assert.deepEqual(orch.skillIds, ["git-flow"]);
    rt.faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("worker init. Verified: PASS (fake)")));
    const worker = await daemon.createOrchestrationWorker(orch.id, {
      name: "Lander", role: "planner", goal: "land the branch", mode: "recurring", everyMs: 10_000, skillIds: ["git-flow"],
    });
    assert.deepEqual((await daemon.listWorkers()).find((w) => w.id === worker.id).skillIds, ["git-flow"]);
    await daemon.waitForWorker(worker.id);

    // Unpinning the worker reconfigures its conversation and drops the pinned body.
    await daemon.setOrchestrationWorkerSkills(worker.id, []);
    let listedWorker = (await daemon.listWorkers()).find((w) => w.id === worker.id);
    assert.deepEqual(listedWorker.skillIds, []);
    assert.deepEqual(listedWorker.usedSkills, ["git-flow"], "history of used skills is kept");
    cap = captureTurn(rt);
    rt.faux.setResponses([cap.step]);
    await daemon.chat("unpinned turn", { targetWorkerId: worker.id, wait: true });
    await daemon.waitForWorker(worker.id);
    assert.ok(!cap.seen[0].includes(SKILL_MARKER), "unpinned body is gone");

    await daemon.setOrchestrationWorkerSkills(worker.id, ["git-flow"]);
    listedWorker = (await daemon.listWorkers()).find((w) => w.id === worker.id);
    assert.deepEqual(listedWorker.skillIds, ["git-flow"]);
    cap = captureTurn(rt);
    rt.faux.setResponses([cap.step]);
    await daemon.chat("repinned turn", { targetWorkerId: worker.id, wait: true });
    await daemon.waitForWorker(worker.id);
    assert.ok(cap.seen[0].includes(SKILL_MARKER), "repinned body is injected again");

    await daemon.close();
    daemon = await openSwarmDaemon(rt);
    const restarted = (await daemon.listWorkers()).find((w) => w.id === worker.id);
    assert.deepEqual(restarted.skillIds, ["git-flow"]);
    assert.deepEqual((await daemon.listOrchestrations()).find((o) => o.id === "general").skillIds, ["git-flow"]);
    assert.deepEqual((await daemon.listOrchestrations()).find((o) => o.id === orch.id).skillIds, ["git-flow"]);

    // `general` stays a single entry and is still the synthesized root row
    assert.equal((await daemon.listOrchestrations()).filter((o) => o.id === "general").length, 1);
    assert.equal((await daemon.listOrchestrations())[0].id, "general");

    await daemon.deleteSkill("git-flow");
    assert.deepEqual(await daemon.listSkills(), []);
    assert.deepEqual((await daemon.listOrchestrations()).find((o) => o.id === "general").skillIds, []);
    assert.deepEqual((await daemon.listOrchestrations()).find((o) => o.id === orch.id).skillIds, []);
    assert.deepEqual((await daemon.listWorkers()).find((w) => w.id === worker.id).skillIds, []);
    assert.deepEqual((await daemon.listWorkers()).find((w) => w.id === worker.id).usedSkills, ["git-flow"]);
    const pruned = captureTurn(rt);
    rt.faux.setResponses([pruned.step]);
    await daemon.chat("pruned turn", { wait: true });
    assert.ok(!pruned.seen[0].includes(SKILL_MARKER), "prune refreshed conv 1 instructions");
    await assert.rejects(() => daemon.deleteSkill("git-flow"), /Unknown skill/);
    await assert.rejects(() => daemon.setOrchestrationWorkerSkills("nope", []), /Unknown orchestration worker/);
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("on-demand load_skill records usedSkills without injecting unpinned bodies", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-ondemand-"));
  const rt = fakeRuntime(root);
  const daemon = await openSwarmDaemon(rt);
  try {
    await daemon.saveSkill({ name: "Incident Playbook", description: "page during outages", body: SKILL_MARKER });
    rt.faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("worker init. Verified: PASS (fake)")));
    const worker = await daemon.createOrchestrationWorker("general", { name: "Ops", role: "watcher", goal: "watch", mode: "once" });
    await daemon.waitForWorker(worker.id); // let the initial one-shot run settle before scripting tool calls

    // First turn: model calls load_skill, second turn: final answer.
    rt.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("load_skill", { slug: "incident-playbook" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("loaded. Verified: PASS (fake)"),
    ]);
    await daemon.chat("check the incident", { targetWorkerId: worker.id, wait: true });
    await daemon.waitForWorker(worker.id);

    const listed = (await daemon.listWorkers()).find((w) => w.id === worker.id);
    const { SwarmDoc: SD } = await import("../src/daemon.mjs");
    console.error("DBG", worker.conversationId, JSON.stringify((await daemon.harness.snapshot(SD)).workers[worker.id]));
    assert.deepEqual(listed.skillIds, [], "nothing is auto-pinned");
    assert.deepEqual(listed.usedSkills, ["incident-playbook"]);
    const transcript = await daemon.readTranscript(worker.conversationId, 20);
    assert.ok(JSON.stringify(transcript).includes(SKILL_MARKER), "tool result carried the body");
    const cap = captureTurn(rt);
    rt.faux.setResponses([cap.step]);
    await daemon.chat("index turn", { targetWorkerId: worker.id, wait: true });
    await daemon.waitForWorker(worker.id);
    assert.ok(cap.seen[0].includes("load_skill(slug)"), "index pointer is present");
    assert.ok(cap.seen[0].includes("incident-playbook: page during outages"));
    assert.ok(!cap.seen[0].includes(SKILL_MARKER), "index carries no body");

    // Same recording works for the general session (matched by convId) via listOrchestrations().
    rt.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("load_skill", { slug: "incident-playbook" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await daemon.chat("general check", { wait: true });
    const general = (await daemon.listOrchestrations()).find((o) => o.id === "general");
    assert.deepEqual(general.usedSkills, ["incident-playbook"]);

    // Unknown slug is a tool error, not a crash.
    rt.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("load_skill", { slug: "nope" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await daemon.chat("unknown skill", { wait: true });
    assert.ok(JSON.stringify(await daemon.readTranscript(1, 20)).includes("Unknown skill: nope"));
  } finally {
    await daemon.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});

test("unix socket skill routes and worker/orchestration skillIds plumbing", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-sock-"));
  const rt = fakeRuntime(root);
  const sockPath = join(root, "swarm.sock");
  const { daemon, server } = await startUnixSocketServer({
    sockPath,
    dataDir: rt.dataDir,
    workspaceDir: rt.workspaceDir,
  });
  try {
    const created = await unixRpc(sockPath, "POST", "/skills", { name: "Deploy", description: "ship it", body: SKILL_MARKER });
    assert.equal(created.skill.slug, "deploy");
    assert.deepEqual((await unixRpc(sockPath, "GET", "/skills")).skills.map((s) => s.slug), ["deploy"]);
    assert.ok((await unixRpc(sockPath, "POST", "/skills", { name: "Broken" })).error);

    const updated = await unixRpc(sockPath, "POST", "/orchestration-update", { id: "general", skillIds: ["deploy"] });
    assert.deepEqual(updated.skillIds, ["deploy"]);
    const orch = await unixRpc(sockPath, "POST", "/orchestrations", { name: "Repo", skillIds: ["deploy"] });
    assert.deepEqual(orch.skillIds, ["deploy"]);
    const worker = await unixRpc(sockPath, "POST", "/orchestration-workers", {
      orchestrationId: "general", name: "W", role: "coder", goal: "g", mode: "once",
    });
    const toggled = await unixRpc(sockPath, "POST", "/orchestration-worker", { action: "skills", workerId: worker.id, skillIds: ["deploy"] });
    assert.deepEqual(toggled.skillIds, ["deploy"]);
    assert.deepEqual((await unixRpc(sockPath, "POST", "/orchestration-worker", { action: "skills", workerId: worker.id, skillIds: [] })).skillIds, []);

    assert.equal((await unixRpc(sockPath, "POST", "/skill-delete", { slug: "deploy" })).ok, true);
    assert.ok((await unixRpc(sockPath, "POST", "/skill-delete", { slug: "missing" })).error);
    assert.deepEqual((await unixRpc(sockPath, "GET", "/skills")).skills, []);
  } finally {
    await daemon.close();
    server.close();
    rt.faux.unregister?.();
    await rm(root, { recursive: true, force: true });
  }
});
