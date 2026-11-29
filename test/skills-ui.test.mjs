// Reusable skills: authenticated HTTP proxy routes + embedded client UI (JSDOM).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { startWebServer } from "../src/web.mjs";
import { b64uDecode, b64uEncode } from "../src/webauthn.mjs";

const src = readFileSync(new URL("../src/web.mjs", import.meta.url), "utf8");
const clientScript = [...src.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)].pop()[1];

const sha256 = (b) => createHash("sha256").update(b).digest();
function cborUint(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}
const cborInt = (n) => (n >= 0 ? cborUint(0, n) : cborUint(1, -1 - n));
const cborBytes = (buf) => Buffer.concat([cborUint(2, buf.length), buf]);
const cborText = (str) => {
  const b = Buffer.from(str, "utf8");
  return Buffer.concat([cborUint(3, b.length), b]);
};
const cborMap = (entries) =>
  Buffer.concat([cborUint(5, entries.length), ...entries.flatMap(([k, v]) => [k, v])]);

async function enroll(web, port) {
  const { token } = web.auth.createEnrollToken("skills-key");
  const rOpt = await fetch(`http://127.0.0.1:${port}/auth/register/options`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const regOpts = await rOpt.json();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = Buffer.from("skills-e2e-cred", "utf8");
  const coseKey = cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(b64uDecode(jwk.x))],
    [cborInt(-3), cborBytes(b64uDecode(jwk.y))],
  ]);
  const signCount = Buffer.alloc(4);
  signCount.writeUInt32BE(1, 0);
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(credId.length, 0);
  const authData = Buffer.concat([sha256(Buffer.from("localhost", "utf8")), Buffer.from([0x45]), signCount, Buffer.alloc(16, 0), credLen, credId, coseKey]);
  const attObj = cborMap([
    [cborText("fmt"), cborText("none")],
    [cborText("authData"), cborBytes(authData)],
  ]);
  const clientData = Buffer.from(
    JSON.stringify({ type: "webauthn.create", challenge: regOpts.challenge, origin: "http://localhost" }),
    "utf8",
  );
  const rVer = await fetch(`http://127.0.0.1:${port}/auth/register/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: b64uEncode(credId),
      type: "public-key",
      response: { clientDataJSON: b64uEncode(clientData), attestationObject: b64uEncode(attObj) },
    }),
  });
  assert.equal(rVer.status, 200);
  return rVer.headers.get("set-cookie").split(";")[0];
}

test("Skills HTTP proxy: auth required, API pass-through and error mapping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-ui-http-"));
  const sockPath = join(dir, "mock.sock");
  const authDbPath = join(dir, "auth.sqlite");
  const seen = [];
  const mockDaemon = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); } catch {}
      seen.push({ method: req.method, path: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET" && req.url === "/skills") {
        return res.end(JSON.stringify({ skills: [{ slug: "deploy", name: "Deploy", description: "ship it", body: "steps", updatedAt: 1 }] }));
      }
      if (req.url === "/skill-delete" && body?.slug === "ghost") return res.end(JSON.stringify({ error: "No such skill" }));
      return res.end(JSON.stringify({ ok: true, ...body }));
    });
  });
  await new Promise((r) => mockDaemon.listen(sockPath, r));
  let web = null;
  try {
    web = await startWebServer({ port: 0, host: "127.0.0.1", sockPath, authDbPath, rpId: "localhost", origin: "http://localhost" });
    const port = web.server.address().port;
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const cookie = await enroll(web, port);
    const H = { "Content-Type": "application/json", Cookie: cookie };

    for (const [method, path] of [["GET", "/api/skills"], ["POST", "/api/skills"], ["POST", "/api/skill-delete"]]) {
      const r = await fetch(url(path), { method, ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}) });
      assert.equal(r.status, 401, `${method} ${path} requires a passkey session`);
    }

    const rList = await fetch(url("/api/skills"), { headers: { Cookie: cookie } });
    assert.equal(rList.status, 200);
    assert.deepEqual((await rList.json()).skills, [{ slug: "deploy", name: "Deploy", description: "ship it", body: "steps", updatedAt: 1 }]);

    const rSave = await fetch(url("/api/skills"), { method: "POST", headers: H, body: JSON.stringify({ name: "Deploy", description: "ship it", body: "steps" }) });
    assert.equal(rSave.status, 200);
    const saveHit = seen.filter((s) => s.method === "POST" && s.path === "/skills").pop();
    assert.deepEqual(saveHit.body, { name: "Deploy", description: "ship it", body: "steps" });

    const rDel = await fetch(url("/api/skill-delete"), { method: "POST", headers: H, body: JSON.stringify({ slug: "deploy" }) });
    assert.equal(rDel.status, 200);
    const rDelBad = await fetch(url("/api/skill-delete"), { method: "POST", headers: H, body: JSON.stringify({ slug: "ghost" }) });
    assert.equal(rDelBad.status, 400, "daemon error maps to 400");
    assert.deepEqual(seen.filter((s) => s.path === "/skill-delete").pop().body, { slug: "ghost" });

    // orchestration-update forwards skillIds and drops the worker cache
    const rOrch = await fetch(url("/api/orchestration-update"), { method: "POST", headers: H, body: JSON.stringify({ id: "ops", name: "Ops", skillIds: ["deploy"] }) });
    assert.equal(rOrch.status, 200);
    assert.deepEqual(seen.filter((s) => s.path === "/orchestration-update").pop().body, { id: "ops", name: "Ops", skillIds: ["deploy"] });

    // orchestration-worker forwards action:"skills" + skillIds
    const rWork = await fetch(url("/api/orchestration-worker"), { method: "POST", headers: H, body: JSON.stringify({ workerId: "w1", action: "skills", skillIds: ["deploy"] }) });
    assert.equal(rWork.status, 200);
    assert.deepEqual(seen.filter((s) => s.path === "/orchestration-worker").pop().body, { workerId: "w1", action: "skills", skillIds: ["deploy"] });
  } finally {
    if (web) await new Promise((r) => web.server.close(r));
    await new Promise((r) => mockDaemon.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- client UI ----------------

const HTML = `<!doctype html><body><div id="topbar"><button id="tLeft"></button><button id="tRight"></button></div><div id="backdrop" hidden></div><aside id="leftCol"><button data-target="lead" data-conv="1" aria-current="true">General</button><div id="targets"></div><form id="new-orch"><input id="orch-name"><button>Add</button></form><p id="orch-status"></p><div class="sect"><details id="skillsPanel"><summary>Skills <span id="skillsCount">0</span></summary><button type="button" id="skill-new">New skill</button><p id="skills-empty">No reusable skills yet.</p><ul id="skillsList"></ul><form id="skill-form" class="mini-form" hidden><input id="skill-name"><input id="skill-slug"><input id="skill-desc"><textarea id="skill-body"></textarea><p id="skill-err" hidden></p><span><button type="submit">Save</button> <button type="button" id="skill-cancel">Cancel</button></span></form></details></div></aside><main><div id="log"></div><div id="sshBar"><span id="sshDesc"></span><button id="sshApprove"></button><button id="sshDeny"></button></div><div id="statusBar"></div><div id="sessionSkills" hidden></div><form id="f"><textarea id="q"></textarea></form></main><aside id="rightCol"><button id="toggle-worker-form"></button><form id="new-worker"><input id="worker-name"><select id="worker-role"></select><select id="worker-mode"><option value="once">once</option><option value="recurring">recurring</option></select><label id="worker-interval-label" hidden><input id="worker-minutes"></label><textarea id="worker-goal"></textarea><div id="worker-skills" class="skill-pick" hidden></div><button type="submit">Start</button></form><p id="worker-form-status"></p><ul id="agents"></ul><p id="agentsEmpty"></p><details id="archived"><summary>Archived workers</summary><ul id="archive"></ul></details></aside></body>`;

function boot({ skills = [], workers = [], orchestrations = nullptrToUndef() } = {}, opts = {}) {
  const dom = new JSDOM(HTML, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  if (!w.CSS) w.CSS = { escape: (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1") };
  const calls = [];
  let skillList = skills.slice();
  let orchList = orchestrations || [
    { id: "general", name: "General", conversationId: 1, skillIds: [] },
    { id: "ops", name: "Ops", conversationId: 9, skillIds: [] },
  ];
  w.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, body: init.body ? JSON.parse(init.body) : null });
    const ok = (obj) => ({ ok: true, status: 200, json: async () => obj });
    if (u.startsWith("/api/history")) return ok({ entries: [] });
    if (u.startsWith("/api/workers")) return ok({ workers: workers.slice(), status: opts.status || null });
    if (u.startsWith("/api/orchestrations")) return ok({ orchestrations: orchList });
    if (u === "/api/skills") {
      if (opts.skillsMissing) return { ok: false, status: 404, json: async () => ({ error: "nope" }) };
      return ok({ skills: skillList });
    }
    if (u === "/api/skill-delete") {
      const body = JSON.parse(init.body);
      skillList = skillList.filter((s) => s.slug !== body.slug);
      return ok({ ok: true });
    }
    if (u === "/api/orchestration-update") {
      const body = JSON.parse(init.body);
      const o = orchList.find((x) => x.id === body.id);
      if (o) o.skillIds = body.skillIds;
      return ok({ ok: true });
    }
    if (u === "/api/orchestration-worker") {
      const body = JSON.parse(init.body);
      const w2 = workers.find((x) => x.id === body.workerId);
      if (w2) w2.skillIds = body.skillIds;
      return ok({ ok: true });
    }
    return ok({ pending: [] });
  };
  w.__calls = calls;
  w.__skills = () => skillList;
  w.eval(clientScript);
  return { w, calls };
}
function nullptrToUndef() { return undefined; }
const flush = () => new Promise((r) => setTimeout(r, 30));

const SKILLS = [
  { slug: "deploy", name: "Deploy", description: "ship to prod", body: "steps" },
  { slug: "audit", name: "Audit", description: "security sweep", body: "check ports" },
];

test("skills panel lists skills with textContent escaping and a visible count", async () => {
  const { w } = boot({ skills: [{ slug: "evil", name: "<img src=x onerror=alert(1)>", description: "<b>bold</b>", body: "" }, ...SKILLS] });
  try {
    await flush();
    const list = w.document.getElementById("skillsList");
    assert.equal(list.children.length, 3);
    const first = list.children[0];
    assert.equal(first.querySelector(".sname").textContent, "<img src=x onerror=alert(1)>");
    assert.equal(first.querySelector(".sname").children.length, 0, "name is plain text, not parsed HTML");
    assert.equal(first.querySelector(".sslug").textContent, "evil");
    assert.equal(w.document.getElementById("skillsCount").textContent, "3");
    assert.equal(w.document.getElementById("skills-empty").hidden, true);
  } finally { w.close(); }
});

test("skills toolbar hidden and poll tolerant when /api/skills is missing", async () => {
  const { w } = boot({ skills: SKILLS, workers: [] }, { skillsMissing: true });
  try {
    await flush();
    assert.equal(w.document.getElementById("sessionSkills").hidden, true);
    assert.equal(w.document.getElementById("skillsList").children.length, 0);
    assert.doesNotMatch(w.document.getElementById("agentsEmpty").textContent, /Poll failed/);
  } finally { w.close(); }
});

test("create, edit and delete a skill via the inline form", async () => {
  const { w, calls } = boot({ skills: SKILLS.slice(0, 1) });
  try {
    await flush();
    w.document.getElementById("skill-new").click();
    assert.equal(w.document.getElementById("skill-form").hidden, false);
    w.document.getElementById("skill-name").value = "Review";
    w.document.getElementById("skill-desc").value = "when reviewing";
    w.document.getElementById("skill-body").value = "read diff";
    w.document.getElementById("skill-form").dispatchEvent(new w.Event("submit"));
    await flush();
    const saves = () => calls.filter((c) => c.url === "/api/skills" && c.body);
    const save = saves().pop();
    assert.deepEqual(save.body, { name: "Review", description: "when reviewing", body: "read diff" });
    assert.equal(w.document.getElementById("skill-form").hidden, true);

    w.document.querySelector('[data-skill-edit="deploy"]').click();
    assert.equal(w.document.getElementById("skill-name").value, "Deploy");
    w.document.getElementById("skill-body").value = "new steps";
    w.document.getElementById("skill-form").dispatchEvent(new w.Event("submit"));
    await flush();
    assert.equal(saves().pop().body.body, "new steps");

    w.document.querySelector('[data-skill-delete="deploy"]').click();
    await flush();
    assert.deepEqual(calls.filter((c) => c.url === "/api/skill-delete").pop().body, { slug: "deploy" });
  } finally { w.close(); }
});

test("attaching/detaching a skill to the active session posts skillIds and updates the bar", async () => {
  const { w, calls } = boot({ skills: SKILLS });
  try {
    await flush();
    const bar = w.document.getElementById("sessionSkills");
    assert.equal(bar.hidden, false, "available skills show attach chips");
    const chip = bar.querySelector('[data-skill-toggle="deploy"]');
    assert.ok(chip);
    chip.click();
    await flush();
    const post = calls.filter((c) => c.url === "/api/orchestration-update").pop();
    assert.deepEqual(post.body, { id: "general", skillIds: ["deploy"] });
    const pinned = w.document.getElementById("sessionSkills").querySelector('[data-skill-toggle="deploy"]');
    assert.equal(pinned.getAttribute("aria-pressed"), "true");
    assert.ok(pinned.classList.contains("used"));
    pinned.click();
    await flush();
    assert.deepEqual(calls.filter((c) => c.url === "/api/orchestration-update").pop().body, { id: "general", skillIds: [] });
    assert.equal(w.document.querySelector('#sessionSkills [data-skill-toggle="deploy"]').getAttribute("aria-pressed"), "false");
  } finally { w.close(); }
});

test("session bar and worker cards distinguish pinned vs on-demand usedSkills", async () => {
  const workers = [
    { id: "w-a", role: "coder", state: "running", usedSkills: ["audit"] },
    { id: "w-b", role: "coder", state: "idle_done", mode: "recurring", everyMs: 60000, skillIds: ["deploy"] },
  ];
  const { w } = boot({
    skills: SKILLS,
    workers,
    orchestrations: [
      { id: "general", name: "General", conversationId: 1, skillIds: ["deploy"] },
      { id: "ops", name: "Ops", conversationId: 9, skillIds: [] },
    ],
  });
  try {
    await flush();
    const bar = w.document.getElementById("sessionSkills");
    const pinned = bar.querySelector('[data-skill-toggle="deploy"]');
    assert.equal(pinned.getAttribute("aria-pressed"), "true", "session pinned skill is pressed");
    assert.equal(pinned.title, "Pinned to this session · click to detach");
    const loaded = bar.querySelector('[data-skill-toggle="audit"]');
    assert.ok(loaded.classList.contains("loaded"), "on-demand skill shows a distinct cue");
    assert.match(loaded.title, /load_skill/);

    const cardA = w.document.querySelector('#agents li[data-id="w-a"]');
    assert.ok(cardA.querySelector(".wskills .wbadge.loaded"), "worker card shows loaded badge");
    const cardB = w.document.querySelector('#agents li[data-id="w-b"]');
    assert.ok(cardB.querySelector(".wskills .wbadge.pinned"), "worker card shows pinned badge");
    assert.equal(cardA.querySelector(".wskills .wbadge").textContent, "audit");
  } finally { w.close(); }
});

test("recurring worker job picks skills via orchestration-worker action skills", async () => {
  const workers = [{ id: "w-rec", role: "watcher", state: "idle_done", mode: "recurring", everyMs: 60000, skillIds: [] }];
  const { w, calls } = boot({ skills: SKILLS, workers });
  try {
    await flush();
    const pick = w.document.querySelector('#agents li[data-id="w-rec"] details.wskill-pick');
    assert.ok(pick, "recurring worker card has a skills picker");
    assert.equal(w.document.querySelector('#agents li[data-id="w-rec"] details.wskill-pick input[value="deploy"]').checked, false);
    const cb = pick.querySelector('input[value="deploy"]');
    cb.checked = true;
    cb.dispatchEvent(new w.Event("change", { bubbles: true }));
    await flush();
    const post = calls.filter((c) => c.url === "/api/orchestration-worker").pop();
    assert.deepEqual(post.body, { workerId: "w-rec", action: "skills", skillIds: ["deploy"] });
    assert.ok(w.document.querySelector('#agents li[data-id="w-rec"] .wbadge.pinned'));
  } finally { w.close(); }
});

test("session bar shows the session's own on-demand usedSkills and syncs sidebar checkboxes on switch", async () => {
  const { w } = boot({
    skills: SKILLS,
    workers: [],
    orchestrations: [
      { id: "general", name: "General", conversationId: 1, skillIds: ["deploy"], usedSkills: ["deploy", "audit"] },
      { id: "ops", name: "Ops", conversationId: 9, skillIds: [], usedSkills: [] },
    ],
  });
  try {
    await flush();
    const loaded = w.document.querySelector('#sessionSkills [data-skill-toggle="audit"]');
    assert.ok(loaded && loaded.classList.contains("loaded"), "orchestration's own load_skill shows as loaded");
    assert.equal(w.document.querySelector('[data-skill-attach="deploy"]').checked, true);
    w.eval("setTarget('orchestration:ops', 9, 'ops')");
    assert.equal(w.document.querySelector('[data-skill-attach="deploy"]').checked, false, "switching session syncs sidebar checkboxes immediately");
    assert.equal(w.document.querySelector('#sessionSkills [data-skill-toggle="audit"]').classList.contains("loaded"), false);
  } finally { w.close(); }
});

test("typed skill draft and panel open state survive a poll", async () => {
  const { w } = boot({ skills: SKILLS });
  try {
    await flush();
    w.document.getElementById("skillsPanel").open = true;
    w.document.getElementById("skill-new").click();
    w.document.getElementById("skill-name").value = "half typed";
    w.document.getElementById("skill-body").value = "draft body";
    await w.eval("pollWorkers()");
    await flush();
    assert.equal(w.document.getElementById("skillsPanel").open, true);
    assert.equal(w.document.getElementById("skill-form").hidden, false);
    assert.equal(w.document.getElementById("skill-name").value, "half typed");
    assert.equal(w.document.getElementById("skill-body").value, "draft body");
  } finally { w.close(); }
});
