/**
 * x402.mjs — Agent Wallet (`wallet.paymentrequired.com`) + Connected x402 / treg.to Tools store.
 *
 * Stdlib-only Node 22 ESM. Atomic `0o600` persistence for `<dataDir>/x402-tools.json` and
 * `<dataDir>/wallet-key.secret`. Strict HTTPS/SSRF validation, per-call and daily USD spend
 * caps, and zero-byte prompt index when no enabled tools exist.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";

export const X402_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const X402_METHODS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export const X402_PROTOCOLS = Object.freeze(["x402", "treg"]);
export const MAX_X402_NAME = 80;
export const MAX_X402_DESCRIPTION = 180;
export const DEFAULT_WALLET_URL = "https://wallet.paymentrequired.com";
export const DEFAULT_TREG_URL = "https://treg.to";
export const DEFAULT_MAX_CALL_USD = 0.25;
export const DEFAULT_DAILY_CAP_USD = 2.0;
export const WALLET_CACHE_TTL_MS = 30_000;
export const CALL_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 16_384;

export const X402_PRESETS = Object.freeze({
  slop: Object.freeze({
    slug: "slop",
    name: "Slop AI Detector",
    url: "https://slop.paymentrequired.com/v1/detect",
    method: "POST",
    protocol: "x402",
    description: "Detect AI-generated text via slop.paymentrequired.com x402 API",
    maxPriceUsd: 0.1,
    enabled: true,
  }),
  vault: Object.freeze({
    slug: "vault",
    name: "PaymentRequired Vault",
    url: "https://vault.paymentrequired.com/vault/list",
    method: "POST",
    protocol: "x402",
    description: "Access PaymentRequired Vault endpoints via x402",
    maxPriceUsd: 0.01,
    enabled: true,
  }),
  treg: Object.freeze({
    slug: "treg",
    name: "treg.to Tool Catalog",
    url: "https://treg.to",
    method: "POST",
    protocol: "treg",
    description: "Browse treg.to catalog (free GET) and call routed paid tools",
    maxPriceUsd: 0.1,
    enabled: true,
  }),
});

export function x402Slugify(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1_000_000) / 1_000_000;
}

function utcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function isPrivateIPv4Octets(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateIPv4(ip) {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return isPrivateIPv4Octets(parts[0], parts[1], parts[2]);
}

function expandIPv6(ip) {
  const clean = ip.toLowerCase().split("%")[0];
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  // Handle embedded IPv4 in last group (e.g. ::ffff:127.0.0.1)
  const expandTail = (arr) => {
    if (!arr.length) return arr;
    const last = arr[arr.length - 1];
    if (last.includes(".")) {
      const oct = last.split(".").map((n) => Number(n));
      if (oct.length !== 4 || oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
      return [
        ...arr.slice(0, -1),
        ((oct[0] << 8) | oct[1]).toString(16),
        ((oct[2] << 8) | oct[3]).toString(16),
      ];
    }
    return arr;
  };
  const l = expandTail(left);
  const r = expandTail(right);
  if (!l || !r) return null;
  const missing = halves.length === 2 ? 8 - (l.length + r.length) : 0;
  if (missing < 0 || (halves.length === 1 && l.length !== 8)) return null;
  const full = [...l, ...Array(missing).fill("0"), ...r];
  if (full.length !== 8) return null;
  const nums = full.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1));
  if (nums.some((n) => n < 0)) return null;
  return nums;
}

function isPrivateIPv6(ip) {
  const nums = expandIPv6(ip);
  if (!nums) return true;
  const allZeroPrefix = nums.slice(0, 7).every((n) => n === 0);
  if (allZeroPrefix && (nums[7] === 0 || nums[7] === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (nums.slice(0, 5).every((n) => n === 0) && (nums[5] === 0xffff || nums[5] === 0)) {
    const a = (nums[6] >> 8) & 0xff;
    const b = nums[6] & 0xff;
    const c = (nums[7] >> 8) & 0xff;
    if (isPrivateIPv4Octets(a, b, c)) return true;
  }
  const first = nums[0];
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // Site-local fec0::/10
  if ((first & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  if (first === 0x2001 && nums[1] === 0x0db8) return true; // Documentation
  return false;
}

export function assertSafeHttpsUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) throw new Error("url is required");
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("url must be a valid https URL");
  }
  if (u.protocol !== "https:") {
    throw new Error("url must use https:");
  }
  if (u.username || u.password) {
    throw new Error("url must not contain credentials");
  }
  const rawHost = u.hostname.toLowerCase().replace(/\.+$/, "");
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!host) throw new Error("url hostname is required");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new Error("url hostname is not allowed (localhost/private)");
  }
  const ipVer = isIP(host);
  if (ipVer === 4 && isPrivateIPv4(host)) {
    throw new Error("url IP address is not allowed (private/link-local)");
  }
  if (ipVer === 6 && isPrivateIPv6(host)) {
    throw new Error("url IPv6 address is not allowed (private/link-local)");
  }
  return u.toString();
}

export function validateRelativePath(path) {
  if (path === undefined || path === null || path === "") return "";
  if (typeof path !== "string") throw new Error("path must be a string");
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) throw new Error("path contains invalid characters");
  if (trimmed.includes("://") || trimmed.startsWith("//") || trimmed.startsWith("@")) {
    throw new Error("path must be relative without protocol or host override");
  }
  const decoded = (() => {
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  })();
  if (/(^|\/)\.\.(\/|$)/.test(trimmed) || /(^|\/)\.\.(\/|$)/.test(decoded) || trimmed.includes("..") || decoded.includes("..")) {
    throw new Error("path must not contain '..'");
  }
  return trimmed;
}

export function validateX402ToolInput(raw, { globalMaxCallUsd = DEFAULT_MAX_CALL_USD } = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const protocol = input.protocol === undefined || input.protocol === "" ? "x402" : String(input.protocol).trim().toLowerCase();
  if (!X402_PROTOCOLS.includes(protocol)) {
    throw new Error(`protocol must be one of: ${X402_PROTOCOLS.join(", ")}`);
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new Error("name is required");
  if (name.length > MAX_X402_NAME) throw new Error(`name must be at most ${MAX_X402_NAME} characters`);

  let slug;
  if (input.slug === undefined || input.slug === null || String(input.slug).trim() === "") {
    slug = x402Slugify(name);
    if (!X402_SLUG_RE.test(slug)) throw new Error("could not derive a valid slug from name");
  } else {
    slug = String(input.slug).trim().toLowerCase();
    if (!X402_SLUG_RE.test(slug)) throw new Error(`invalid slug: ${slug}`);
  }

  const rawUrl =
    input.url === undefined || input.url === null || String(input.url).trim() === ""
      ? protocol === "treg"
        ? DEFAULT_TREG_URL
        : ""
      : String(input.url).trim();
  const url = assertSafeHttpsUrl(rawUrl);

  const method = input.method === undefined || input.method === "" ? "POST" : String(input.method).trim().toUpperCase();
  if (!X402_METHODS.includes(method)) {
    throw new Error(`method must be one of: ${X402_METHODS.join(", ")}`);
  }

  const description =
    typeof input.description === "string" ? input.description.replace(/\s+/g, " ").trim() : "";
  if (description.length > MAX_X402_DESCRIPTION) {
    throw new Error(`description must be at most ${MAX_X402_DESCRIPTION} characters`);
  }

  const maxCap = Number.isFinite(Number(globalMaxCallUsd)) && Number(globalMaxCallUsd) >= 0
    ? Number(globalMaxCallUsd)
    : DEFAULT_MAX_CALL_USD;
  const rawPrice =
    input.maxPriceUsd === undefined || input.maxPriceUsd === null || input.maxPriceUsd === ""
      ? Math.min(0.1, maxCap)
      : Number(input.maxPriceUsd);
  if (!Number.isFinite(rawPrice) || rawPrice < 0 || rawPrice > maxCap) {
    throw new Error(`maxPriceUsd must be between 0 and ${maxCap}`);
  }

  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  return {
    slug,
    name,
    url,
    method,
    protocol,
    description,
    maxPriceUsd: roundUsd(rawPrice),
    enabled,
  };
}

/**
 * Compact 1-line-per-tool pointer block (<= 1000 chars).
 * Returns "" (0 bytes) when there are no enabled tools.
 */
