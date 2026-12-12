# Architecture, Auto Router, Hooks & Unix Socket

Voice uses the local Whisper CLI by default. A configured voice_url sends only normalized audio and a fixed transcription prompt to a loopback audio server. The audio path has no signing key, actions or remote fallback. The CEA rejects unexpected arguments on pause, resume and stop.

The Pi keeps the owner inbox, revisions and spending key. A hosted scheduler can run during Pi downtime. Its task events are polled on demand. The CEA and workers use one payer address. Safe v2 pairing encrypts one domain-separated device key to an ephemeral Pi key. The device signs a proof for a specific authorization and verifies the remote signature before completing the 2-of-4 SafeMessage. Legacy 32-byte test files still operate as single-key accounts. No other credential domain is used for pairing.

The first greeting has no tools. Subsequent CEA turns include up to four short recent messages, up to four active job summaries and on-demand memory. A free inference timeout can enqueue a tool-free local draft outside the CEA queue. WhatsApp voice notes have a separate durable SQLite queue. Their local transcripts never enter inference automatically.

The bridge turns job events into conversational replies without another inference call. It writes a group of up to four bubbles in one SQLite transaction, tying its first row to the unique event. A silent row consumes the local handoff notice so only the actual offline draft reaches chat. Explicit commands, owner attention and reminder delivery bypass the model. Each send still has independent delivery status. An uncertain delivery is never automatically repeated.

## Python preview · separate entry point

The client and service load partial settings over packaged defaults. The service validates its configuration before recovering interrupted jobs. A nonblocking check of the runner lock distinguishes a stopped worker from a queue with a running owner. Model discovery for explicit local questions is restricted to the configured loopback server.

The [new runtime](EMIN.md) keeps the owner inbox independent of background inference. A single process holds the scheduler lock. SQLite stores accepted messages, job revisions, deadlines, payment reservations and progress. The terminal and WhatsApp poller are separate clients. Neither waits for a worker. The owner can control a job during a model outage.

The chat prompt asks for a short dispatch rather than a full plan. The project manager’s first turn must assign the task; the second checks the worker output. No assignment means a pause, not a fabricated completion or an automatic paid retry.

The WhatsApp bridge uses the calendar’s `following` interval calculation in its existing sender loop. Unlike calendar work, `/remind` creates no model job. Inbound deduplication and schedule creation share a SQLite transaction. Each due occurrence consumes one repeat and records its outbox ID atomically. The sender checks the pinned owner again and schedules the next interval from dispatch so downtime cannot cause a burst. Hosted task events remain pull-only.

```mermaid
flowchart TD
    User["CLI or private WhatsApp"] <--> Store["SQLite inbox and events"]
    Store --> Local["Explicit /local · one text request"]
    Store <--> CEA["CEA · free or paid Auto"]
    CEA --> PMA["PMA · optional project"]
    PMA --> EWA["EWA · fresh assignment"]
    EWA --> Store
    PMA --> Store
    PMA --> Pay["CEA wallet · x402"]
    EWA --> Pay
    CEA --> Pay
    Pay --> Services["Configured inference and tools"]
```

Local requests have one independent runner slot alongside one CEA and two project slots. The local model sees only the submitted question. It cannot call tools, sign payments or forward the question to Auto. The normal revision check discards its result after a stop. The model server may continue computing until its request finishes.

The default Auto profile calls the anonymous starter route while unpaired or when a payment is unresolved. For a paired wallet, the agent requests a quote and checks Base USDC against that exact amount before signing. If the balance is insufficient or the RPC fails, only inference falls back to free chat. An ambiguous signed request stays held for reconciliation. No tool is replayed. The starter transport ignores credentials and payment configuration.

One-offs use the inbox. Named projects add continuity without another process. Managers fan out to bounded workers, review their results and return a report. Reports go directly to the owner's channel. The CEA can read recent job state. Each actor has a stable name for attribution. All paid calls draw from the same dedicated wallet. A separate Python loop lets this design control revision changes and payment replay without maintaining a patch to Mote's full agent loop.

