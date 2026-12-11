import { createHash } from "node:crypto";
import { defineTool } from "@earendil-works/pi-durable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const MCP_CLIENT_NAME = "pi-mcp-client";
export const MCP_CLIENT_VERSION = "1.0.0";
export const DEFAULT_MAX_OUTPUT_CHARS = 32_768;
export const MAX_TOOL_NAME_LENGTH = 64;
export const MAX_TOOL_LIST_PAGES = 100;

const NAME_SEPARATOR = "__";
const TRUNCATION_MARKER = "\n...[output truncated]";

function conciseError(error) {
  const text = String(error?.message || error || "Unknown error").replace(/\s+/g, " ").trim();
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function slug(value, fallback) {
  const text = String(value)
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return text || fallback;
}

function nameDigest(serverId, remoteName) {
  return createHash("sha256").update(`${serverId}\0${remoteName}`).digest("hex").slice(0, 8);
}

function baseToolName(serverId, remoteName) {
  const base = `${slug(serverId, "server")}${NAME_SEPARATOR}${slug(remoteName, "tool")}`;
  if (base.length <= MAX_TOOL_NAME_LENGTH) return base;
  const suffix = `-${nameDigest(serverId, remoteName)}`;
  return `${base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
}

function collisionToolName(serverId, remoteName, attempt) {
  const base = `${slug(serverId, "server")}${NAME_SEPARATOR}${slug(remoteName, "tool")}`;
  const suffix = `-${nameDigest(serverId, remoteName)}${attempt > 1 ? `-${attempt}` : ""}`;
  return `${base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
}

function normalizeHeaders(headers) {
  if (headers === undefined) return undefined;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("MCP server headers must be an object");
  }
  const normalized = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (!name.trim() || /[\r\n]/.test(name) || /[\r\n]/.test(text)) {
      throw new Error("MCP server headers must not be empty or contain newlines");
    }
    normalized[name] = text;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function stringArgs(value, field) {
  if (!Array.isArray(value)) throw new Error(`MCP stdio server ${field} must be an array`);
  return value.map(String);
}

function stringEnv(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MCP stdio server env must be an object");
  }
  const env = {};
  for (const [name, item] of Object.entries(value)) {
    if (item !== undefined && item !== null) env[String(name)] = String(item);
  }
  return env;
}

/**
 * Builds the SDK transport for one configured server. HTTP servers use
 * `StreamableHTTPClientTransport`; stdio servers spawn with `StdioClientTransport`.
 */
export function createMcpTransport(server = {}) {
  if (!server || typeof server !== "object" || Array.isArray(server)) {
    throw new Error("MCP server configuration must be an object");
  }
  const hasUrl = typeof server.url === "string" && server.url.trim().length > 0;
  const hasCommand = typeof server.command === "string" && server.command.trim().length > 0;
  if (hasUrl === hasCommand) {
    throw new Error(
      hasUrl
        ? "MCP server must define either url or command, not both"
        : "MCP server must define a url (HTTP) or command (stdio)",
    );
  }

  if (hasUrl) {
    let url;
    try {
      url = new URL(server.url);
    } catch {
      throw new Error("MCP server url is invalid");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("MCP server url must use http or https");
    }
    const headers = normalizeHeaders(server.headers);
    return new StreamableHTTPClientTransport(url, headers ? { requestInit: { headers } } : undefined);
  }

  const params = { command: server.command, stderr: "ignore" };
  if (server.args !== undefined) params.args = stringArgs(server.args, "args");
  if (server.env !== undefined) params.env = { ...getDefaultEnvironment(), ...stringEnv(server.env) };
  if (server.cwd !== undefined) {
    if (typeof server.cwd !== "string" || !server.cwd.trim()) {
      throw new Error("MCP stdio server cwd must be a non-empty string");
    }
    params.cwd = server.cwd;
  }
  return new StdioClientTransport(params);
}

async function listAllTools(client, maxPages) {
  const tools = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await client.listTools(cursor ? { cursor } : undefined);
    if (Array.isArray(result?.tools)) tools.push(...result.tools);
    cursor = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;
    if (!cursor) return tools;
  }
  throw new Error(`MCP tools/list exceeded ${maxPages} pages`);
}

