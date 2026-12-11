# code-emin-de

**Current truth.** This is a CLI-only swarm daemon built on `@earendil-works/pi-durable@1.5.2`. One process owns durable sessions, named orchestrators, workers, watchers, skills, and OptMem; operators reach it over a `0600` Unix socket, directly or after smartcard SSH. There is no browser UI. Local `npm test` currently reports **117 passed, 1 skipped**; the skip is credential-dependent (`ROUTER_PAYMENTREQUIRED_API_KEY`). No live VPS verification is claimed here. Planned work is labeled; no external MCP service is configured, and GitHub auto-deploy is only proposed.

## Target architecture

![Target architecture](docs/target-tree.svg)

Diagram source: [`docs/target-tree.mmd`](docs/target-tree.mmd).

The target is one master brain with one durable orchestrator per repository. The master and project orchestrators own shared memory; support, marketing, logs, and master-owned cron jobs fan out to parallel workers. Already present: durable orchestrators, parallel workers, SQLite session history, OptMem, on-demand skills, and deferred MCP tools. Planned: unified recall, handoff-based reset, weekly master reset, and a fresh session for each scheduled run. External MCP tools remain deferred and master-only unless a role is explicitly granted.

## Seven-step delivery plan

1. **Done — CLI-only foundation.** Browser chat, passkeys, uploads, and wallet/x402 routes are gone; `test/slim.test.mjs` pins the removed wallet/x402 and image routes, and `test/ssh-smartcard.test.mjs` pins direct Nuri-card SSH. The daemon, orchestrators, workers, durable watchers/jobs, skills, and OptMem remain.
2. **Done — deferred MCP bridge.** Optional HTTP and stdio servers can be connected without loading every schema into every prompt. Tools are namespaced, deferred, role-scoped, and bounded. `test/mcp-client.test.mjs` exercises real in-memory, stdio, and HTTP servers plus role isolation. No service is configured by default.
3. **Next — unified recall.** One search across OptMem facts, archived transcripts, skill titles, and Git history, returning evidence instead of trusting old memory. Not built.
4. **Planned — session lifecycle.** Open, resume, and archive repository sessions; reset with a short handoff; weekly master reset. Handoffs, weekly reset, and archive commands are not built.
5. **Planned — skill hygiene.** Audit the existing collection, keep useful procedural skills, show short titles, and load bodies on demand. Skill storage and pinning exist; the audit is planned.
6. **Planned — job migration.** Move the daily blog, mention watch, and provider-credit checks first, then the remaining jobs. Durable watchers exist; migration and fresh per-run sessions are planned.
7. **Planned — deployment proposal.** A self-hosted GitHub runner on the VPS would deploy `main` only after tests, keeping card-only SSH and no inbound webhook. This is proposed only; nothing is installed or approved.

## Verified runtime components

- **Daemon and socket.** `src/cli.mjs` runs `swarmd`, serves the Unix-socket HTTP RPC API, and provides the `swarm` CLI/REPL. `src/daemon.mjs` owns the durable harness, SQLite state, orchestrations, workers, watchers, supervisor, OptMem wiring, and MCP tools.
- **Deterministic control.** `src/commands.mjs` handles `/help`, `/status`, `/workers`, `/hooks`, `/credits`, and `/model` before any model call. They spend no model tokens, so inspection remains available during router outages.
- **Models.** `src/models.mjs` uses one endpoint, `https://router.paymentrequired.com/v1`. General, named orchestrators, planners, and reviewers are fixed to `k3.1-pro` with `max` reasoning and a 1,048,576-token context. Worker models come from the live catalog, with validated per-worker or default overrides. Failover retries only equivalent models inside the router, with per-model cooldowns.
- **Guardrails.** `src/hooks.mjs` provides fail-closed `beforeTool` checks, `afterTool` isolation, and `onYield` gates. Built-ins cover read-only roles, OptMem single-writer rules, destructive bash, subagent deploys, draft-only outbound roles, coder test verification, and Lead self-backup. The coder gate runs real syntax and unit tests on disk before the worker may finish.
- **Memory, bus, and skills.** OptMem is written only by the Lead and named orchestrators; workers send findings through the FTS5 message bus. Skills are markdown playbooks with explicit per-session or per-worker pinning. `config/settings.json` disables automatic skill injection, so only pinned or requested bodies enter context.
- **Orchestration and recovery.** `src/orchestrations.mjs` validates named orchestrations, worker modes, intervals, and schedules. `src/supervisor.mjs` auto-resumes only bounded `turn_limit` failures and routes terminal notices to the owning conversation. `src/triage.mjs` classifies prompts and watcher events with a deterministic offline fallback.
- **MCP.** `src/swarm-mcp.mjs` is a separate stdio MCP server adapter that reaches the same socket over SSH. `src/mcp-client.mjs` is the reverse direction: the daemon connects to optional external HTTP or stdio servers, discovers tools, and exposes them with bounded output.

## Security boundaries

