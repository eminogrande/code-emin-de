// Agent Wallet + Connected x402 / treg.to Tools: authenticated HTTP proxies + JSDOM UI tests.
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
const pageChunk = src.slice(src.indexOf("function renderMinimalChat()"), src.indexOf('<script src="/chat-client.js"'));
const fullChatHtml = pageChunk.slice(pageChunk.indexOf("<!doctype html>")) + "</body></html>";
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
  const { token } = web.auth.createEnrollToken("x402-key");
  const rOpt = await fetch(`http://127.0.0.1:${port}/auth/register/options`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const regOpts = await rOpt.json();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = Buffer.from("x402-e2e-cred", "utf8");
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
  const authData = Buffer.concat([
    sha256(Buffer.from("localhost", "utf8")),
    Buffer.from([0x45]),
    signCount,
    Buffer.alloc(16, 0),
    credLen,
    credId,
    coseKey,
  ]);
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

test("1. Wallet & x402 HTTP proxies: Passkey required, pass-through, wallet_key stripped, error mapping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-ui-http-"));
  const sockPath = join(dir, "mock.sock");
  const authDbPath = join(dir, "auth.sqlite");
  const seen = [];

  const mockDaemon = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
      } catch {}
      seen.push({ method: req.method, path: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET" && req.url.startsWith("/wallet")) {
        return res.end(
          JSON.stringify({
            configured: true,
            address: "0xabc",
            usdc: 5.25,
            wallet_key: "should_be_stripped",
            spend: { day: "2026-11-29", usd: 0.1, dailyCapUsd: 2, maxCallUsd: 0.25, calls: 1 },
          }),
        );
      }
      if (req.method === "POST" && req.url === "/wallet-connect") {
        if (!body?.requestId) {
          return res.end(
            JSON.stringify({
              ok: true,
              status: "connect_required",
              request_id: "req_1",
              approval_url: "https://wallet.paymentrequired.com/approve/req_1",
            }),
          );
        }
        return res.end(JSON.stringify({ ok: true, status: "done", address: "0xabc", usdc: 5.25, wallet_key: "strip_me" }));
      }
      if (req.method === "GET" && req.url === "/x402-tools") {
        return res.end(
          JSON.stringify({
            tools: [{ slug: "slop", name: "Slop AI Detector", url: "https://slop.paymentrequired.com/v1/detect", method: "POST", protocol: "x402", maxPriceUsd: 0.1, enabled: true }],
          }),
        );
      }
      if (req.url === "/x402-tool-delete" && body?.slug === "ghost") {
        return res.end(JSON.stringify({ error: "Unknown x402 tool: ghost" }));
      }
      return res.end(JSON.stringify({ ok: true, tool: body }));
    });
  });

  await new Promise((r) => mockDaemon.listen(sockPath, r));
  let web = null;
  try {
    web = await startWebServer({
      port: 0,
      host: "127.0.0.1",
      sockPath,
      authDbPath,
      rpId: "localhost",
      origin: "http://localhost",
    });
    const port = web.server.address().port;
    const url = (p) => `http://127.0.0.1:${port}${p}`;
    const cookie = await enroll(web, port);
    const H = { "Content-Type": "application/json", Cookie: cookie };

    // Unauthenticated requests MUST return 401
    for (const [method, path] of [
      ["GET", "/api/wallet"],
      ["POST", "/api/wallet-connect"],
      ["GET", "/api/x402-tools"],
      ["POST", "/api/x402-tools"],
      ["POST", "/api/x402-tool-toggle"],
      ["POST", "/api/x402-tool-delete"],
    ]) {
      const r = await fetch(url(path), {
        method,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
      });
      assert.equal(r.status, 401, `${method} ${path} requires passkey session`);
    }

    // Authenticated GET /api/wallet?refresh=1 strips wallet_key defensively
    const rw = await fetch(url("/api/wallet?refresh=1"), { headers: { Cookie: cookie } });
    assert.equal(rw.status, 200);
    const wd = await rw.json();
    assert.equal(wd.configured, true);
    assert.equal(wd.usdc, 5.25);
    assert.equal("wallet_key" in wd, false);
    assert.equal(seen.filter((s) => s.path === "/wallet?refresh=1").length, 1);

    // Authenticated POST /api/wallet-connect (step 1 & 2) strips wallet_key
    const rc1 = await fetch(url("/api/wallet-connect"), { method: "POST", headers: H, body: "{}" });
    assert.equal(rc1.status, 200);
    assert.equal((await rc1.json()).status, "connect_required");

    const rc2 = await fetch(url("/api/wallet-connect"), {
      method: "POST",
      headers: H,
      body: JSON.stringify({ requestId: "req_1" }),
    });
    assert.equal(rc2.status, 200);
    const cd2 = await rc2.json();
    assert.equal(cd2.status, "done");
    assert.equal("wallet_key" in cd2, false);

    // Tools CRUD proxies
    const rt = await fetch(url("/api/x402-tools"), { headers: { Cookie: cookie } });
    assert.equal(rt.status, 200);
    assert.equal((await rt.json()).tools.length, 1);

    const rs = await fetch(url("/api/x402-tools"), {
      method: "POST",
      headers: H,
      body: JSON.stringify({ name: "Vault", url: "https://vault.paymentrequired.com/vault/list", method: "POST", protocol: "x402", maxPriceUsd: 0.01 }),
    });
    assert.equal(rs.status, 200);

    const rtog = await fetch(url("/api/x402-tool-toggle"), {
      method: "POST",
      headers: H,
      body: JSON.stringify({ slug: "slop", enabled: false }),
    });
    assert.equal(rtog.status, 200);

    const rdelBad = await fetch(url("/api/x402-tool-delete"), {
      method: "POST",
      headers: H,
      body: JSON.stringify({ slug: "ghost" }),
    });
    assert.equal(rdelBad.status, 400);
  } finally {
    if (web) await new Promise((r) => web.server.close(r));
    await new Promise((r) => mockDaemon.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- client UI ----------------

function bootFull({ wallet, tools = [], walletError = false, toolsError = false } = {}) {
  const dom = new JSDOM(fullChatHtml, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  if (!w.CSS) w.CSS = { escape: (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1") };
  w.open = () => null;
  let walletObj = wallet || {
    configured: false,
    address: null,
    usdc: null,
    spend: { day: "2026-11-29", usd: 0, dailyCapUsd: 2, maxCallUsd: 0.25, calls: 0 },
  };
  let toolList = tools.slice();
  const calls = [];
  w.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, method: init.method || "GET", body });
    const ok = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj), json: async () => obj });
    if (u.startsWith("/api/history")) return ok({ entries: [] });
    if (u.startsWith("/api/workers")) return ok({ workers: [], status: null });
    if (u.startsWith("/api/orchestrations")) return ok({ orchestrations: [{ id: "general", name: "code-emin-de", conversationId: 1 }] });
    if (u === "/api/skills") return ok({ skills: [] });
    if (u.startsWith("/api/wallet-connect")) {
      if (!body?.requestId) {
        return ok({ ok: true, status: "connect_required", request_id: "req_99", approval_url: "https://wallet.paymentrequired.com/approve/req_99" });
      }
      walletObj = {
        configured: true,
        address: "0x1234567890abcdef1234567890abcdef12345678",
        usdc: 7.5,
        spend: { day: "2026-11-29", usd: 0.12, dailyCapUsd: 2, maxCallUsd: 0.25, calls: 2 },
      };
      return ok({ ok: true, status: "done", address: walletObj.address, usdc: 7.5 });
    }
    if (u.startsWith("/api/wallet")) {
      if (walletError) return { ok: false, status: 500, text: async () => '{"error":"down"}' };
      return ok(walletObj);
    }
    if (u === "/api/x402-tools" && (init.method || "GET") === "GET") {
      if (toolsError) return { ok: false, status: 404, text: async () => '{"error":"missing"}' };
      return ok({ tools: toolList });
    }
    if (u === "/api/x402-tools" && init.method === "POST") {
      const slug = body.slug || String(body.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const saved = { ...body, slug, enabled: body.enabled !== false };
      const idx = toolList.findIndex((x) => x.slug === slug);
      if (idx >= 0) toolList[idx] = saved;
      else toolList.push(saved);
      return ok({ tool: saved });
    }
    if (u === "/api/x402-tool-toggle") {
      const hit = toolList.find((x) => x.slug === body.slug);
      if (hit) hit.enabled = Boolean(body.enabled);
      return ok({ tool: hit });
    }
    if (u === "/api/x402-tool-delete") {
      toolList = toolList.filter((x) => x.slug !== body.slug);
      return ok({ ok: true, slug: body.slug });
    }
    return ok({ pending: [] });
  };
  w.eval(clientScript);
  return { w, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 40));