function boundText(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (TRUNCATION_MARKER.length >= maxChars) return TRUNCATION_MARKER.slice(0, maxChars);
  return `${text.slice(0, maxChars - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}

function renderResult(result, maxChars) {
  const parts = [];
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    switch (block?.type) {
      case "text":
        if (typeof block.text === "string") parts.push(block.text);
        break;
      case "image":
        parts.push(`[image ${block.mimeType || "unknown"}]`);
        break;
      case "audio":
        parts.push(`[audio ${block.mimeType || "unknown"}]`);
        break;
      case "resource":
        parts.push(
          typeof block.resource?.text === "string"
            ? block.resource.text
            : `[resource ${block.resource?.uri || "unknown"}]`,
        );
        break;
      case "resource_link":
        parts.push(`[resource ${block.uri || "unknown"}]`);
        break;
      default:
        parts.push(`[${typeof block?.type === "string" ? block.type : "content"}]`);
    }
  }

  let text = parts.join("\n");
  if (text.length === 0 && result?.structuredContent !== undefined) {
    try {
      text = JSON.stringify(result.structuredContent);
    } catch {
      text = "[unserializable structured content]";
    }
  }
  if (text.length === 0) text = "(no output)";
  return boundText(text, maxChars);
}

function errorResult(text) {
  return { isError: true, output: [{ type: "text", text }] };
}

function toolParameters(tool) {
  const schema = tool?.inputSchema;
  return schema && typeof schema === "object" && !Array.isArray(schema)
    ? schema
    : { type: "object", properties: {} };
}

function makeTool(entry, maxOutputChars, isClosed) {
  return defineTool({
    name: entry.name,
    description:
      typeof entry.tool.description === "string" && entry.tool.description.trim()
        ? entry.tool.description
        : `MCP tool ${entry.remoteName} on server ${entry.serverId}`,
    parameters: toolParameters(entry.tool),
    deferred: true,
    replay: "unsafe",
    async execute(args) {
      if (isClosed()) return errorResult(`${entry.name} failed: MCP bridge is closed`);
      const callArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      try {
        const result = await entry.client.callTool({ name: entry.remoteName, arguments: callArgs });
        const text = renderResult(result, maxOutputChars);
        return result?.isError ? errorResult(text) : { output: [{ type: "text", text }] };
      } catch (error) {
        return errorResult(`${entry.name} failed: ${conciseError(error)}`);
      }
    },
  });
}

async function closeQuietly(client, transport) {
  try {
    await transport?.close();
  } catch {}
  try {
    await client?.close();
  } catch {}
}

/**
 * Connects every configured MCP server and returns pi-durable tools for the ones
 * that loaded. A failed server is reported in `errors` and never blocks the rest.
 *
 * @param {Array<object>} servers `{id,url,headers?}` or `{id,command,args?,env?,cwd?}`
 * @param {object} [options]
 * @param {(server: object) => object|Promise<object>} [options.createTransport] DI for tests
 * @param {string} [options.clientName]
 * @param {string} [options.clientVersion]
 * @param {number} [options.maxOutputChars]
 * @param {number} [options.maxToolListPages]
 * @returns {Promise<{tools: object[], bindings: {name: string, serverId: string, remoteName: string}[], errors: {id: string, error: string}[], close: () => Promise<void>}>}
 */
export async function connectMcpServers(servers, options = {}) {
  if (!Array.isArray(servers)) throw new TypeError("MCP servers must be an array");
  const settings = options ?? {};
  const createTransport = settings.createTransport ?? createMcpTransport;
  if (typeof createTransport !== "function") throw new TypeError("createTransport must be a function");
  const clientName = settings.clientName ?? MCP_CLIENT_NAME;
  const clientVersion = settings.clientVersion ?? MCP_CLIENT_VERSION;
  const maxOutputChars = settings.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const maxToolListPages = settings.maxToolListPages ?? MAX_TOOL_LIST_PAGES;
  if (!Number.isInteger(maxOutputChars) || maxOutputChars <= 0) {
    throw new TypeError("maxOutputChars must be a positive integer");
  }
  if (!Number.isInteger(maxToolListPages) || maxToolListPages <= 0) {
    throw new TypeError("maxToolListPages must be a positive integer");
  }

  const errors = [];
  const records = [];
  const discovered = [];
  const seenServers = new Set();
  let closed = false;
  let closing;

  await Promise.all(servers.map(async (server, index) => {
    const id = typeof server?.id === "string" ? server.id.trim() : "";
    if (!id) {
      errors.push({ id: `server-${index + 1}`, error: "MCP server id must be a non-empty string" });
      return;
    }
    if (seenServers.has(id)) {
      errors.push({ id, error: "Duplicate MCP server id" });
      return;
    }
    seenServers.add(id);

    let client;
    let transport;
    try {
      transport = await createTransport(server);
      if (!transport || typeof transport.start !== "function" || typeof transport.send !== "function") {
        throw new Error("MCP transport factory returned an invalid transport");
      }
      client = new Client({ name: clientName, version: clientVersion }, { capabilities: {} });
      await client.connect(transport);
      const tools = await listAllTools(client, maxToolListPages);
      records.push({ client, transport });
      const seenTools = new Set();
      for (const tool of tools) {
        const remoteName = typeof tool?.name === "string" ? tool.name.trim() : "";
        if (!remoteName || seenTools.has(remoteName)) continue;
        seenTools.add(remoteName);
        discovered.push({ serverId: id, client, tool, remoteName });
      }
    } catch (error) {
      await closeQuietly(client, transport);
      errors.push({ id, error: conciseError(error) });
    }
  }));

  discovered.sort((a, b) => {
    if (a.serverId !== b.serverId) return a.serverId < b.serverId ? -1 : 1;
    if (a.remoteName !== b.remoteName) return a.remoteName < b.remoteName ? -1 : 1;
    return 0;
  });

  const usedNames = new Map();
  const tools = [];
  const bindings = [];
  for (const entry of discovered) {
    const key = `${entry.serverId}\0${entry.remoteName}`;
    let name = baseToolName(entry.serverId, entry.remoteName);
    for (let attempt = 1; usedNames.has(name) && usedNames.get(name) !== key; attempt += 1) {
      name = collisionToolName(entry.serverId, entry.remoteName, attempt);
    }
    usedNames.set(name, key);
    tools.push(makeTool({ ...entry, name }, maxOutputChars, () => closed));
    bindings.push({ name, serverId: entry.serverId, remoteName: entry.remoteName });
  }

  errors.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));

  function close() {
    if (closing) return closing;
    closed = true;
    const remaining = records.splice(0);
    closing = Promise.all(remaining.map(({ client, transport }) => closeQuietly(client, transport))).then(() => {});
    return closing;
  }

  return { tools, bindings, errors, close };
}