- The control plane is one Unix domain socket, chmod `0600`, with no daemon TCP listener and no separate bearer-token layer. Docker publishes only `127.0.0.1:2222` for SSH.
- `config/sshd_config` allows public-key authentication only, with `sk-ecdsa-sha2-nistp256@openssh.com` as the accepted key type. Root login, passwords, agent forwarding, X11 forwarding, and tunnels are disabled; TCP forwarding is local-only.
- The container drops all capabilities, adds back only what sshd needs, and runs with `no-new-privileges`. Secrets live in environment variables or a mode-`0600` `.env`, never in Git.
- Hooks fail closed: a throwing security hook blocks the tool call. Read-only roles cannot write files, `/btw` cannot run shell commands, and workers cannot write OptMem.
- MCP adds no port, token, or approval layer. Access to the socket and SSH remains the boundary. External tools are treated as potentially mutating or costly (`replay: "unsafe"`); there is no payment policy or paid-call guard.

## CLI and tests

```sh
cp .env.example .env                       # set ROUTER_PAYMENTREQUIRED_API_KEY
chmod 600 .env
npm ci
node src/cli.mjs serve                     # binds the 0600 Unix socket
node src/cli.mjs status                    # JSON status from the socket
node src/cli.mjs ask "/status"             # deterministic, no model call
node src/cli.mjs ask "summarize workers"
node src/cli.mjs steer <workerId> "tighten the test"
npm test                                   # 117 passed, 1 skipped locally
```

The smoke path needs Docker and a physical Nuri card:

```sh
./scripts/init.sh
docker compose up -d --build
./test/smoke.sh
```

## Optional MCP configuration

The daemon reads an optional JSON array from `<dataDir>/mcp.json` or `SWARM_MCP_SERVERS`. No external service is configured by default. Keep the file `0600` when it contains credentials; values are literal strings.

```json
[
  {
    "id": "http-example",
    "url": "https://mcp.example.com/mcp",
    "headers": { "Authorization": "Bearer replace-me" }
  },
  {
    "id": "stdio-example",
    "command": "node",
    "args": ["/absolute/path/to/server.mjs"],
    "env": { "EXAMPLE_TOKEN": "replace-me" },
    "roles": ["lead", "orchestrator"]
  }
]
```

Omit `roles` to keep a server master-only (`["lead"]`). Add roles only for services an orchestrator or worker should receive. External schemas stay out of prompts until an agent calls `tool_search`; calls return bounded text, one failing server does not block the others, and shutdown closes every connection. `src/swarm-mcp.mjs` is the separate server adapter that exposes the swarm to an MCP client over SSH; it adds no public port or token.

## Source map

- `src/cli.mjs` — CLI, REPL, and `0600` Unix-socket server.
- `src/daemon.mjs` — durable orchestration, tools, workers, watchers, and startup wiring.
- `src/models.mjs` — router catalog, role models, worker selection, and failover.
- `src/hooks.mjs` — hook registry and built-in guardrails.
- `src/commands.mjs` — deterministic zero-LLM commands.
- `src/orchestrations.mjs` — named orchestrations and worker validation.
- `src/supervisor.mjs` — bounded turn-limit resume and terminal digests.
- `src/bus.mjs`, `src/optmem.mjs`, `src/memo` — message bus and durable memory.
- `src/skills.mjs`, `src/triage.mjs` — skill storage and prompt/watcher triage.
- `src/swarm-mcp.mjs`, `src/mcp-client.mjs` — MCP server adapter and client bridge.
- `src/reinforce.mjs`, `src/harness-bench.mjs` — benchmark harnesses.
- `config/`, `ops/`, `test/`, `docs/` — runtime config, operations, tests, and documentation.

## Historical receipts

These links are provenance, not current scores or production claims:

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — architecture deep dive.
- [`CHANGELOG.md`](CHANGELOG.md) — chronological change history.
- [`docs/HARNESS_BENCHMARK.md`](docs/HARNESS_BENCHMARK.md), [`docs/HARNESS_BENCHMARK_ep3.md`](docs/HARNESS_BENCHMARK_ep3.md), [`docs/HARNESS_BENCHMARK_ep4-kimi-ref.md`](docs/HARNESS_BENCHMARK_ep4-kimi-ref.md), [`docs/HARNESS_BENCHMARK_ep4-qwen38-27b.md`](docs/HARNESS_BENCHMARK_ep4-qwen38-27b.md) — historical harness receipts.
- [`docs/REINFORCE_BENCHMARK.md`](docs/REINFORCE_BENCHMARK.md), [`docs/LOCAL_ADAPTER_BENCHMARK_ep4.md`](docs/LOCAL_ADAPTER_BENCHMARK_ep4.md), [`docs/TERMINAL_BENCHMARK_emin-swarm.md`](docs/TERMINAL_BENCHMARK_emin-swarm.md) — historical replay and terminal-benchmark receipts.
- [`bench/harbor-emin/README.md`](bench/harbor-emin/README.md) — isolated Harbor adapter.
- Raw receipts remain in `docs/*-receipt.json`.
