import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startUnixSocketServer, unixRpc } from "../src/cli.mjs";
import { openSwarmDaemon } from "../src/daemon.mjs";
import {
  createOpenModels,
  LEAD_MODEL_CHOICES,
  ORCHESTRATOR_MODEL,
  resolveLeadModelChoice,
  resolveOrchestratorModel,
  resolveWorkerModelChoice,
  ROLE_MODELS,
  ROLE_THINKING,
} from "../src/models.mjs";
import { startWebServer } from "../src/web.mjs";

test("1. orchestrator is fixed to Router Kimi K3.1 Pro, max reasoning, and 1M context", () => {
  assert.deepEqual(ORCHESTRATOR_MODEL, { provider: "paymentrequired", modelId: "k3.1-pro" });
  assert.deepEqual(resolveOrchestratorModel("allmodels", "anything"), ORCHESTRATOR_MODEL);
  assert.deepEqual(LEAD_MODEL_CHOICES, [ORCHESTRATOR_MODEL]);
  for (const role of ["lead", "planner", "reviewer", "reviewerDeep"]) assert.deepEqual(ROLE_MODELS[role], ORCHESTRATOR_MODEL, role);
  assert.equal(ROLE_THINKING.lead, "max");
  assert.equal(ROLE_THINKING.orchestrator, "max");
  assert.equal(ROLE_THINKING.reviewer, "max");
  const models = createOpenModels({ enableFailover: false });
  assert.equal(models.getModel("paymentrequired", "k3.1-pro").contextWindow, 1048576);
  assert.equal(models.getModel("paymentrequired", "k3.1-pro").baseUrl, "https://router.paymentrequired.com/v1");
  assert.deepEqual(resolveLeadModelChoice("paymentrequired", "k3.1-pro"), ORCHESTRATOR_MODEL);
  assert.equal(resolveLeadModelChoice("llmgateway", "kimi-k3.1-pro"), null);
  assert.equal(resolveLeadModelChoice("allmodels", "moonshotai/kimi-k3.1-pro-abliterated"), null);
  assert.deepEqual(resolveWorkerModelChoice(models, "paymentrequired", "deepseek-v4.1-flash-abliterated"), {
    provider: "paymentrequired",
    modelId: "deepseek-v4.1-flash-abliterated",
  });
  assert.equal(resolveWorkerModelChoice(models, "llmgateway", "kimi-k3.1-pro"), null);
  assert.equal(resolveWorkerModelChoice(models, "allmodels", "moonshotai/kimi-k3.1-pro-abliterated"), null);
  assert.equal(resolveWorkerModelChoice(models, "paymentrequired", "not-in-catalog"), null);
});

