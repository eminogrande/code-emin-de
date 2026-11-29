import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertSafeHttpsUrl,
  createX402Store,
  formatX402ToolIndex,
  MAX_RESPONSE_BYTES,
  validateRelativePath,
  validateX402ToolInput,
  X402_PRESETS,
} from "../src/x402.mjs";

function makeTempDir(prefix = "x402-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("1. Presets, URL SSRF guards, relative path checks, and tool input validation", () => {
  assert.equal(X402_PRESETS.pangram.url, "https://pangram.paymentrequired.com/v1/detect");
  assert.equal(X402_PRESETS.pangram.maxPriceUsd, 0.1);
  assert.equal(X402_PRESETS.vault.url, "https://vault.paymentrequired.com/vault/list");
  assert.equal(X402_PRESETS.vault.maxPriceUsd, 0.01);
  assert.equal(X402_PRESETS.treg.url, "https://treg.to");
  assert.equal(X402_PRESETS.treg.protocol, "treg");

  // Safe HTTPS URLs pass
  assert.equal(assertSafeHttpsUrl("https://api.example.com/v1/run"), "https://api.example.com/v1/run");

  // Unsafe URLs rejected
  for (const bad of [
    "http://api.example.com/v1",
    "ftp://api.example.com/file",
    "https://user:pass@api.example.com/v1",
    "https://localhost/v1",
    "https://sub.localhost/v1",
    "https://printer.local/v1",
    "https://metadata.google.internal/computeMetadata/v1",
    "https://127.0.0.1/v1",
    "https://10.0.0.1/v1",
    "https://172.16.5.4/v1",
    "https://192.168.1.10/v1",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/v1",
    "https://[::1]/v1",
    "https://[fe80::1]/v1",
    "https://[fc00::1]/v1",
    "https://[::ffff:127.0.0.1]/v1",
  ]) {
    assert.throws(() => assertSafeHttpsUrl(bad), `should reject ${bad}`);
  }

  // Relative path traversal & host overrides rejected
  assert.equal(validateRelativePath(""), "");
  assert.equal(validateRelativePath("catalog/search"), "catalog/search");
  for (const badPath of [
    "../secret",
    "a/../../etc/passwd",
    "%2e%2e/secret",
    "https://evil.com/steal",
    "//evil.com/steal",
    "@evil.com/steal",
    "foo\\bar",
  ]) {
    assert.throws(() => validateRelativePath(badPath), `should reject path ${badPath}`);
  }

  // Tool input validation
  const tregTool = validateX402ToolInput({ name: "Treg Catalog", protocol: "treg" }, { globalMaxCallUsd: 0.25 });
  assert.equal(tregTool.slug, "treg-catalog");
  assert.equal(tregTool.url, "https://treg.to/");
  assert.equal(tregTool.method, "POST");
  assert.equal(tregTool.enabled, true);

  assert.throws(() => validateX402ToolInput({ name: "Bad", url: "https://api.example.com", maxPriceUsd: 0.5 }, { globalMaxCallUsd: 0.25 }), /maxPriceUsd/);
  assert.throws(() => validateX402ToolInput({ name: "Bad", url: "https://api.example.com", maxPriceUsd: -0.01 }, { globalMaxCallUsd: 0.25 }), /maxPriceUsd/);
  assert.throws(() => validateX402ToolInput({ name: "Bad", slug: "../evil", url: "https://api.example.com" }), /invalid slug/);
  assert.throws(() => validateX402ToolInput({ name: "Bad", url: "https://api.example.com", method: "TRACE" }), /method/);
  assert.throws(() => validateX402ToolInput({ name: "Bad", url: "https://api.example.com", protocol: "grpc" }), /protocol/);
  assert.throws(() => validateX402ToolInput({ name: "x".repeat(81), url: "https://api.example.com" }), /at most 80/);
  assert.throws(() => validateX402ToolInput({ name: "Ok", url: "https://api.example.com", description: "d".repeat(181) }), /at most 180/);
});

