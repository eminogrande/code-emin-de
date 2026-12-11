import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import {
  connectMcpServers,
  createMcpTransport,
  DEFAULT_MAX_OUTPUT_CHARS,
  MAX_TOOL_NAME_LENGTH,
} from "../src/mcp-client.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function makeMcpServer(name, tools) {
  const server = new McpServer({ name, version: "1.0.0" });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description ?? tool.name,
        inputSchema: tool.inputSchema ?? {},
      },
      tool.handler,
    );
  }
  return server;
}

function inMemoryServers(t, fixtures) {
  const started = [];
  const servers = [];
  const transports = new Map();
  const closes = new Map();
  const calls = [];

  async function createTransport(config) {
    const fixture = fixtures[config.id];
    if (!fixture) throw new Error(`No fixture for ${config.id}`);
    if (fixture.connectError) throw new Error(fixture.connectError);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const tools = (fixture.tools ?? []).map((tool) => ({
      ...tool,
      handler: async (args, extra) => {
        calls.push({ serverId: config.id, tool: tool.name, args });
        return tool.handler(args, extra);
      },
    }));
    const server = makeMcpServer(config.id, tools);
    servers.push(server);
    const ready = server.connect(serverTransport);
    ready.catch(() => {});
    started.push(ready);

    let closed = 0;
    const tracked = {
      get onclose() {
        return clientTransport.onclose;
      },
      set onclose(value) {
        clientTransport.onclose = value;
      },
      get onerror() {
        return clientTransport.onerror;
      },
      set onerror(value) {
        clientTransport.onerror = value;
      },
      get onmessage() {
        return clientTransport.onmessage;
      },
      set onmessage(value) {
        clientTransport.onmessage = value;
      },
      get sessionId() {
        return clientTransport.sessionId;
      },
      start: () => clientTransport.start(),
      send: (message, options) => clientTransport.send(message, options),
      close: async () => {
        closed += 1;
        closes.set(config.id, closed);
        await clientTransport.close();
      },
    };
    transports.set(config.id, tracked);
    return tracked;
  }

  t.after(async () => {
    await Promise.allSettled(started);
    await Promise.allSettled(servers.map((server) => server.close()));
  });

  return { createTransport, calls, closes, transports };
}

function text(value) {
  return { content: [{ type: "text", text: value }] };
}

test("1. discovers remote tools as deferred, unsafe, namespaced pi-durable tools", async (t) => {
  const fixture = inMemoryServers(t, {
    alpha: {
      tools: [
        {
          name: "echo",
          description: "Echo text",
          inputSchema: { text: z.string() },
          handler: ({ text: value }) => text(value),
        },
        {
          name: "noop",
          description: "Do nothing",
          handler: () => ({ content: [] }),
        },
      ],
    },
    beta: {
      tools: [
        {
          name: "echo",
          description: "Beta echo",
          handler: () => text("beta"),
        },
      ],
    },
  });

  const bridge = await connectMcpServers([{ id: "alpha" }, { id: "beta" }], {
    createTransport: fixture.createTransport,
  });
  t.after(() => bridge.close());

  assert.deepEqual(bridge.errors, []);
  assert.deepEqual(bridge.tools.map((tool) => tool.name).sort(), [
    "alpha__echo",
    "alpha__noop",
    "beta__echo",
  ]);
  assert.deepEqual(bridge.bindings.find((binding) => binding.name === "alpha__echo"), {
    name: "alpha__echo",
    serverId: "alpha",
    remoteName: "echo",
  });
  assert.equal(bridge.tools.some((tool) => tool.name === "tool_search"), false);

  for (const tool of bridge.tools) {
    assert.equal(tool.deferred, true);
    assert.equal(tool.replay, "unsafe");
    assert.equal(typeof tool.execute, "function");
    assert.equal(tool.parameters.type, "object");
  }

  const echo = bridge.tools.find((tool) => tool.name === "alpha__echo");
  assert.equal(echo.description, "Echo text");
  assert.equal(echo.parameters.properties.text.type, "string");
  assert.deepEqual(echo.parameters.required, ["text"]);
});

