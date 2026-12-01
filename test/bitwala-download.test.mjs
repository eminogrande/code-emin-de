// Bitwala illustration archive route: passkey-session auth gate + valid zip stream.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startWebServer } from "../src/web.mjs";
import { b64uDecode, b64uEncode } from "../src/webauthn.mjs";

const sha256 = (b) => createHash("sha256").update(b).digest();
function cborUint(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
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
  const { token } = web.auth.createEnrollToken("dl-key");
  const rOpt = await fetch(`http://127.0.0.1:${port}/auth/register/options`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const regOpts = await rOpt.json();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = Buffer.from("dl-e2e-cred", "utf8");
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

// Minimal zip reader: returns central-directory file names of a stored zip.
function zipNames(buf) {
  const names = [];
  let i = 0;
  while ((i = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), i)) !== -1) {
    const nameLen = buf.readUInt16LE(i + 28);
    names.push(buf.subarray(i + 46, i + 46 + nameLen).toString("utf8"));
    i += 46 + nameLen;
  }
  return names.sort();
}

test("bitwala archive route: 401 unauth, zip download when authed, regenerates if missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bitwala-dl-"));
  const srcDir = join(dir, "editorial");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "bitwala-alpha-640.webp"), Buffer.from("RIFF0000WEBPzzz"));
  writeFileSync(join(srcDir, "bitwala-alpha.webp"), Buffer.from("RIFF9999WEBPaaa"));
  writeFileSync(join(srcDir, "unrelated.webp"), Buffer.from("nope"));
  const zipPath = join(dir, "out", "bitwala-illustrations.zip");
  const authDbPath = join(dir, "auth.sqlite");
  const sockPath = join(dir, "mock.sock");

  let web = null;
  try {
    web = await startWebServer({
      port: 0,
      host: "127.0.0.1",
      sockPath,
      authDbPath,
      rpId: "localhost",
      origin: "http://localhost",
      bitwalaZipPath: zipPath,
      bitwalaSrcDir: srcDir,
    });
    const port = web.server.address().port;
    const url = `http://127.0.0.1:${port}/api/download/bitwala-illustrations`;

    const rAnon = await fetch(url);
    assert.equal(rAnon.status, 401, "route requires a passkey session");

    const cookie = await enroll(web, port);
    assert.equal(existsSync(zipPath), false, "archive not built before first request");

    const r = await fetch(url, { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/zip");
    assert.equal(r.headers.get("content-disposition"), 'attachment; filename="bitwala-illustrations.zip"');
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    const body = Buffer.from(await r.arrayBuffer());
    assert.equal(body.subarray(0, 4).toString("latin1"), "PK\x03\x04", "zip local-file signature");
    assert.deepEqual(zipNames(body), ["bitwala-alpha-640.webp", "bitwala-alpha.webp"]);
    assert.equal(existsSync(zipPath), true, "missing archive regenerated from source dir");

    // Served from disk afterwards (deterministic bytes).
    const r2 = await fetch(url, { headers: { Cookie: cookie } });
    assert.equal(r2.status, 200);
    assert.deepEqual(Buffer.from(await r2.arrayBuffer()), body);
    assert.deepEqual(Buffer.from(readFileSync(zipPath)), body);
  } finally {
    if (web) await new Promise((r) => web.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bitwala archive route: 404 when archive and source dir both missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bitwala-dl-miss-"));
  let web = null;
  try {
    web = await startWebServer({
      port: 0,
      host: "127.0.0.1",
      sockPath: join(dir, "mock.sock"),
      authDbPath: join(dir, "auth.sqlite"),
      rpId: "localhost",
      origin: "http://localhost",
      bitwalaZipPath: join(dir, "missing", "x.zip"),
      bitwalaSrcDir: join(dir, "no-src"),
    });
    const port = web.server.address().port;
    const cookie = await enroll(web, port);
    const r = await fetch(`http://127.0.0.1:${port}/api/download/bitwala-illustrations`, {
      headers: { Cookie: cookie },
    });
    assert.equal(r.status, 404);
  } finally {
    if (web) await new Promise((r) => web.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
