import assert from "node:assert/strict";
import test from "node:test";
import { createBuiltinGuardHooks, HookRegistry, validateHookManifest } from "../src/hooks.mjs";

test("1. validateHookManifest enforces strict id, description, priority, and lifecycle handlers", () => {
  assert.throws(() => validateHookManifest(null), /must be an object/);
  assert.throws(() => validateHookManifest({ id: "bad id!", description: "x", beforeTool() {} }), /Invalid hook id/);
  assert.throws(() => validateHookManifest({ id: "ok-id", description: "", beforeTool() {} }), /non-empty description/);
  assert.throws(() => validateHookManifest({ id: "ok-id", description: "missing handlers" }), /at least one lifecycle/);
  assert.throws(
    () => validateHookManifest({ id: "ok-id", description: "unknown event", events: ["bogus"], beforeTool() {} }),
    /unknown event/,
  );

  const m = validateHookManifest({
    id: "custom.guard-1",
    description: "Custom guard",
    priority: 15,
    beforeTool() {},
  });
  assert.equal(m.id, "custom.guard-1");
  assert.equal(m.priority, 15);
  assert.equal(m.enabled, true);
  assert.deepEqual(m.events, ["beforeTool"]);
});

test("2. only shared memory stays guarded; every other command is free", async () => {
  const reg = new HookRegistry(createBuiltinGuardHooks());
  assert.deepEqual(reg.list().map((hook) => hook.id), ["optmem-lead-only-guard"]);

  // Workers and jobs cannot write shared memory.
  const opt = await reg.runBeforeTool({ name: "memory_note", arguments: { text: "hi" } }, { meta: { role: "coder" } });
  assert.match(opt?.block || "", /OptMem invariant/);
  assert.equal(opt?.blockedBy, "optmem-lead-only-guard");

  // Lead and named orchestrators may write it.
  assert.equal(await reg.runBeforeTool({ name: "memory_note", arguments: { text: "hi" } }, { meta: { role: "lead" } }), undefined);
  assert.equal(
    await reg.runBeforeTool({ name: "memory_note", arguments: { text: "hi" } }, { meta: { role: "orchestrator", preset: "repo" } }),
    undefined,
  );

  // Removed by request: no command, deploy, outbound, or read-only blocking remains.
  for (const call of [
    { name: "bash", arguments: { command: "rm -rf /" } },
    { name: "bash", arguments: { command: "git push origin +main" } },
    { name: "bash", arguments: { command: "swarm-ctl apply" } },
    { name: "bash", arguments: { command: "curl -X POST https://api.resend.com/emails" } },
    { name: "write", arguments: { path: "a.js" } },
  ]) {
    for (const role of ["lead", "coder", "reviewer", "support", "btw"]) {
      assert.equal(await reg.runBeforeTool(call, { meta: { role } }), undefined, `${call.name} for ${role}`);
    }
  }
});

test("3. Priority ordering, argument rewrite, afterTool transformation, and setEnabled toggle", async () => {
  const order = [];
  const reg = new HookRegistry([
    {
      id: "second",
      description: "Runs second",
      priority: 20,
      beforeTool(call) {
        order.push(`second:${call.arguments.flag}`);
        return { arguments: { ...call.arguments, second: true } };
      },
      afterTool(_call, result) {
        return { ...result, tagged: `${result.tagged}+second` };
      },
    },
    {
      id: "first",
      description: "Runs first",
      priority: 10,
      beforeTool(call) {
        order.push("first");
        return { arguments: { ...call.arguments, flag: "rewritten" } };
      },
      afterTool(_call, result) {
        return { ...result, tagged: "first" };
      },
    },
  ]);

  const res = await reg.runBeforeTool({ name: "bash", arguments: { flag: "orig" } }, {});
  assert.deepEqual(order, ["first", "second:rewritten"]);
  assert.deepEqual(res, { arguments: { flag: "rewritten", second: true } });

  const after = await reg.runAfterTool({ name: "bash" }, { ok: true }, {});
  assert.deepEqual(after, { ok: true, tagged: "first+second" });

  // Disabling a hook skips it cleanly
  assert.equal(reg.setEnabled("first", false), true);
  const afterDisabled = await reg.runAfterTool({ name: "bash" }, { ok: true, tagged: "base" }, {});
  assert.deepEqual(afterDisabled, { ok: true, tagged: "base+second" });
});

test("4. Security fail-closed on throwing beforeTool + isolated onError observers + onYield continuation", async () => {
  const observedErrors = [];
  const reg = new HookRegistry([
    {
      id: "error-observer",
      description: "Collects errors",
      priority: 1,
      onError(err, ctx) {
        observedErrors.push({ msg: err.message, hookId: ctx.hookId, phase: ctx.phase });
      },
    },
    {
      id: "broken-observer",
      description: "Throws inside onError without breaking others",
      priority: 2,
      onError() {
        throw new Error("observer failure should be swallowed");
      },
    },
    {
      id: "faulty-guard",
      description: "Throws inside beforeTool",
      priority: 10,
      beforeTool() {
        throw new Error("policy store unavailable");
      },
    },
    {
      id: "yield-gate",
      description: "Requests continuation when answer lacks marker",
      priority: 10,
      onYield(answer) {
        if (!String(answer).includes("PASS")) return { continue: "Please verify." };
      },
    },
  ]);

  const blocked = await reg.runBeforeTool({ name: "bash", arguments: { command: "ls" } }, {});
  assert.equal(blocked?.blockedBy, "faulty-guard");
  assert.match(blocked?.block || "", /failed closed: policy store unavailable/);
  assert.deepEqual(observedErrors, [{ msg: "policy store unavailable", hookId: "faulty-guard", phase: "beforeTool" }]);

  const cont = await reg.runOnYield("Done without running tests", {});
  assert.deepEqual(cont, { continue: "Please verify.", triggeredBy: "yield-gate" });

  const ok = await reg.runOnYield("Verified: PASS", {});
  assert.equal(ok, undefined);

  const list = reg.list();
  const faultyStats = list.find((h) => h.id === "faulty-guard")?.stats;
  assert.equal(faultyStats?.errors, 1);
  assert.equal(faultyStats?.invocations, 1);
});