test("2. forwards arguments to the remote tool and preserves normal results", async (t) => {
  const fixture = inMemoryServers(t, {
    alpha: {
      tools: [
        {
          name: "echo",
          inputSchema: { text: z.string() },
          handler: ({ text: value }) => text(value),
        },
      ],
    },
  });
  const bridge = await connectMcpServers([{ id: "alpha" }], { createTransport: fixture.createTransport });
  t.after(() => bridge.close());

  const result = await bridge.tools[0].execute({ text: "hello remote" }, {}, {});
  assert.deepEqual(result, { output: [{ type: "text", text: "hello remote" }] });
  assert.deepEqual(fixture.calls, [{ serverId: "alpha", tool: "echo", args: { text: "hello remote" } }]);
});

test("3. preserves isError, converts thrown calls to errors, and bounds output", async (t) => {
  const fixture = inMemoryServers(t, {
    alpha: {
      tools: [
        {
          name: "fail",
          handler: () => ({ isError: true, content: [{ type: "text", text: "expected failure" }] }),
        },
        {
          name: "boom",
          handler: () => {
            throw new Error("handler exploded");
          },
        },
        {
          name: "big",
          handler: () => text("x".repeat(500)),
        },
        {
          name: "structured",
          handler: () => ({ content: [], structuredContent: { ok: true } }),
        },
      ],
    },
  });
  const bridge = await connectMcpServers([{ id: "alpha" }], {
    createTransport: fixture.createTransport,
    maxOutputChars: 80,
  });
  t.after(() => bridge.close());

  const byName = new Map(bridge.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(await byName.get("alpha__fail").execute({}, {}, {}), {
    isError: true,
    output: [{ type: "text", text: "expected failure" }],
  });

  const boom = await byName.get("alpha__boom").execute({}, {}, {});
  assert.equal(boom.isError, true);
  assert.match(boom.output[0].text, /exploded/);

  const big = await byName.get("alpha__big").execute({}, {}, {});
  assert.equal(big.isError, undefined);
  assert.equal(big.output[0].text.length, 80);
  assert.match(big.output[0].text, /truncated/);

  const structured = await byName.get("alpha__structured").execute({}, {}, {});
  assert.deepEqual(structured, { output: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
  assert.equal(DEFAULT_MAX_OUTPUT_CHARS, 32_768);

  await fixture.transports.get("alpha").close();
  const dead = await byName.get("alpha__fail").execute({}, {}, {});
  assert.equal(dead.isError, true);
  assert.match(dead.output[0].text, /^alpha__fail failed: /);
});

test("4. one failing server does not block the others and errors stay per server", async (t) => {
  const fixture = inMemoryServers(t, {
    good: {
      tools: [
        {
          name: "ping",
          handler: () => text("pong"),
        },
      ],
    },
  });

  const bridge = await connectMcpServers(
    [
      { id: "broken", url: "http://127.0.0.1:1/mcp" },
      { id: "good" },
      { id: "good" },
      { id: "" },
    ],
    {
      createTransport: (config) => {
        if (config.id === "broken") throw new Error("connection refused");
        return fixture.createTransport(config);
      },
    },
  );
  t.after(() => bridge.close());

  assert.deepEqual(bridge.tools.map((tool) => tool.name), ["good__ping"]);
  assert.deepEqual(
    bridge.errors.map(({ id }) => id).sort(),
    ["broken", "good", "server-4"],
  );
  assert.match(bridge.errors.find(({ id }) => id === "broken").error, /connection refused/);
  assert.match(bridge.errors.find(({ id }) => id === "good").error, /Duplicate/);
  assert.match(bridge.errors.find(({ id }) => id === "server-4").error, /non-empty/);

  const result = await bridge.tools[0].execute({}, {}, {});
  assert.equal(result.output[0].text, "pong");
});

test("5. rejects invalid HTTP/stdio configuration without connecting", async () => {
  const bridge = await connectMcpServers([
    { id: "missing" },
    { id: "both", url: "http://example.test/mcp", command: "node" },
    { id: "ftp", url: "ftp://example.test/mcp" },
  ]);
  assert.deepEqual(bridge.tools, []);
  assert.deepEqual(bridge.errors.map(({ id }) => id), ["both", "ftp", "missing"]);
  await bridge.close();
});

test("6. builds the official SDK transports for HTTP and stdio configs", () => {
  const http = createMcpTransport({
    id: "remote",
    url: "https://example.test/mcp",
    headers: { Authorization: "Bearer token" },
  });
  assert.ok(http instanceof StreamableHTTPClientTransport);

  const stdio = createMcpTransport({
    id: "local",
    command: "node",
    args: ["server.mjs"],
    env: { TOKEN: "secret" },
    cwd: repoRoot,
  });
  assert.ok(stdio instanceof StdioClientTransport);

  assert.throws(() => createMcpTransport({ id: "none" }), /url .* or command|url \(HTTP\) or command/);
  assert.throws(() => createMcpTransport({ id: "both", url: "http://a", command: "node" }), /not both/);
  assert.throws(() => createMcpTransport({ id: "bad", url: "ftp://a" }), /http or https/);
  assert.throws(
    () => createMcpTransport({ id: "header", url: "http://a", headers: { Authorization: "a\nb" } }),
    /newlines/,
  );
  assert.throws(() => createMcpTransport({ id: "args", command: "node", args: "server.mjs" }), /array/);
});

test("7. collision-safe names are stable across repeated discovery", async (t) => {
  const configs = [{ id: "a b" }, { id: "a-b" }];
  const fixtures = () => ({
    "a b": { tools: [{ name: "x.y", handler: () => text("dot") }] },
    "a-b": { tools: [{ name: "x-y", handler: () => text("dash") }] },
  });

  const firstFixture = inMemoryServers(t, fixtures());
  const first = await connectMcpServers(configs, { createTransport: firstFixture.createTransport });
  t.after(() => first.close());
  const firstNames = first.tools.map((tool) => tool.name).sort();
  assert.equal(firstNames.length, 2);
  assert.equal(new Set(firstNames).size, 2);
  assert.equal(firstNames.includes("a-b__x-y"), true);
  const suffixed = firstNames.find((name) => name !== "a-b__x-y");
  assert.match(suffixed, /^a-b__x-y-[0-9a-f]{8}$/);
  assert.ok(firstNames.every((name) => name.length <= MAX_TOOL_NAME_LENGTH));

  const secondFixture = inMemoryServers(t, fixtures());
  const second = await connectMcpServers(configs, { createTransport: secondFixture.createTransport });
  t.after(() => second.close());
  assert.deepEqual(second.tools.map((tool) => tool.name).sort(), firstNames);
});

test("8. close is idempotent and closes every client transport", async (t) => {
  const fixture = inMemoryServers(t, {
    one: { tools: [{ name: "a", handler: () => text("a") }] },
    two: { tools: [{ name: "b", handler: () => text("b") }] },
  });
  const bridge = await connectMcpServers([{ id: "one" }, { id: "two" }], {
    createTransport: fixture.createTransport,
  });

  const first = bridge.close();
  const second = bridge.close();
  assert.equal(first, second);
  await first;

  assert.ok(fixture.closes.get("one") >= 1);
  assert.ok(fixture.closes.get("two") >= 1);

  const afterClose = await bridge.tools[0].execute({}, {}, {});
  assert.equal(afterClose.isError, true);
  assert.match(afterClose.output[0].text, /bridge is closed/);
  await bridge.close();
});

test("9. loads and calls a real server over stdio", async (t) => {
  const script = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const server = new McpServer({ name: "stdio-fixture", version: "1.0.0" });
server.registerTool(
  "greet",
  { description: "Greet someone", inputSchema: { name: z.string() } },
  async ({ name }) => ({ content: [{ type: "text", text: "hello " + name }] }),
);
await server.connect(new StdioServerTransport());
`;
  const bridge = await connectMcpServers([
    {
      id: "local",
      command: process.execPath,
      args: ["--input-type=module", "-e", script],
      cwd: repoRoot,
    },
  ]);
  t.after(() => bridge.close());

  assert.deepEqual(bridge.errors, []);
  const greet = bridge.tools.find((tool) => tool.name === "local__greet");
  assert.ok(greet);
  assert.equal(greet.description, "Greet someone");
  const result = await greet.execute({ name: "world" }, {}, {});
  assert.deepEqual(result, { output: [{ type: "text", text: "hello world" }] });
});

test("10. loads and calls a real server over HTTP with configured headers", async (t) => {
  const seenAuthorization = [];
  const live = new Set();
  const http = createServer(async (req, res) => {
    seenAuthorization.push(req.headers.authorization);

    const server = makeMcpServer("http-fixture", [
      {
        name: "echo",
        description: "Echo over HTTP",
        inputSchema: { text: z.string() },
        handler: ({ text: value }) => text(`http ${value}`),
      },
    ]);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    live.add(server);
    res.on("close", () => {
      live.delete(server);
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) res.statusCode = 500;
      res.end(String(error));
    }
  });
  await new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });

  let bridge;
  t.after(async () => {
    await bridge?.close();
    http.closeAllConnections?.();
    await new Promise((resolve) => http.close(resolve));
    await Promise.allSettled([...live].map((server) => server.close()));
  });

  const { port } = http.address();
  bridge = await connectMcpServers([
    {
      id: "remote",
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: "Bearer test-token" },
    },
  ]);

  assert.deepEqual(bridge.errors, []);
  const echo = bridge.tools.find((tool) => tool.name === "remote__echo");
  assert.ok(echo);
  const result = await echo.execute({ text: "hi" }, {}, {});
  assert.deepEqual(result, { output: [{ type: "text", text: "http hi" }] });
  assert.ok(seenAuthorization.length > 0);
  assert.ok(seenAuthorization.every((value) => value === "Bearer test-token"));
});

test("11. daemon offers MCP discovery only to each server's configured roles", async (t) => {
  const fixture = inMemoryServers(t, {
    alpha: { tools: [{ name: "ping", handler: () => text("alpha") }] },
    beta: { tools: [{ name: "ping", handler: () => text("beta") }] },
  });
  const root = await mkdtemp(join(tmpdir(), "swarm-mcp-daemon-"));
  const { openSwarmDaemon } = await import("../src/daemon.mjs");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const daemon = await openSwarmDaemon({
    dataDir: join(root, "data"),
    workspaceDir: join(root, "workspace"),
    mcpServers: [{ id: "alpha" }, { id: "beta", roles: ["orchestrator"] }],
    mcpOptions: { createTransport: fixture.createTransport },
  });
  t.after(async () => {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  });

  const lead = await daemon.lead.agent(BACKGROUND_CONTEXT);
  assert.ok(lead.tools.some((tool) => tool.name === "tool_search"));
  assert.deepEqual(lead.deferred.map((tool) => tool.name), ["alpha__ping"]);

  const created = await daemon.createOrchestration({ name: "MCP project" });
  const conversation = await daemon.harness.conversation(created.conversationId, BACKGROUND_CONTEXT);
  const orchestrator = await conversation.agent(BACKGROUND_CONTEXT);
  assert.ok(orchestrator.tools.some((tool) => tool.name === "tool_search"));
  assert.deepEqual(orchestrator.deferred.map((tool) => tool.name), ["beta__ping"]);
  assert.deepEqual(daemon.mcp.errors, []);
  assert.equal(daemon.mcp.tools.length, 2);
});