test("2. Atomic 0600 store persistence, CRUD, version bump, and zero-byte prompt index", async () => {
  const dir = makeTempDir();
  try {
    const store = createX402Store({ dataDir: dir, walletKey: "" });
    assert.equal(store.getVersion(), 0);
    assert.deepEqual(await store.list(), []);
    assert.equal(formatX402ToolIndex([]), "");

    const saved = await store.save(X402_PRESETS.pangram);
    assert.equal(saved.slug, "pangram");
    assert.equal(store.getVersion(), 1);

    const mode = statSync(store.storePath).mode & 0o777;
    assert.equal(mode, 0o600, "x402-tools.json must be mode 0600");

    const idx = formatX402ToolIndex(await store.listEnabled());
    assert.match(idx, /CONNECTED PAID TOOLS/);
    assert.match(idx, /pangram \[x402, cap \$0\.10\]/);
    assert.ok(idx.length <= 1000);

    // Disabling hides tool from enabled index (0 bytes when none enabled)
    await store.setEnabled("pangram", false);
    assert.equal(store.getVersion(), 2);
    assert.deepEqual(await store.listEnabled(), []);
    assert.equal(formatX402ToolIndex(await store.listEnabled()), "");
    assert.equal(formatX402ToolIndex([{ ...saved, enabled: false }]), "");

    // Long index truncates cleanly to <= 1000 chars
    const many = Array.from({ length: 16 }, (_, i) => ({
      slug: `tool-${i}`,
      protocol: "x402",
      maxPriceUsd: 0.1,
      enabled: true,
      description: "x".repeat(140),
    }));
    const bigIdx = formatX402ToolIndex(many);
    assert.ok(bigIdx.length <= 1000);
    assert.ok(bigIdx.endsWith("…"));

    // Remove
    const removed = await store.remove("pangram");
    assert.deepEqual(removed, { ok: true, slug: "pangram" });
    assert.equal(store.getVersion(), 3);
    assert.equal(await store.get("pangram"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Wallet client: unconfigured, 2-step Passkey connect (0600 secret, never leaks key), and 30s TTL cache", async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_700_000_000_000;
    const calls = [];
    const fetchStub = async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({ url, auth: init?.headers?.Authorization || null, body });
      if (!init?.headers?.Authorization) {
        if (!body.request_id) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                status: "connect_required",
                request_id: "req_abc123",
                approval_url: "https://wallet.paymentrequired.com/approve/req_abc123",
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              status: "done",
              wallet_key: "npw1_super_secret_test_key",
              address: "0x1234567890abcdef1234567890abcdef12345678",
              usdc: 4.5,
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            address: "0x1234567890abcdef1234567890abcdef12345678",
            owner_address: "0xowner",
            usdc: 4.5,
            available: 4.25,
            sats: 1200,
            btc: 0.000012,
          }),
      };
    };

    const store = createX402Store({
      dataDir: dir,
      walletKey: "",
      fetchImpl: fetchStub,
      now: () => clock,
    });

    // Unconfigured: no network call
    const st0 = await store.getWalletStatus();
    assert.equal(st0.configured, false);
    assert.equal(calls.length, 0);
    assert.equal(st0.spend.dailyCapUsd, 2.0);
    assert.equal(st0.spend.maxCallUsd, 0.25);

    // Step 1 connect
    const step1 = await store.connectWallet();
    assert.equal(step1.status, "connect_required");
    assert.equal(step1.request_id, "req_abc123");
    assert.equal(step1.approval_url, "https://wallet.paymentrequired.com/approve/req_abc123");
    assert.equal("wallet_key" in step1, false);

    // Step 2 confirm -> persists 0600 secret & never returns raw key
    const step2 = await store.connectWallet({ requestId: "req_abc123" });
    assert.equal(step2.ok, true);
    assert.equal(step2.status, "done");
    assert.equal(step2.address, "0x1234567890abcdef1234567890abcdef12345678");
    assert.equal(step2.usdc, 4.5);
    assert.equal("wallet_key" in step2, false, "raw wallet_key must never be returned");
    assert.equal(readFileSync(store.walletKeyPath, "utf8").trim(), "npw1_super_secret_test_key");
    assert.equal(statSync(store.walletKeyPath).mode & 0o777, 0o600);

    // Now configured: calls /v1/balance with Bearer key and caches 30s
    const st1 = await store.getWalletStatus();
    assert.equal(st1.configured, true);
    assert.equal(st1.usdc, 4.5);
    assert.equal(st1.available, 4.25);
    assert.equal(st1.sats, 1200);
    assert.equal(calls.at(-1).auth, "Bearer npw1_super_secret_test_key");
    const countAfterFirst = calls.length;

    // Within 30s -> cache hit
    clock += 10_000;
    const st2 = await store.getWalletStatus();
    assert.equal(st2.usdc, 4.5);
    assert.equal(calls.length, countAfterFirst);

    // refresh: true -> bypasses cache
    await store.getWalletStatus({ refresh: true });
    assert.equal(calls.length, countAfterFirst + 1);

    // After 30s -> cache expires
    clock += 31_000;
    await store.getWalletStatus();
    assert.equal(calls.length, countAfterFirst + 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. callTool x402: cap enforcement, dryRun, spend ledger, wallet cache invalidation, and 16KB truncation", async () => {
  const dir = makeTempDir();
  try {
    let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
    const payCalls = [];
    let balanceHits = 0;
    const hugeText = "A".repeat(MAX_RESPONSE_BYTES + 5000);

    const fetchStub = async (url, init) => {
      if (url.endsWith("/v1/balance")) {
        balanceHits += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ address: "0xabc", usdc: 10 }) };
      }
      if (url.endsWith("/v1/pay")) {
        const body = JSON.parse(init.body);
        payCalls.push(body);
        if (body.body?.huge) {
          return { ok: true, status: 200, text: async () => hugeText };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ paid_usd: body.dry_run ? 0 : 0.08, ai_score: 0.99 }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const store = createX402Store({
      dataDir: dir,
      walletKey: "npw1_test",
      maxCallUsd: 0.2,
      dailyCapUsd: 0.15,
      fetchImpl: fetchStub,
      now: () => clock,
    });

    await store.save(X402_PRESETS.pangram);
    await store.getWalletStatus();
    assert.equal(balanceHits, 1);

    // dryRun records zero spend and passes dry_run: true
    const dry = await store.callTool({ slug: "pangram", body: { text: "hello" }, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.paidUsd, 0);
    assert.equal(payCalls[0].dry_run, true);
    assert.equal(payCalls[0].max_amount, "0.1");
    assert.equal((await store.getSpend()).usd, 0);

    // Real paid call records spend & invalidates wallet cache
    const res1 = await store.callTool({ slug: "pangram", body: { text: "detect me" }, maxPriceUsd: 0.09, caller: "lead" });
    assert.equal(res1.ok, true);
    assert.equal(res1.paidUsd, 0.08);
    assert.equal(res1.effectiveCapUsd, 0.09);
    assert.equal(payCalls[1].max_amount, "0.09");
    assert.equal((await store.getSpend()).usd, 0.08);
    assert.equal((await store.getSpend()).remainingUsd, 0.07);

    // Wallet cache was invalidated by spend
    await store.getWalletStatus();
    assert.equal(balanceHits, 2);

    // Second paid call is automatically capped to remaining daily budget ($0.07)
    const res2 = await store.callTool({ slug: "pangram", body: { text: "second" } });
    assert.equal(payCalls[2].max_amount, "0.07");
    assert.equal(res2.effectiveCapUsd, 0.07);
    assert.equal((await store.getSpend()).usd, 0.16);
    assert.equal((await store.getSpend()).remainingUsd, 0);

    // Third paid call blocked because daily cap exhausted
    await assert.rejects(
      () => store.callTool({ slug: "pangram", body: { text: "third" } }),
      /Daily x402 spend cap .* exhausted/,
    );

    // Next UTC day resets spend ledger
    clock += 24 * 3600 * 1000;
    assert.equal((await store.getSpend()).usd, 0);

    // Truncates responses > 16KB
    const big = await store.callTool({ slug: "pangram", body: { huge: true } });
    assert.equal(big.truncated, true);
    assert.ok(Buffer.byteLength(big.data, "utf8") <= MAX_RESPONSE_BYTES);

    // Path traversal rejected
    await assert.rejects(() => store.callTool({ slug: "pangram", path: "../evil" }), /'\.\.'/);
    await assert.rejects(() => store.callTool({ slug: "pangram", path: "https://evil.com/x" }), /relative/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. callTool treg: free catalog GET, routed paid call with X-Treg-Cost-Micro ledger, and missing token rejection", async () => {
  const dir = makeTempDir();
  try {
    const reqs = [];
    const fetchStub = async (url, init) => {
      reqs.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.includes("/catalog/")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify({ tools: ["weather/v1"] }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "X-Treg-Cost-Micro": "25000" }), // $0.025
        text: async () => JSON.stringify({ tempC: 21 }),
      };
    };

    const storeNoToken = createX402Store({ dataDir: dir, tregToken: "", fetchImpl: fetchStub });
    await storeNoToken.save(X402_PRESETS.treg);
    await assert.rejects(() => storeNoToken.callTool({ slug: "treg", path: "catalog/list" }), /TREG_TOKEN/);

    const store = createX402Store({ dataDir: dir, tregToken: "treg_tok_123", fetchImpl: fetchStub });

    // Free catalog GET
    const cat = await store.callTool({ slug: "treg", path: "catalog/list", query: { q: "weather" } });
    assert.equal(cat.ok, true);
    assert.equal(cat.paidUsd, 0);
    assert.equal(reqs[0].method, "GET");
    assert.equal(reqs[0].url, "https://treg.to/catalog/list?q=weather");
    assert.equal(reqs[0].headers["X-Treg-Token"], "treg_tok_123");
    assert.equal((await store.getSpend()).usd, 0);

    // Paid routed call
    const paid = await store.callTool({ slug: "treg", path: "weather/v1", body: { city: "Berlin" } });
    assert.equal(paid.ok, true);
    assert.equal(paid.paidUsd, 0.025);
    assert.equal(reqs[1].method, "POST");
    assert.equal(reqs[1].url, "https://treg.to/call/weather/v1");
    assert.equal(reqs[1].headers["X-Treg-Token"], "treg_tok_123");
    assert.equal(reqs[1].headers["X-Treg-Route-Max-Cost"], "0.1");
    assert.equal(reqs[1].headers["X-Treg-Route-Waterfall"], "0");
    assert.equal((await store.getSpend()).usd, 0.025);
    assert.equal((await store.getSpend()).calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. Daemon integration: x402-spend-guard registered, zero-byte empty index, and CRUD methods exposed", async () => {
  const { openSwarmDaemon } = await import("../src/daemon.mjs");
  const dir = makeTempDir("x402-daemon-");
  const ws = join(dir, "ws");
  let daemon = null;
  try {
    daemon = await openSwarmDaemon({
      dataDir: dir,
      workspaceDir: ws,
      x402: { walletKey: "", tregToken: "" },
    });
    const hooks = daemon.listHooks();
    const guard = hooks.find((h) => h.id === "x402-spend-guard");
    assert.ok(guard, "x402-spend-guard must be registered in daemon");
    assert.equal(guard.priority, 55);

    // Wallet unconfigured by default
    const st = await daemon.getWalletStatus();
    assert.equal(st.configured, false);

    // Tool CRUD via daemon API
    assert.deepEqual(await daemon.listX402Tools(), []);
    const saved = await daemon.saveX402Tool(X402_PRESETS.vault);
    assert.equal(saved.slug, "vault");
    const toggled = await daemon.toggleX402Tool("vault", false);
    assert.equal(toggled.enabled, false);
    const del = await daemon.deleteX402Tool("vault");
    assert.deepEqual(del, { ok: true, slug: "vault" });
  } finally {
    if (daemon) await daemon.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