export function formatX402ToolIndex(tools, { maxTools = 16, maxChars = 1000 } = {}) {
  const list = (Array.isArray(tools) ? tools : []).filter(
    (t) => t && t.enabled !== false && X402_SLUG_RE.test(String(t.slug || "")),
  );
  if (!list.length) return "";
  const header = "\n\n--- CONNECTED PAID TOOLS (call `x402_call(slug, ...)` only when needed) ---";
  const lines = [];
  for (const t of list.slice(0, Math.max(1, maxTools))) {
    const desc = String(t.description || "").replace(/\s+/g, " ").trim();
    const proto = t.protocol === "treg" ? "treg" : "x402";
    const cap = Number.isFinite(Number(t.maxPriceUsd)) ? `$${Number(t.maxPriceUsd).toFixed(2)}` : "$0.00";
    lines.push(desc ? `- ${t.slug} [${proto}, cap ${cap}]: ${desc}` : `- ${t.slug} [${proto}, cap ${cap}]`);
  }
  let block = `${header}\n${lines.join("\n")}`;
  if (block.length > maxChars) {
    block = `${block.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  }
  return block;
}

async function writeAtomic0600(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, filePath);
}

function truncateResponse(rawText, maxBytes = MAX_RESPONSE_BYTES) {
  const buf = Buffer.from(String(rawText ?? ""), "utf8");
  const truncated = buf.length > maxBytes;
  const text = truncated ? buf.subarray(0, maxBytes).toString("utf8") : String(rawText ?? "");
  if (!truncated) {
    try {
      return { data: JSON.parse(text), truncated: false };
    } catch {
      return { data: text, truncated: false };
    }
  }
  return { data: text, truncated: true };
}

function parseNumberOrNull(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function extractPaidUsd(obj) {
  if (!obj || typeof obj !== "object") return 0;
  for (const k of ["paid_usd", "amount_usd", "cost_usd", "paid", "amount", "cost"]) {
    const n = parseNumberOrNull(obj[k]);
    if (n !== null && n > 0) return roundUsd(n);
  }
  return 0;
}

function sortTools(list) {
  return [...list].sort(
    (a, b) => (a.name || a.slug).localeCompare(b.name || b.slug) || a.slug.localeCompare(b.slug),
  );
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = CALL_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createX402Store({
  dataDir,
  walletUrl = process.env.PR_WALLET_URL || DEFAULT_WALLET_URL,
  walletKey,
  maxCallUsd = process.env.X402_MAX_CALL_USD !== undefined ? Number(process.env.X402_MAX_CALL_USD) : DEFAULT_MAX_CALL_USD,
  dailyCapUsd = process.env.X402_DAILY_CAP_USD !== undefined ? Number(process.env.X402_DAILY_CAP_USD) : DEFAULT_DAILY_CAP_USD,
  tregToken,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  if (!dataDir) throw new Error("createX402Store requires dataDir");
  const storePath = join(dataDir, "x402-tools.json");
  const walletKeyPath = join(dataDir, "wallet-key.secret");
  const baseWalletUrl = String(walletUrl || DEFAULT_WALLET_URL).replace(/\/+$/, "");
  const globalMaxCallUsd =
    Number.isFinite(Number(maxCallUsd)) && Number(maxCallUsd) >= 0 ? roundUsd(Number(maxCallUsd)) : DEFAULT_MAX_CALL_USD;
  const globalDailyCapUsd =
    Number.isFinite(Number(dailyCapUsd)) && Number(dailyCapUsd) >= 0 ? roundUsd(Number(dailyCapUsd)) : DEFAULT_DAILY_CAP_USD;

  let version = 0;
  let walletCache = null; // { at, data }
  let persistedKeyMem = null;

  async function resolveWalletKey() {
    if (typeof walletKey === "string" && walletKey.trim()) return walletKey.trim();
    if (walletKey === undefined && process.env.PR_WALLET_KEY && process.env.PR_WALLET_KEY.trim()) {
      return process.env.PR_WALLET_KEY.trim();
    }
    if (persistedKeyMem) return persistedKeyMem;
    try {
      const raw = (await readFile(walletKeyPath, "utf8")).trim();
      if (raw) {
        persistedKeyMem = raw;
        return raw;
      }
    } catch {}
    return "";
  }

  function resolveTregToken() {
    if (typeof tregToken === "string") return tregToken.trim();
    return String(process.env.TREG_TOKEN || "").trim();
  }

  async function readState() {
    const today = utcDay(now());
    try {
      const raw = await readFile(storePath, "utf8");
      const parsed = JSON.parse(raw);
      const tools = Array.isArray(parsed?.tools) ? parsed.tools : [];
      const sp = parsed?.spend && parsed.spend.day === today
        ? { day: today, usd: roundUsd(parsed.spend.usd || 0), calls: Number(parsed.spend.calls) || 0 }
        : { day: today, usd: 0, calls: 0 };
      return { version: 1, tools, spend: sp };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { version: 1, tools: [], spend: { day: today, usd: 0, calls: 0 } };
      }
      throw err;
    }
  }

  async function writeState(state) {
    await writeAtomic0600(storePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  function formatSpend(sp) {
    const usd = roundUsd(sp?.usd || 0);
    const remainingUsd = roundUsd(Math.max(0, globalDailyCapUsd - usd));
    return {
      day: sp?.day || utcDay(now()),
      usd,
      dailyCapUsd: globalDailyCapUsd,
      maxCallUsd: globalMaxCallUsd,
      calls: Number(sp?.calls) || 0,
      remainingUsd,
    };
  }

  async function recordSpend(paidUsd) {
    const amount = roundUsd(paidUsd);
    if (!(amount > 0)) return;
    const state = await readState();
    state.spend.usd = roundUsd((state.spend.usd || 0) + amount);
    state.spend.calls = (Number(state.spend.calls) || 0) + 1;
    await writeState(state);
    walletCache = null;
  }

  return {
    storePath,
    walletKeyPath,
    getVersion() {
      return version;
    },

    async getSpend() {
      const state = await readState();
      return formatSpend(state.spend);
    },

    async list() {
      const state = await readState();
      return sortTools(state.tools);
    },

    async listEnabled() {
      const state = await readState();
      return sortTools(state.tools.filter((t) => t && t.enabled !== false));
    },

    async get(slug) {
      const clean = String(slug || "").trim().toLowerCase();
      if (!X402_SLUG_RE.test(clean)) return null;
      const state = await readState();
      return state.tools.find((t) => t && t.slug === clean) || null;
    },

    async save(raw) {
      const tool = validateX402ToolInput(raw, { globalMaxCallUsd });
      const state = await readState();
      const idx = state.tools.findIndex((t) => t && t.slug === tool.slug);
      const saved = {
        ...tool,
        updatedAt: new Date(now()).toISOString(),
      };
      if (idx >= 0) state.tools[idx] = saved;
      else state.tools.push(saved);
      await writeState(state);
      version += 1;
      return saved;
    },

    async setEnabled(slug, enabled) {
      const clean = String(slug || "").trim().toLowerCase();
      if (!X402_SLUG_RE.test(clean)) throw new Error(`invalid slug: ${slug}`);
      const state = await readState();
      const idx = state.tools.findIndex((t) => t && t.slug === clean);
      if (idx < 0) throw new Error(`Unknown x402 tool: ${clean}`);
      state.tools[idx] = {
        ...state.tools[idx],
        enabled: Boolean(enabled),
        updatedAt: new Date(now()).toISOString(),
      };
      await writeState(state);
      version += 1;
      return state.tools[idx];
    },

    async remove(slug) {
      const clean = String(slug || "").trim().toLowerCase();
      if (!X402_SLUG_RE.test(clean)) throw new Error(`invalid slug: ${slug}`);
      const state = await readState();
      const idx = state.tools.findIndex((t) => t && t.slug === clean);
      if (idx < 0) throw new Error(`Unknown x402 tool: ${clean}`);
      state.tools.splice(idx, 1);
      await writeState(state);
      version += 1;
      return { ok: true, slug: clean };
    },

    async getWalletStatus({ refresh = false } = {}) {
      const spend = await this.getSpend();
      const key = await resolveWalletKey();
      if (!key) {
        return {
          configured: false,
          address: null,
          ownerAddress: null,
          usdc: null,
          available: null,
          sats: null,
          btc: null,
          spend,
          updatedAt: null,
        };
      }
      const ts = now();
      if (!refresh && walletCache && ts - walletCache.at < WALLET_CACHE_TTL_MS) {
        return { ...walletCache.data, spend };
      }
      try {
        const res = await fetchWithTimeout(fetchImpl, `${baseWalletUrl}/v1/balance`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        const rawText = await res.text();
        let data = {};
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          data = {};
        }
        if (!res.ok) {
          const errMsg = data?.error || data?.message || `Wallet HTTP ${res.status}`;
          return {
            configured: true,
            address: walletCache?.data?.address ?? null,
            ownerAddress: walletCache?.data?.ownerAddress ?? null,
            usdc: walletCache?.data?.usdc ?? null,
            available: walletCache?.data?.available ?? null,
            sats: walletCache?.data?.sats ?? null,
            btc: walletCache?.data?.btc ?? null,
            spend,
            updatedAt: walletCache?.data?.updatedAt ?? null,
            error: String(errMsg),
          };
        }
        const usdc = parseNumberOrNull(data.usdc ?? data.balance_usdc ?? data.balance);
        const available = parseNumberOrNull(data.available ?? data.available_usdc ?? usdc);
        const sats = parseNumberOrNull(data.sats ?? data.balance_sats);
        const btc = parseNumberOrNull(data.btc ?? data.balance_btc);
        const out = {
          configured: true,
          address: data.address || data.wallet_address || null,
          ownerAddress: data.ownerAddress || data.owner_address || null,
          usdc,
          available,
          sats,
          btc,
          updatedAt: new Date(ts).toISOString(),
        };
        walletCache = { at: ts, data: out };
        return { ...out, spend };
      } catch (err) {
        return {
          configured: true,
          address: walletCache?.data?.address ?? null,
          ownerAddress: walletCache?.data?.ownerAddress ?? null,
          usdc: walletCache?.data?.usdc ?? null,
          available: walletCache?.data?.available ?? null,
          sats: walletCache?.data?.sats ?? null,
          btc: walletCache?.data?.btc ?? null,
          spend,
          updatedAt: walletCache?.data?.updatedAt ?? null,
          error: err?.message || String(err),
        };
      }
    },

    async connectWallet({ requestId } = {}) {
      const reqId = typeof requestId === "string" ? requestId.trim() : "";
      const payload = reqId ? { request_id: reqId } : {};
      const res = await fetchWithTimeout(fetchImpl, `${baseWalletUrl}/v1/balance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const rawText = await res.text();
      let data = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = {};
      }
      if (!res.ok) {
        throw new Error(String(data?.error || data?.message || `Wallet connect HTTP ${res.status}`));
      }
      if (data.status === "done" && typeof data.wallet_key === "string" && data.wallet_key.trim()) {
        const cleanKey = data.wallet_key.trim();
        await writeAtomic0600(walletKeyPath, `${cleanKey}\n`);
        persistedKeyMem = cleanKey;
        walletCache = null;
        return {
          ok: true,
          status: "done",
          address: data.address || data.wallet_address || null,
          usdc: parseNumberOrNull(data.usdc ?? data.balance_usdc ?? data.balance),
        };
      }
      // Step 1 (`connect_required`) or still-pending step 2: explicitly never return `wallet_key`.
      return {
        ok: true,
        status: String(data.status || (reqId ? "pending" : "connect_required")),
        request_id: data.request_id || reqId || null,
        approval_url: typeof data.approval_url === "string" ? data.approval_url : null,
      };
    },

    async callTool({ slug, path, query, body, maxPriceUsd, dryRun = false, caller = "" } = {}) {
      const cleanSlug = String(slug || "").trim().toLowerCase();
      if (!X402_SLUG_RE.test(cleanSlug)) throw new Error(`Invalid tool slug: ${slug}`);
      const tool = await this.get(cleanSlug);
      if (!tool) throw new Error(`Unknown x402 tool: ${cleanSlug}`);
      if (tool.enabled === false) throw new Error(`x402 tool '${cleanSlug}' is disabled`);

      const relPath = validateRelativePath(path);
      const base = new URL(tool.url);
      let resolved;
      if (tool.protocol === "treg") {
        const cleanRel = relPath.replace(/^\/+/, "");
        const isCatalog = cleanRel === "catalog" || cleanRel.startsWith("catalog/");
        if (isCatalog) {
          resolved = new URL(`/${cleanRel}`, base.origin);
        } else if (cleanRel) {
          resolved = new URL(`/call/${cleanRel}`, base.origin);
        } else {
          resolved = new URL(tool.url);
        }
      } else if (relPath) {
        resolved = new URL(relPath, base);
      } else {
        resolved = new URL(tool.url);
      }
      if (resolved.origin !== base.origin || resolved.protocol !== "https:") {
        throw new Error("Resolved URL must stay on the registered HTTPS origin");
      }
      if (query && typeof query === "object" && !Array.isArray(query)) {
        for (const [k, v] of Object.entries(query)) {
          if (v !== undefined && v !== null) resolved.searchParams.set(String(k), String(v));
        }
      } else if (typeof query === "string" && query.trim()) {
        const extra = new URLSearchParams(query.replace(/^\?/, ""));
        for (const [k, v] of extra.entries()) resolved.searchParams.append(k, v);
      }
      const targetUrl = resolved.toString();

      const spend = await this.getSpend();
      let requestedCap = tool.maxPriceUsd;
      if (maxPriceUsd !== undefined && maxPriceUsd !== null && maxPriceUsd !== "") {
        const n = Number(maxPriceUsd);
        if (!Number.isFinite(n) || n < 0) throw new Error("maxPriceUsd must be a non-negative number");
        requestedCap = n;
      }
      const dailyRemainingUsd = spend.remainingUsd;
      const effectiveCap = roundUsd(Math.min(tool.maxPriceUsd, requestedCap, globalMaxCallUsd, dailyRemainingUsd));

      const isTregCatalog =
        tool.protocol === "treg" &&
        (relPath.replace(/^\/+/, "") === "catalog" || relPath.replace(/^\/+/, "").startsWith("catalog/"));

      if (!dryRun && !isTregCatalog && tool.maxPriceUsd > 0 && dailyRemainingUsd <= 0) {
        throw new Error(`Daily x402 spend cap ($${globalDailyCapUsd.toFixed(2)}) exhausted`);
      }

      if (tool.protocol === "treg") {
        const token = resolveTregToken();
        if (!token) throw new Error("TREG_TOKEN is not configured");
        if (isTregCatalog) {
          const res = await fetchWithTimeout(fetchImpl, targetUrl, {
            method: "GET",
            headers: { "X-Treg-Token": token },
          });
          const rawText = await res.text();
          const { data, truncated } = truncateResponse(rawText);
          return {
            ok: res.ok,
            status: res.status,
            slug: tool.slug,
            protocol: "treg",
            url: targetUrl,
            method: "GET",
            dryRun: Boolean(dryRun),
            effectiveCapUsd: 0,
            paidUsd: 0,
            truncated,
            caller: caller || undefined,
            spend,
            data,
          };
        }
        if (dryRun) {
          return {
            ok: true,
            status: 200,
            slug: tool.slug,
            protocol: "treg",
            url: targetUrl,
            method: tool.method,
            dryRun: true,
            effectiveCapUsd: effectiveCap,
            paidUsd: 0,
            truncated: false,
            caller: caller || undefined,
            spend,
            data: { dryRun: true, targetUrl, method: tool.method, maxCostUsd: effectiveCap },
          };
        }
        const headers = {
          "X-Treg-Token": token,
          "X-Treg-Route-Max-Cost": String(effectiveCap),
          "X-Treg-Route-Waterfall": "0",
        };
        const hasBody = body !== undefined && tool.method !== "GET";
        if (hasBody) headers["Content-Type"] = "application/json";
        const res = await fetchWithTimeout(fetchImpl, targetUrl, {
          method: tool.method,
          headers,
          ...(hasBody ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
        });
        const costMicro = parseNumberOrNull(res.headers?.get?.("x-treg-cost-micro")) || 0;
        const paidUsd = costMicro > 0 ? roundUsd(costMicro / 1_000_000) : 0;
        if (paidUsd > 0) await recordSpend(paidUsd);
        const rawText = await res.text();
        const { data, truncated } = truncateResponse(rawText);
        return {
          ok: res.ok,
          status: res.status,
          slug: tool.slug,
          protocol: "treg",
          url: targetUrl,
          method: tool.method,
          dryRun: false,
          effectiveCapUsd: effectiveCap,
          paidUsd,
          truncated,
          caller: caller || undefined,
          spend: await this.getSpend(),
          data,
        };
      }

      // protocol === "x402"
      const key = await resolveWalletKey();
      if (!key) throw new Error("Nuri Wallet is not configured (connect wallet or set PR_WALLET_KEY)");
      const requestId = randomUUID();
      const payPayload = {
        to: targetUrl,
        method: tool.method,
        ...(body !== undefined ? { body } : {}),
        max_amount: String(effectiveCap),
        request_id: requestId,
        dry_run: Boolean(dryRun),
      };
      const res = await fetchWithTimeout(fetchImpl, `${baseWalletUrl}/v1/pay`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payPayload),
      });
      const rawText = await res.text();
      let parsedForCost = null;
      try {
        parsedForCost = rawText ? JSON.parse(rawText) : null;
      } catch {}
      const paidUsd = !dryRun ? extractPaidUsd(parsedForCost) : 0;
      if (!dryRun && paidUsd > 0) await recordSpend(paidUsd);
      const { data, truncated } = truncateResponse(rawText);
      return {
        ok: res.ok,
        status: res.status,
        slug: tool.slug,
        protocol: "x402",
        url: targetUrl,
        method: tool.method,
        dryRun: Boolean(dryRun),
        requestId,
        effectiveCapUsd: effectiveCap,
        paidUsd,
        truncated,
        caller: caller || undefined,
        spend: await this.getSpend(),
        data,
      };
    },
  };
}
