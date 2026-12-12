# agent-emin-de

WhatsApp now sends the answer directly, in up to four bubbles per report. Use `/status` for task numbers and `/status 2` to look up a finished answer. Technical details stay in local events. Existing installations keep their own `SOUL.md`. [Run the conversation checks](docs/EMIN.md#conversation-checks) before upgrading the Pi.

Compare a running local model with `python3 scripts/local-check.py --verbose`. No actions execute. Optional [Liquid audio](docs/EMIN.md#optional-liquid-audio-on-the-pi) uses a separate loopback server. WhatsApp voice replies are transcripts for review only. Downloads preserve WhatsApp’s signed query and verify the exact media URL path and both checksums.

New Pi preview · Free Auto starts without keys or local inference. Optional 32-token offline drafts and on-device Whisper Tiny keep the inbox responsive. New pairings require the [PaymentRequired Safe service](https://github.com/nuri-com/paymentrequired-tools/blob/feature/independent-safe/ops/wallet.md). Keep the Pi unpaired until deployment and review. See [the upgrade guide](docs/EMIN.md#pi-release--starter-offline-mode-and-voice).


Offline Python and legacy checks run in [GitHub Actions](.github/workflows/agent-checks.yml). All roles start with free hosted Auto chat. Use `/wallet atlas` for a registration link. Pair a funded wallet on the Pi to unlock paid Auto. The CEA has its own queue. Use /steer and /status during work. Optional memory and tool discovery are configured in [the Pi guide](docs/EMIN.md). Passkey pairing needs a deployed PaymentRequired wallet page. A checkout does not deploy a server.

## Agent Emin for Raspberry Pi 5 · Python preview

Run `python3 -m emin doctor` from the checkout if chat is stuck. It checks the service lock, queue, signing dependency and local model list. A stopped service leaves requests queued. See [startup troubleshooting](docs/EMIN.md#startup-troubleshooting).

Use the Pi for the always-on service. Hosted Auto handles normal messages. Send `/local question` to run a single text request on a slow loopback model without blocking the CEA. The Mac can run a separate foreground test. See the [release checklist](docs/EMIN.md#release-checklist) and run `python3 scripts/check-services.py` to check the hosted routes without a wallet.

[Setup, commands, WhatsApp and payments](docs/EMIN.md) · [Runtime design](docs/ARCHITECTURE.md)

Start with `python3 -m emin init`, then run `python3 -m emin serve` and `python3 -m emin chat` in separate terminals. The Python path has no Node, Hermes or pi-durable dependency. It uses selected Mote functions, hosted inference, SQLite and OptMem. One optional CEA signing wallet funds every role without per-call prompts. The WhatsApp personal agent bridge is opt-in. Free chat requires the sponsor endpoint to be enabled.

Auto rechecks for unresolved payments before signing. Malformed quotes, receipts or completion envelopes fall back to free inference; an unconfirmed signed charge stays held. Check `python3 -m emin charges` before reconciling it. Tool calls are not retried.

WhatsApp pins the first sender with a valid message ID and nonblank text, so the owner must message first. For [local WhatsApp follow-ups](docs/EMIN.md#whatsapp-personal-agent), send `/remind 1h 3 Call Sam` to receive three hourly reminders. Stop with `/remind cancel ID`. The bridge needs no hub, model or payment for these reminders.

For new work the chat agent dispatches a short brief. The project manager must assign it before reporting a result; a missing assignment pauses the job. See the [PaymentRequired skill](emin/skills/paymentrequired/SKILL.md) for discovery and payment recovery.

With a hub configured, `reminder` finds `tasks.create`. Poll `tasks.events` for results; hosted reminders do not push to WhatsApp.

The old daemon remains available independently during the transition. No existing deployment or data is migrated by checkout.

## Original Node proof of concept

**Current truth.** `agent-emin-de` is a CLI-only swarm daemon built on `@earendil-works/pi-durable@1.5.2`. One process owns durable sessions, named orchestrators, workers, watchers, skills, and OptMem; operators reach it over a `0600` Unix socket, directly or after smartcard SSH. There is no browser UI. The primary domain is `agent.emin.de`; `code.emin.de` remains a legacy alias. Local `npm test` currently reports **107 passed, 1 skipped**; the skip is credential-dependent (`ROUTER_PAYMENTREQUIRED_API_KEY`). No live VPS verification is claimed here. Planned work is labeled; no external MCP service is configured, and GitHub auto-deploy is only proposed.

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
- **Deterministic control.** `src/commands.mjs` handles `/help`, `/status`, `/workers`, and `/hooks` before any model call. They spend no model tokens, so inspection remains available during router outages.
- **Models.** `src/models.mjs` registers exactly one model, `auto`, on `https://auto.paymentrequired.com/v1` (`OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`). The router picks the model and the effort for every request, so the harness has no catalog, no per-role model table, no thinking levels, and no failover.
- **Hooks.** `src/hooks.mjs` is an observability registry with one built-in: workers and scheduled jobs cannot write shared memory. Every other guard was removed, so agents may delete, push, deploy, and send freely.
- **Memory, bus, and skills.** OptMem is written only by the Lead and named orchestrators; workers send findings through the FTS5 message bus. Skills are markdown playbooks with explicit per-session or per-worker pinning. `config/settings.json` disables automatic skill injection, so only pinned or requested bodies enter context.
- **Orchestration and recovery.** `src/orchestrations.mjs` validates named orchestrations, worker modes, intervals, and schedules. `src/supervisor.mjs` auto-resumes only bounded `turn_limit` failures and routes terminal notices to the owning conversation. `src/triage.mjs` routes prompts and watcher events with deterministic rules only; it makes no model call.
- **MCP.** `src/swarm-mcp.mjs` is a separate stdio MCP server adapter that reaches the same socket over SSH. `src/mcp-client.mjs` is the reverse direction: the daemon connects to optional external HTTP or stdio servers, discovers tools, and exposes them with bounded output.

## Security boundaries

- The control plane is one Unix domain socket, chmod `0600`, with no daemon TCP listener and no separate bearer-token layer. Docker publishes only `127.0.0.1:2222` for SSH.
- `config/sshd_config` allows public-key authentication only, with `sk-ecdsa-sha2-nistp256@openssh.com` as the accepted key type. Root login, passwords, agent forwarding, X11 forwarding, and tunnels are disabled; TCP forwarding is local-only.
- The container drops all capabilities, adds back only what sshd needs, and runs with `no-new-privileges`. Secrets live in environment variables or a mode-`0600` `.env`, never in Git.
- The only enforced rule is memory: workers and scheduled jobs cannot write OptMem. Agents may delete files, force-push, deploy, and send outbound messages; recover with Git, not with hooks.
- MCP adds no port, token, or approval layer. Access to the socket and SSH remains the boundary. External tools are treated as potentially mutating or costly (`replay: "unsafe"`); there is no payment policy or paid-call guard.

## CLI and tests

```sh
cp .env.example .env                       # set OPENAI_API_KEY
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

## Local testing

`src/cli.mjs` loads a gitignored `.env` from the repository root, so the three variables can live there instead of the shell:

```sh
cp .env.example .env          # then set OPENAI_API_KEY; .env is gitignored
export SWARM_DATA_DIR="$HOME/Developer/swarm-local/data"
export SWARM_WORKSPACE="$HOME/Developer/swarm-local/workspace"
export SWARM_SOCK="$HOME/Developer/swarm-local/swarm.sock"

node src/cli.mjs serve &      # daemon on the 0600 socket
node src/cli.mjs status       # JSON status
node src/cli.mjs ask "one question"
node src/cli.mjs              # interactive REPL
```

Two independent tasks in one `ask` fan out to parallel workers that write into `SWARM_WORKSPACE`. Stop the daemon with `kill %1`; nothing survives except the data directory.

The same daemon is reachable from any MCP client through `src/swarm-mcp.mjs`. Set `SWARM_MCP_SSH_HOST=local` to skip the SSH hop and talk to a daemon on the same machine:

```sh
pi mcp add agent-emin-de --env SWARM_MCP_SSH_HOST=local --env SWARM_MCP_SOCKET="$SWARM_SOCK" -- node "$PWD/src/swarm-mcp.mjs"
pi mcp list   # connected, 7 tools
```

Then `/reload` in an existing session. Tools: `swarm_list`, `swarm_read`, `swarm_prompt`, `swarm_steer`, `memory_wake`, `memory_recall`, `memory_note`.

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
- `src/models.mjs` — the single `auto` model on the auto router.
- `src/hooks.mjs` — hook registry; only shared-memory writes are guarded.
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