The numbered sections below cover the original Node implementation only.

**How to read this.** Sections 0–5 describe behavior verifiable in this repository's code and tests. Sections 6–7 record deployment and benchmark history that was not re-verified in the current session; treat them as provenance, not current proof. [`README.md`](../README.md) is the short current-truth summary.

## 0. Target Operating Model

The target is one master brain with durable project orchestrators, parallel workers, and master-owned jobs. The tree below separates existing infrastructure from planned recall and session-lifecycle work.

![Target architecture](target-tree.svg)

Diagram source: [`target-tree.mmd`](target-tree.mmd). The committed SVG renders without Mermaid support.

The master and project orchestrators are the only shared-memory writers. Workers and scheduled jobs remain read-only. External MCP tools are deferred and master-only by default; no service is configured yet. The next implementation is unified recall, followed by repository handoffs and weekly master reset. Three jobs move first: daily blog, mention watch, and provider-credit checks. See the [delivery plan](../README.md#seven-step-delivery-plan) for the full sequence.

The proposed deployment path is a self-hosted GitHub runner on the VPS: pushes to `main` run tests and deploy without weakening card-only SSH or opening an inbound webhook. This is not installed or approved yet.

## 1. System Overview (`agent.emin.de` / `178.105.82.203`)

**agent-emin-de** is a self-hosting multi-agent daemon (`@earendil-works/pi-durable@1.5.2`). The primary domain is `agent.emin.de`; `code.emin.de` remains a legacy alias. It is **CLI-only**: there is no browser chat, passkey login, image upload, built-in wallet, x402 tool store, `swarm-web` service, Caddy site, or Click-to-Sign bridge. Model choice belongs to the auto router, not to this daemon.

- **Zero bearer tokens, zero daemon TCP ports:** `swarmd` listens only on a `0600` Unix domain socket (`/home/swarm/.pi-durable/swarm.sock`). The `swarm` CLI and the stdio MCP adapter reach it over that socket.
- **Hardware-only SSH:** `sshd` accepts **only** `sk-ecdsa-sha2-nistp256@openssh.com` (`id_nuri_pcsc_sk_backup`); the private key never leaves the physical Nuri card. SSH is the only remote transport.
- **Prompt & skill discipline (`613` bytes in `config/APPEND_SYSTEM.md`, `~153` tokens):** every role (`lead`, `planner`, `coder`, `reviewer`, `support`, `social`, `watcher`, `btw`) enforces the exact `V12` slim skeleton prompt floor (`config/APPEND_SYSTEM.md`) with `enableSkills: false` (`0` skill-leak tokens). Skill playbooks are an explicit, per-conversation pin, never a global dump.
- **One model:** every role uses the single `auto` model on `https://auto.paymentrequired.com/v1`; see section 2.

## 1.1 Durable Multi-Orchestration Control Plane

`SwarmDoc.orchestrations` maps stable orchestration IDs to named Lead conversations. `General` maps to the existing root conversation for backwards compatibility. Every worker carries `orchestrationId`; workers spawned by a named Lead inherit it, while existing workers default to `General`.

A CLI- or socket-created worker has a durable goal, role, mode, conversation, enabled flag, run counter, and schedule. One-shot workers run immediately and remain manually triggerable through the `swarm` CLI or `POST /orchestration-worker`. Recurring workers own a registered `swarm.forever_work` task. Its `tick` commits run metadata, submits bounded work to the same conversation, then `sleepUntil` the next interval. The harness—not a JavaScript `setInterval`—owns recovery after restart. Busy workers record `skipped_overlap`; paused workers retain their durable task but receive no submissions. This avoids token-burning infinite loops and unbounded queued submissions. Creation is capped at 50 named orchestrations as an organizational boundary, but workers have no software count cap. Finished workers remain archived history and never block creation; practical concurrency is bounded by VPS memory, provider quotas, and spend.

While General is busy, a normal non-steering Lead prompt atomically creates an independent parallel-inbox worker and routes its result back to General. `swarm steer <workerId> "..."` (or `POST /chat` with `steer: true`) explicitly steers the active turn instead. Role/mode/interval/goal validation is model-free in `src/orchestrations.mjs`. All control paths — the CLI, the MCP adapter, and any local script — call the same `0600` Unix socket; there is no HTTP web tier in between.

Watchers distinguish the latest poll (`lastAction`, including `idle_empty`) from the last real event outcome (`lastEventAction`), so an empty follow-up tick cannot erase successful triage evidence. Worker shell commands and the hard test gate clear inherited `NODE_TEST_CONTEXT`, ensuring nested `node --test` invocations execute rather than skip.

## 1.2 agent-emin-de MCP Adapter (`src/swarm-mcp.mjs`)

**agent-emin-de** names the whole system; **Emin Orchestrator** names the General Lead. Registering the stdio adapter as `agent-emin-de` keeps these control calls distinct from Kimi's own local sessions and background agents.

```text
Kimi Code/Desktop
  └─ local stdio MCP
       └─ system ssh alias (SWARM_MCP_SSH_HOST, default swarm-host)
            └─ remote curl --unix-socket (SWARM_MCP_SOCKET, default /home/swarm/.pi-durable/swarm.sock)
                 └─ existing Pi Durable daemon
```

The adapter reuses the exact socket contract used by the `swarm` CLI: `GET /status`, `/orchestrations`, `/workers`, `/transcript`, and `/memory/*` for status, live activity, live CoT, and OptMem; `POST /chat` for prompts and steering. It keeps no duplicate control plane or daemon state. Prompt submission is always nonblocking (`wait: false`), steering uses `steer: true` and `wait: false`, and clients poll with `swarm_read`. Requests are serialized per bridge to reuse one cold SSH/smartcard connection instead of triggering parallel signing flows.

The socket remains `0600`; MCP adds no daemon or public TCP port, bearer token, or approval layer. Existing SSH access and prompt-as-authorization remain the security boundary. `orchestration:general` resolves to the General Lead. Cancellation skips aborted queued requests and terminates active request process groups; final tool results are bounded to 4 MiB.

**Scope:** this section describes the MCP **server** adapter. The daemon's separate MCP client bridge is below; neither component implies the other.

## 1.3 Deferred MCP Client Bridge (`src/mcp-client.mjs`)

The daemon reads an optional server array from `<dataDir>/mcp.json` or `SWARM_MCP_SERVERS`. HTTP entries use `StreamableHTTPClientTransport`; stdio entries use `StdioClientTransport`. Each remote tool becomes a namespaced pi-durable tool with its original input schema, `deferred: true`, and `replay: "unsafe"` because external calls may mutate state or cost money.

Only roles named by a server's optional `roles` array receive those tools; the default is `["lead"]`, keeping wallet-style services master-only. Roles with at least one MCP tool also receive the built-in `tool_search`. Remote schemas stay out of prompts until the model searches for them. Calls return bounded text, failures are isolated per server, and daemon shutdown closes all clients and transports. No services are configured by default, and this bridge adds no payment policy or paid calls.

## 2. Auto Router (`src/models.mjs`)

The daemon registers exactly one model, `auto`, on `https://auto.paymentrequired.com/v1`, configured by `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `OPENAI_MODEL`. The router picks the model and the effort for every request.

- **No catalog:** the auto endpoint exposes no `/v1/models` for this credential, so `src/models.mjs` holds one static model (`contextWindow` 262,144, `maxTokens` 32,768) and no refresh.
- **No decision in the harness:** no per-role model table, no thinking levels (`ROLE_THINKING` is `off` everywhere), no worker model override, no failover chain, no cooldown state.
- **No reasoning parameters:** the model spec sets `reasoning: false`, so pi-ai sends no effort field and the router decides. Streamed `reasoning_content` is still parsed and replayed.
- **Verified live:** a real turn against the auto endpoint returned `status: done` with the requested text; the response reports the concrete model the router chose.

## 3. Deterministic Zero-LLM Control Plane (`src/commands.mjs`)

Operational slash commands are intercepted at the top of `daemon.chat()` **before** any model call (`llmCalls: 0`). They work even when the router is offline:

- `/help` — Command reference
- `/status` — Lead model, context usage, token/USD ledger, active tasks, pending drafts, cron watchers
- `/workers` — Authoritative worker roster (running first, role, model, phase, turns)
- `/hooks` — Registered lifecycle hooks with live counters

`/credits` and `/model` were removed with the catalog.

## 4. Lifecycle Hook Registry (`src/hooks.mjs`)

Hooks live outside `src/daemon.mjs` behind explicit manifests (`id`, `description`, `priority`, `events`, `enabled`) and are wired into `pi-durable`'s `ToolTask` and `GenerationTask`. A throwing `beforeTool` hook still blocks its own call, and observers stay isolated.

- **One built-in:** `optmem-lead-only-guard` blocks `memory_note` for every role except `lead` and named `orchestrator` sessions, so workers and scheduled jobs stay read-only for shared memory.
- **Removed by request:** read-only role blocking, destructive-bash blocking, subagent deploy blocking, draft-only outbound blocking, the coder test gate, and the Lead auto-backup gate. Agents may delete, force-push, deploy, and send freely.
- **Extensible:** custom hooks can be passed via `openSwarmDaemon({ hooks: [...] })` and inspected with `/hooks` or `GET /hooks`.

## 5. Unix Socket and Direct Nuri-card SSH

The deployment has no browser surface and no local signing helper. Operators authenticate with the Nuri FIDO2 card directly, then use the `swarm` CLI over SSH.

```text
Operator terminal
  └─ ssh (sk-ecdsa-sha2-nistp256@openssh.com, PC/SC security key)
       └─ VPS / Docker host sshd (config/sshd_config)
            └─ `swarm` CLI -> 0600 Unix socket
                 └─ swarmd (no TCP listener)
```

- **Socket only:** `startUnixSocketServer()` removes any stale socket, binds the path, and `chmod`s it to `0600`. The daemon opens no HTTP or TCP port and accepts no bearer token. `GET /healthz`, `/status`, `/workers`, `/orchestrations`, `/skills`, `/hooks`, `/memory/*`, and `/transcript` are reachable only through that file.
- **Hardware-only SSH (`config/sshd_config`):** password and keyboard-interactive auth are off, `AuthenticationMethods publickey`, `PubkeyAcceptedAlgorithms sk-ecdsa-sha2-nistp256@openssh.com`, root login off, `AllowUsers agent`, agent forwarding off, and only local TCP forwarding is allowed.
- **Nuri keys only (`scripts/init.sh`):** initialization seeds the three Nuri public keys (`id_nuri_card_57274221`, `id_nuri_pcsc_sk_backup`, `id_nuri_pcsc_sk_v2`) and refuses to start with no key. It has no file-key fallback.
- **PC/SC SecurityKey provider:** `ops/ssh-pcsc-sk-provider.c` bridges OpenSSH's security-key signing to the ACR39U reader. The Nuri private key never leaves the card, so the VPS and laptop need no exported Nuri key.
- **Docker smoke path (`test/smoke.sh`):** `NURI_PCSC_PROTOCOL=T0`, the Nuri key handle, `SecurityKeyProvider=<built provider>.so`, `IdentityAgent=none`, `IdentitiesOnly=yes`, `BatchMode=yes`, a dedicated known-hosts file, and `agent@127.0.0.1:2222`.
- **No Click-to-Sign bridge:** the former `127.0.0.1:4199` helper, its launchd service, the VPS helper (`src/vps-ssh-sk-helper.mjs`), and the browser approval endpoint are deleted. Nothing in the daemon can request a signature through a web page.

Remote VPS hosts use the same direct card model through their SSH alias. There is no `ControlPersist` guarantee in this repository; configure multiplexing locally if desired.

## 6. VPS-First Self-Improvement + Append-Only GitHub Backup

*Deployment history. The paths, service names, and deploy-key setup below were not re-verified in the current session. The repository currently contains no `.github` directory and no tracked workflow, so merging `main` does not deploy.*

`/opt/agent-emin-de` must remain writable by the `swarm` service account for `git pull`, dependency installation, and deploy checks. The daemon has no browser assets; `src/markdown.mjs` is gone. `jsdom` remains listed only for the historical UI benchmark adapters in `src/harness-bench.mjs`, not for `swarmd`.

- Live repo on VPS: `/opt/agent-emin-de` (pushing via single-repo deploy key to `eminogrande/agent-emin-de`).
- **No push-event deployment:** no tracked GitHub Actions/workflows or repository webhooks were found. Pushing or merging GitHub `main` does not itself update the VPS.
- **GitHub `main` → VPS:** run `sudo /usr/local/bin/swarm-ctl pull` on the VPS. This is separate from Lead's self-update flow.
- **VPS General Lead self-update:** General Lead already owns `agent.emin.de` at `/opt/agent-emin-de`. The deterministic `lead-auto-backup-gate` (`onYield` hook in `src/hooks.mjs` / `src/daemon.mjs`) runs `sudo /usr/local/bin/swarm-ctl apply` whenever `lead` leaves modified files there, which:
  1. Runs `node --check` on `src/*.mjs` plus OptMem and MCP client tests (feeding errors back to the agent if anything fails).
  2. Blocks secrets (`.env`, `.sqlite`, `.pem`, `.key`, `authorized_keys`).
  3. Commits and pushes to `origin/main` (append-only; force-push blocked by `destructive-bash-guard`, rollbacks use `git revert`).
  4. Installs `ops/swarmd.service` and schedules a clean `swarmd` restart in the background, coalescing parallel applies through a lock file and pidfile.
- **Health:** `swarm-ctl` calls `/healthz` through the Unix socket after a restart. It does not probe a public HTTP endpoint, because none exists.

## 7. External Harbor Benchmark Isolation

*Historical receipt. The commit, rewards, and host details below were not re-verified in the current session.*

**WHY:** self-authored episodes can overfit the home repository. Terminal-Bench 2.1 supplies established containerized tasks and independent verifiers, while `bench/harbor-emin/` measures the real `openSwarmDaemon()` rather than Pi CLI or a substitute agent loop.

```text
Harbor on 178.105.82.203
  └─ BaseInstalledAgent (agent_emin_de.py)
       ├─ official Node 22 + pinned source.tar upload
       ├─ driver.mjs -> real openSwarmDaemon()
       ├─ fresh durable data + verifier-visible /app workspace
       ├─ model credentials forwarded by allowlist only
       └─ Harbor verifier + structured outcome receipt
```

The baseline is source commit `77addff`. The task container downloads no repository and needs no GitHub credential. `SWARM_SELF_REPO=/nonexistent-harbor` disables live self-deployment, and production OptMem/durable history is never mounted. Harbor is authoritative for task reward; the driver's `outcome.ok` reports infrastructure completion only after the original Lead submission is `done`, all workers are settled, and no activity remains. Nonzero driver outcomes are recorded before the adapter raises the execution error.

The first smoke uses `terminal-bench/write-compressor` with an explicitly extended timeout, so it is a compatibility run rather than a standard-timeout leaderboard comparison. The official environment baseline passed five oracle tasks with mean reward `1.000` and zero exceptions before any Emin model trial.