test("2. Wallet card & x402 panel live in #rightCol, support 1-click Passkey connect, refresh, presets, CRUD, XSS safety", async () => {
  const { w, calls } = bootFull({
    tools: [
      {
        slug: "xss-test",
        name: "<img src=x onerror=alert(1)>",
        url: "https://api.example.com/v1",
        method: "POST",
        protocol: "x402",
        description: "<b>safe</b>",
        maxPriceUsd: 0.05,
        enabled: true,
      },
    ],
  });
  try {
    await flush();
    const doc = w.document;
    assert.ok(doc.querySelector("#rightCol #walletCard"), "#walletCard must be in #rightCol");
    assert.ok(doc.querySelector("#rightCol #x402Panel"), "#x402Panel must be in #rightCol");
    assert.equal(doc.querySelector("#leftCol #walletCard"), null);
    assert.equal(doc.querySelector("#leftCol .credits"), null);

    // Unconnected initial state
    assert.equal(doc.getElementById("wallet-addr").textContent, "Not connected");
    assert.equal(doc.getElementById("wallet-connect").hidden, false);
    assert.equal(doc.getElementById("wallet-copy").hidden, true);

    // Step 1: click Connect Nuri Wallet
    doc.getElementById("wallet-connect").click();
    await flush();
    assert.equal(doc.getElementById("wallet-approve-link").hidden, false);
    assert.equal(doc.getElementById("wallet-approve-link").href, "https://wallet.paymentrequired.com/approve/req_99");
    assert.equal(doc.getElementById("wallet-confirm").hidden, false);

    // Step 2: click I approved -> updates live USDC balance & address
    doc.getElementById("wallet-confirm").click();
    await flush();
    assert.match(doc.getElementById("wallet-bal").textContent, /\$7\.50 USDC/);
    assert.match(doc.getElementById("wallet-bal").textContent, /BTC/);
    assert.match(doc.getElementById("wallet-spend").textContent, /\$0\.12 \/ \$2\.00/);
    assert.equal(doc.getElementById("wallet-connect").hidden, true);
    assert.equal(doc.getElementById("wallet-copy").hidden, false);

    // Refresh hits /api/wallet?refresh=1
    doc.getElementById("wallet-refresh").click();
    await flush();
    assert.ok(calls.some((c) => c.url === "/api/wallet?refresh=1"));

    // XSS escaping on tool name & description
    const first = doc.querySelector('#x402List li[data-slug="xss-test"]');
    assert.ok(first);
    assert.equal(first.querySelector(".sname").textContent, "<img src=x onerror=alert(1)>");
    assert.equal(first.querySelector(".sname").children.length, 0);

    // Quick-add preset button (+ Slop)
    doc.querySelector('[data-x402-preset="slop"]').click();
    await flush();
    assert.equal(doc.getElementById("x402Count").textContent, "2");
    assert.ok(doc.querySelector('#x402List li[data-slug="slop"]'));

    // Toggle checkbox
    const cb = doc.querySelector('[data-x402-toggle="slop"]');
    cb.checked = false;
    cb.dispatchEvent(new w.Event("change", { bubbles: true }));
    await flush();
    assert.deepEqual(calls.filter((c) => c.url === "/api/x402-tool-toggle").pop().body, { slug: "slop", enabled: false });

    // Edit & form draft survives poll
    doc.querySelector('[data-x402-edit="slop"]').click();
    assert.equal(doc.getElementById("x402-form").hidden, false);
    doc.getElementById("x402-desc").value = "draft description";
    await w.eval("pollWorkers()");
    await flush();
    assert.equal(doc.getElementById("x402-form").hidden, false);
    assert.equal(doc.getElementById("x402-desc").value, "draft description");

    // Submit form & delete
    doc.getElementById("x402-form").dispatchEvent(new w.Event("submit"));
    await flush();
    assert.equal(doc.getElementById("x402-form").hidden, true);

    doc.querySelector('[data-x402-delete="slop"]').click();
    await flush();
    assert.equal(doc.querySelector('#x402List li[data-slug="slop"]'), null);
  } finally {
    w.close();
  }
});

test("3. Wallet & x402 polls are fault-tolerant on 404/500 without breaking sidebar", async () => {
  const { w } = bootFull({ walletError: true, toolsError: true });
  try {
    await flush();
    assert.doesNotMatch(w.document.getElementById("agentsEmpty").textContent, /Poll failed/);
    assert.equal(w.document.getElementById("x402List").children.length, 0);
  } finally {
    w.close();
  }
});