test("2. worker dropdown choice validates, persists, and never changes the orchestrator", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-model-"));
  try {
    const dataDir = join(root, "data");
    const daemon = await openSwarmDaemon({ dataDir, workspaceDir: join(root, "workspace") });
    try {
      const before = await daemon.status();
      assert.equal(before.lead.provider, "paymentrequired");
      assert.equal(before.lead.model, "k3.1-pro");
      assert.equal(before.lead.thinking, "max");
      assert.equal(before.lead.contextWindow, 1048576);
      assert.equal(before.lead.overridden, false);
      assert.ok(before.availableModels.length > 0);
      assert.equal(before.availableModels.every((m) => m.provider === "paymentrequired"), true);

      const badProvider = await daemon.setWorkerModel("llmgateway", "kimi-k3.1-pro");
      assert.equal(badProvider.statusCode, 400);
      assert.match(badProvider.error, /live PaymentRequired Router catalog/);
      const badModel = await daemon.setWorkerModel("paymentrequired", "totally-made-up");
      assert.equal(badModel.statusCode, 400);

      const ok = await daemon.setWorkerModel("paymentrequired", "glm-5.3-abliterated");
      assert.equal(ok.ok, true);
      const after = await daemon.status();
      assert.deepEqual(after.worker, { provider: "paymentrequired", model: "glm-5.3-abliterated", overridden: true });
      assert.equal(after.lead.model, "k3.1-pro");

      const { SwarmDoc } = await import("../src/daemon.mjs");
      const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
      const snap = await daemon.harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
      assert.equal(snap.workerModelOverride.provider, "paymentrequired");
      assert.equal(snap.workerModelOverride.modelId, "glm-5.3-abliterated");
      await daemon.close();

      const restarted = await openSwarmDaemon({ dataDir, workspaceDir: join(root, "workspace") });
      try {
        const status = await restarted.status();
        assert.equal(status.worker.provider, "paymentrequired");
        assert.equal(status.worker.model, "glm-5.3-abliterated");
        assert.equal(status.lead.provider, "paymentrequired");
        assert.equal(status.lead.model, "k3.1-pro");
      } finally {
        await restarted.close();
      }
    } finally {
      await daemon.close().catch(() => {});
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("3. stale Lead and named-orchestrator overrides reset to fixed Kimi on restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "lead-model-stale-"));
  const dataDir = join(root, "data");
  const workspaceDir = join(root, "workspace");
  const { SwarmDoc } = await import("../src/daemon.mjs");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  try {
    const daemon = await openSwarmDaemon({ dataDir, workspaceDir });
    const created = await daemon.createOrchestration({ name: "stale", provider: "llmgateway", modelId: "kimi-k3.1-pro" });
    assert.deepEqual(created.model, ORCHESTRATOR_MODEL);
    await daemon.harness.commit(async (tx) => {
      const doc = await tx.doc(SwarmDoc);
      const stale = { provider: "paymentrequired", modelId: "gemini-4-neon-xhigh" };
      doc.leadModelOverride = stale;
      doc.orchestrations[created.id].model = stale;
    }, BACKGROUND_CONTEXT);
    await daemon.close();

    const restarted = await openSwarmDaemon({ dataDir, workspaceDir });
    try {
      const status = await restarted.status();
      assert.equal(status.lead.provider, "paymentrequired");
      assert.equal(status.lead.model, "k3.1-pro");
      const orchestrations = await restarted.listOrchestrations();
      assert.deepEqual(orchestrations.find((o) => o.id === created.id)?.model, ORCHESTRATOR_MODEL);
      const doc = await restarted.harness.snapshot(SwarmDoc, BACKGROUND_CONTEXT);
      assert.equal(doc.leadModelOverride, null);
    } finally {
      await restarted.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("4. unix route + web endpoint: POST /model requires auth and validates the worker choice", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-model-web-"));
  const sockPath = join(root, "swarm.sock");
  let calls = 0;
  const mockDaemon = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      calls += 1;
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === "/model") {
        if (!body.provider || !body.modelId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "Unknown model in live catalog" }));
          return;
        }
        res.end(JSON.stringify({ ok: true, active: { provider: body.provider, modelId: body.modelId } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, lead: null }));
    });
  });
  await new Promise((resolve) => mockDaemon.listen(sockPath, resolve));

  let web = null;
  try {
    web = await startWebServer({ port: 0, host: "127.0.0.1", sockPath, authDbPath: join(root, "auth.sqlite"), rpId: "localhost", origin: "http://localhost" });
    const port = web.server.address().port;
    const payload = { provider: "paymentrequired", modelId: "deepseek-v4.1-flash-abliterated" };
    const unauth = await fetch(`http://127.0.0.1:${port}/api/model`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(unauth.status, 401);
    assert.equal(calls, 0);

    web.auth.verifySession = () => true;
    const okRes = await fetch(`http://127.0.0.1:${port}/api/model`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: "swarm_s=x" },
      body: JSON.stringify(payload),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true, active: payload });

    const badRes = await fetch(`http://127.0.0.1:${port}/api/model`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: "swarm_s=x" },
      body: JSON.stringify({}),
    });
    assert.equal(badRes.status, 400);
  } finally {
    if (web) web.server.close();
    await new Promise((resolve) => mockDaemon.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("5. unix socket exposes worker selection and named orchestrators stay fixed", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-model-sock-"));
  const sockPath = join(root, "swarm.sock");
  const { daemon, server } = await startUnixSocketServer({ sockPath, dataDir: join(root, "data"), workspaceDir: join(root, "workspace") });
  try {
    const initial = await unixRpc(sockPath, "GET", "/status");
    assert.equal(initial.lead.overridden, false);
    const invalid = await unixRpc(sockPath, "POST", "/model", { provider: "nope", modelId: "kimi-k3.1-pro" });
    assert.match(invalid.error, /live PaymentRequired Router catalog/);
    const ok = await unixRpc(sockPath, "POST", "/model", { provider: "paymentrequired", modelId: "glm-5.3-abliterated" });
    assert.equal(ok.ok, true);
    const status = await unixRpc(sockPath, "GET", "/status");
    assert.equal(status.worker.model, "glm-5.3-abliterated");
    assert.equal(status.worker.overridden, true);
    assert.equal(status.lead.model, "k3.1-pro");

    const created = await unixRpc(sockPath, "POST", "/orchestrations", {
      name: "fixed-agent",
      preset: "repo",
      provider: "paymentrequired",
      modelId: "glm-5.3-abliterated",
    });
    assert.deepEqual(created.model, ORCHESTRATOR_MODEL);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
});
