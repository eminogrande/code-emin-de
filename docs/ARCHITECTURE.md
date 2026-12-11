# Architecture, Failover, Guardrails & Unix Socket

**How to read this.** Sections 0–5 describe behavior verifiable in this repository's code and tests. Sections 6–7 record deployment and benchmark history that was not re-verified in the current session; treat them as provenance, not current proof. [`README.md`](../README.md) is the short current-truth summary.

## 0. Target Operating Model

The target is one master brain with durable project orchestrators, parallel workers, and master-owned jobs. The tree below separates existing infrastructure from planned recall and session-lifecycle work.

![Target architecture](target-tree.svg)

Diagram source: [`target-tree.mmd`](target-tree.mmd). The committed SVG renders without Mermaid support.

The master and project orchestrators are the only shared-memory writers. Workers and scheduled jobs remain read-only. External MCP tools are deferred and master-only by default; no service is configured yet. The next implementation is unified recall, followed by repository handoffs and weekly master reset. Three jobs move first: daily blog, mention watch, and provider-credit checks. See the [delivery plan](../README.md#seven-step-delivery-plan) for the full sequence.

The proposed deployment path is a self-hosted GitHub runner on the VPS: pushes to `main` run tests and deploy without weakening card-only SSH or opening an inbound webhook. This is not installed or approved yet.

## 1. System Overview (`code.emin.de` / `178.105.82.203`)

`pi-durable-swarm` runs as a self-hosting, **open-weights-only** multi-agent daemon (`@earendil-works/pi-durable@1.5.2`) on Ubuntu 24.04 LTS (4 vCPU Intel Xeon Skylake, 7.6 GiB RAM). It is **CLI-only**: there is no browser chat, passkey login, image upload, built-in wallet, x402 tool store, `swarm-web` service, Caddy site, or Click-to-Sign bridge.

- **Zero bearer tokens, zero daemon TCP ports:** `swarmd` listens only on a `0600` Unix domain socket (`/home/swarm/.pi-durable/swarm.sock`). The `swarm` CLI and the stdio MCP adapter reach it over that socket.
- **Hardware-only SSH:** `sshd` accepts **only** `sk-ecdsa-sha2-nistp256@openssh.com` (`id_nuri_pcsc_sk_backup`); the private key never leaves the physical Nuri card. SSH is the only remote transport.
- **Prompt & skill discipline (`613` bytes in `config/APPEND_SYSTEM.md`, `~153` tokens):** every role (`lead`, `planner`, `coder`, `reviewer`, `support`, `social`, `watcher`, `btw`) enforces the exact `V12` slim skeleton prompt floor (`config/APPEND_SYSTEM.md`) with `enableSkills: false` (`0` skill-leak tokens). Skill playbooks are an explicit, per-conversation pin, never a global dump.
- **Open-weights roster (`src/models.mjs`):**
  - `lead` / `planner` / `reviewer` / `reviewerDeep`: `paymentrequired/k3.1-pro` (`max`, 1M context, fixed)
  - `coder`: `deepseek-v4.1-flash-abliterated` (fast: `glm-5.3-flash-abliterated`)
  - `support` / `social`: `glm-5.3-abliterated`
  - `watcher` / `btw`: `deepseek-v4.1-flash-abliterated`
  - System-1 triage (`src/triage.mjs`): `k3.1-pro` through the same public router with deterministic offline fallback
  - Every model ID is discovered and validated through `https://router.paymentrequired.com/v1/models`; no direct upstream provider configuration exists in the daemon.

## 1.1 Durable Multi-Orchestration Control Plane

`SwarmDoc.orchestrations` maps stable orchestration IDs to named Lead conversations. `General` maps to the existing root conversation for backwards compatibility. Every worker carries `orchestrationId`; workers spawned by a named Lead inherit it, while existing workers default to `General`.

A CLI- or socket-created worker has a durable goal, role, mode, conversation, enabled flag, run counter, and schedule. One-shot workers run immediately and remain manually triggerable through the `swarm` CLI or `POST /orchestration-worker`. Recurring workers own a registered `swarm.forever_work` task. Its `tick` commits run metadata, submits bounded work to the same conversation, then `sleepUntil` the next interval. The harness—not a JavaScript `setInterval`—owns recovery after restart. Busy workers record `skipped_overlap`; paused workers retain their durable task but receive no submissions. This avoids token-burning infinite loops and unbounded queued submissions. Creation is capped at 50 named orchestrations as an organizational boundary, but workers have no software count cap. Finished workers remain archived history and never block creation; practical concurrency is bounded by VPS memory, provider quotas, and spend.

While General is busy, a normal non-steering Lead prompt atomically creates an independent parallel-inbox worker and routes its result back to General. `swarm steer <workerId> "..."` (or `POST /chat` with `steer: true`) explicitly steers the active turn instead. Role/mode/interval/goal validation is model-free in `src/orchestrations.mjs`. All control paths — the CLI, the MCP adapter, and any local script — call the same `0600` Unix socket; there is no HTTP web tier in between.

Watchers distinguish the latest poll (`lastAction`, including `idle_empty`) from the last real event outcome (`lastEventAction`), so an empty follow-up tick cannot erase successful triage evidence. Worker shell commands and the hard test gate clear inherited `NODE_TEST_CONTEXT`, ensuring nested `node --test` invocations execute rather than skip.

## 1.2 Emin Swarm MCP Adapter (`src/swarm-mcp.mjs`)

**Emin Swarm** names the whole system; **Emin Orchestrator** names the General Lead. The `emin-swarm` MCP namespace keeps these control calls distinct from Kimi's own local sessions and background agents.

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

## 2. Single-Endpoint PaymentRequired Router (`src/models.mjs`)

The coding tool has exactly one model endpoint: **`https://router.paymentrequired.com/v1`**. LLMGateway, AllModels, DeepSeek, and other upstreams are router implementation details; the daemon receives no URLs or credentials for them. No direct local-model provider is registered.

- **OpenRouter-compatible discovery:** `GET /v1/models` refreshes on daemon startup and then in the background every 60 seconds. Successful responses replace stale fallback IDs exactly; provider-reported context/output limits populate both the runtime registry and worker model selection. The last known inventory remains available during refresh failures, with errors exposed in status.
- **Fixed orchestrators:** General, named orchestrators, planners, and reviewers always use `paymentrequired/k3.1-pro`, `max` reasoning, and the provider-advertised `1,048,576`-token context. Legacy saved orchestrator overrides are cleared on restart.
- **Selectable workers:** `/model <provider> <modelId>` (or `POST /model` on the Unix socket) sets the default for new workers and persists as `SwarmDoc.workerModelOverride`. `spawn_worker` and durable worker creation also accept a per-worker `modelId`, validated against the live catalog. Existing conversations do not change model retroactively.
- **Router-only failover:** billing/quota/`5xx`/network errors can retry an equivalent model inside the same router, with a five-minute per-model cooldown. Kimi K3.1 Pro fails over only to Kimi K3.1 Pro Highspeed. HTTP `413` / `Request too large` is never blindly retried against another model.
- **One credential:** `ROUTER_PAYMENTREQUIRED_API_KEY` accepts an owner-issued `nuri_sk_*` token. Separately, permissionless clients can call the router's `/v1/chat/completions` endpoint with x402 or MPP instead of an access token; that is router access control, not a daemon-side wallet or tool store. Each model stream remains bounded to 120 seconds per attempt.

## 3. Deterministic Zero-LLM Control Plane (`src/commands.mjs`)

Operational slash commands are intercepted at the top of `daemon.chat()` **before** System-1 triage or any LLM call (`llmCalls: 0`, `<50ms` latency). They work even if the PaymentRequired Router is offline:

- `/help` — Command reference (zero-LLM + LLM-routed commands)
- `/status` — Lead model/provider/context %, token & USD spend ledger, active tasks, pending drafts, cron watchers
- `/workers` — Authoritative worker roster (running first, role, model, phase, turns)
- `/hooks` — Registered out-of-core guardrail & lifecycle hooks with live invocation/block/continue/error counters
- `/credits` — Zero-token `GET /v1/models` reachability probe against `router.paymentrequired.com`
- `/model <provider> <modelId>` — Show or select the default model for new workers from the live router catalog; the orchestrator remains fixed

## 4. Out-of-Core Guardrail & Lifecycle Hook Registry (`src/hooks.mjs`)

Policy and security invariants live outside `src/daemon.mjs` orchestration inside `HookRegistry`, validated via explicit manifests (`id`, `description`, `priority`, `events`, `enabled`) and wired into `pi-durable`'s `ToolTask` (`beforeTool`, `afterTool`) and `GenerationTask` (`onYield`):

- **Fail-closed `beforeTool`:** If a security hook throws, the tool call is **blocked** and `onError` is notified.
- **Built-in guardrails (`createBuiltinGuardHooks`):**
  1. `readonly-role-guard` (`p10`): blocks `write`/`edit` for `btw`, `reviewer`, `planner`; blocks `bash` for `btw`.
  2. `optmem-lead-only-guard` (`p20`): blocks `memory_note` for every role except `lead` and named `orchestrator` sessions.
  3. `destructive-bash-guard` (`p30`): blocks `rm -rf /`, `rm -fr /`, force-push, `git reset --hard`, `mkfs.`, `dd of=/dev/`, `curl|sh`, `authorized_keys`/`sshd_config`/`ufw disable`.
  4. `subagent-deploy-guard` (`p40`): blocks subagents from running `swarm-ctl apply/reload/rollback` or `git push`.
  5. `draft-only-outbound-guard` (`p50`): blocks outbound SMTP/Resend/SendGrid/X API sends for `support` and `social`.
  6. `coder-hard-test-gate` (`onYield p10`): requires `Verified: PASS` and independently runs real syntax + unit tests in `workspaceDir` before a `coder` worker can finish.
  7. `lead-auto-backup-gate` (`onYield p20`): validates, commits, pushes (append-only), and reloads `/opt/pi-durable-swarm` edits via `swarm-ctl apply`.
- **Extensible:** Custom addons can be passed via `openSwarmDaemon({ hooks: [...] })` or registered at runtime on `daemon.hooks`, and inspected live via `/hooks` or `GET /hooks` on `swarm.sock`.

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

`/opt/pi-durable-swarm` must remain writable by the `swarm` service account for `git pull`, dependency installation, and deploy checks. The daemon has no browser assets; `src/markdown.mjs` is gone. `jsdom` remains listed only for the historical UI benchmark adapters in `src/harness-bench.mjs`, not for `swarmd`.

- Live repo on VPS: `/opt/pi-durable-swarm` (pushing via single-repo deploy key to `eminogrande/code-emin-de`).
- **No push-event deployment:** no tracked GitHub Actions/workflows or repository webhooks were found. Pushing or merging GitHub `main` does not itself update the VPS.
- **GitHub `main` → VPS:** run `sudo /usr/local/bin/swarm-ctl pull` on the VPS. This is separate from Lead's self-update flow.
- **VPS General Lead self-update:** General Lead already owns `code.emin.de` at `/opt/pi-durable-swarm`. The deterministic `lead-auto-backup-gate` (`onYield` hook in `src/hooks.mjs` / `src/daemon.mjs`) runs `sudo /usr/local/bin/swarm-ctl apply` whenever `lead` leaves modified files there, which:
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
  └─ BaseInstalledAgent (emin_agent.py)
       ├─ official Node 22 + pinned source.tar upload
       ├─ driver.mjs -> real openSwarmDaemon()
       ├─ fresh durable data + verifier-visible /app workspace
       ├─ model credentials forwarded by allowlist only
       └─ Harbor verifier + structured outcome receipt
```

The baseline is source commit `77addff`. The task container downloads no repository and needs no GitHub credential. `SWARM_SELF_REPO=/nonexistent-harbor` disables live self-deployment, and production OptMem/durable history is never mounted. Harbor is authoritative for task reward; the driver's `outcome.ok` reports infrastructure completion only after the original Lead submission is `done`, all workers are settled, and no activity remains. Nonzero driver outcomes are recorded before the adapter raises the execution error.

The first smoke uses `terminal-bench/write-compressor` with an explicitly extended timeout, so it is a compatibility run rather than a standard-timeout leaderboard comparison. The official environment baseline passed five oracle tasks with mean reward `1.000` and zero exceptions before any Emin model trial.
