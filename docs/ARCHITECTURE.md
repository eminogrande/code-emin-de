# Architecture, Failover, Guardrails & Smartcard Bridge

## 1. System Overview (`code.emin.de` / `178.105.82.203`)

`pi-durable-swarm` runs as a self-hosting, **open-weights-only** multi-agent daemon (`@earendil-works/pi-durable@1.5.2`) on Ubuntu 24.04 LTS (4 vCPU Intel Xeon Skylake, 7.6 GiB RAM) behind hardware FIDO2/Passkey authentication.

- **Zero bearer tokens:** SSH accepts **only** `sk-ecdsa-sha2-nistp256@openssh.com` (`id_nuri_pcsc_sk_backup`); HTTPS (`code.emin.de`) accepts **only** enrolled hardware Passkeys (`mac-touchid` + `nuri-card-acr39u`). `swarmd` exposes **zero** TCP ports — only a `0600` Unix domain socket (`/home/swarm/.pi-durable/swarm.sock`).
- **Prompt & Skill Discipline (`486` bytes, `~116` tokens):** Every role (`lead`, `planner`, `coder`, `reviewer`, `support`, `social`, `watcher`, `btw`) enforces the exact 4-line `V3` `CAVEMAN + ADHD MODE` prompt (`config/APPEND_SYSTEM.md`) with `enableSkills: false` (`0` skill-leak tokens).
- **Open-Weights Roster (`src/models.mjs`):**
  - `lead` / `planner` / `reviewer` / `reviewerDeep`: `paymentrequired/k3.1-pro` (`max`, 1M context, fixed)
  - `coder`: `deepseek-v4.1-flash-abliterated` (fast: `glm-5.3-flash-abliterated`)
  - `support` / `social`: `glm-5.3-abliterated`
  - `watcher` / `btw`: `deepseek-v4.1-flash-abliterated`
  - System-1 triage (`src/triage.mjs`): `k3.1-pro` through the same public router with deterministic offline fallback
  - Every model ID is discovered and validated through `https://router.paymentrequired.com/v1/models`; no direct upstream provider configuration exists in the daemon.

## 1.1 Durable Multi-Orchestration Control Plane

`SwarmDoc.orchestrations` maps stable orchestration IDs to named Lead conversations. `General` maps to
the existing root conversation for backwards compatibility. Every worker carries `orchestrationId`;
workers spawned by a named Lead inherit it, while existing workers default to `General`.

A UI-created worker has a durable goal, role, mode, conversation, enabled flag, run counter, and schedule.
One-shot workers run immediately and remain manually triggerable. Recurring workers own a registered
`swarm.forever_work` task. Its `tick` commits run metadata, submits bounded work to the same conversation,
then `sleepUntil` the next interval. The harness—not a JavaScript `setInterval`—owns recovery after restart.
Busy workers record `skipped_overlap`; paused workers retain their durable task but receive no submissions.
This avoids token-burning infinite loops and unbounded queued submissions. Creation is capped at 50 named
orchestrations as an organizational boundary, but workers have no software count cap. Finished workers remain
archived history and never block creation; practical concurrency is bounded by VPS memory, provider quotas, and
spend. While General is busy, a normal non-steering Lead prompt atomically creates an independent parallel-inbox
worker and routes its result back to General. Ctrl/Cmd+S explicitly steers the active turn instead.
Role/mode/interval/goal validation is model-free in `src/orchestrations.mjs`; authenticated web routes proxy to the
existing `0600` Unix socket.
Watchers distinguish the latest poll (`lastAction`, including `idle_empty`) from the last real event outcome
(`lastEventAction`), so an empty follow-up tick cannot erase successful triage evidence. Worker shell commands and the
hard test gate clear inherited `NODE_TEST_CONTEXT`, ensuring nested `node --test` invocations execute rather than skip.

## 1.2 Emin Swarm MCP Adapter (`src/swarm-mcp.mjs`)

**Emin Swarm** names the whole system; **Emin Orchestrator** names the General Lead. The `emin-swarm` MCP namespace keeps these control calls distinct from Kimi's own local sessions and background agents.

```text
Kimi Code/Desktop
  └─ local stdio MCP
       └─ system ssh alias (SWARM_MCP_SSH_HOST, default swarm-host)
            └─ remote curl --unix-socket (SWARM_MCP_SOCKET, default /home/swarm/.pi-durable/swarm.sock)
                 └─ existing Pi Durable daemon
```

The adapter reuses the exact socket contract behind `code.emin.de`: `GET /status`, `/orchestrations`, `/workers`, and `/transcript` for status, live activity, and live CoT; `POST /chat` for prompts and steering. It keeps no duplicate UI or daemon state. Prompt submission is always nonblocking (`wait: false`), steering uses `steer: true` and `wait: false`, and clients poll with `swarm_read`. Requests are serialized per bridge to reuse one cold SSH/smartcard connection instead of triggering parallel signing flows.

The socket remains `0600`; MCP adds no daemon or public TCP port, bearer token, or approval layer. Existing SSH access and prompt-as-authorization remain the security boundary. `orchestration:general` resolves to the General Lead. Cancellation skips aborted queued requests and terminates active request process groups; final tool results are bounded to 4 MiB.

## 2. Single-Endpoint PaymentRequired Router (`src/models.mjs`)

The coding tool has exactly one model endpoint: **`https://router.paymentrequired.com/v1`**. LLMGateway, AllModels, DeepSeek, and other upstreams are router implementation details; the daemon receives no URLs or credentials for them. No direct local-model provider is registered.

- **OpenRouter-compatible discovery:** `GET /v1/models` refreshes on daemon startup and then in the background every 60 seconds. Successful responses replace stale fallback IDs exactly; provider-reported context/output limits populate both the runtime registry and worker dropdown. The last known inventory remains available during refresh failures, with errors exposed in status.
- **Fixed orchestrators:** General, named orchestrators, planners, and reviewers always use `paymentrequired/k3.1-pro`, `max` reasoning, and the provider-advertised `1,048,576`-token context. Legacy saved orchestrator overrides are cleared on restart.
- **Selectable workers:** the status-bar dropdown applies to new workers only and persists as `SwarmDoc.workerModelOverride`. `spawn_worker` and durable worker creation also accept a per-worker `modelId`, validated against the live catalog. Existing conversations do not change model retroactively.
- **Router-only failover:** billing/quota/`5xx`/network errors can retry an equivalent model inside the same router, with a five-minute per-model cooldown. Kimi K3.1 Pro fails over only to Kimi K3.1 Pro Highspeed. HTTP `413` / `Request too large` is never blindly retried against another model.
- **One credential:** `ROUTER_PAYMENTREQUIRED_API_KEY` accepts an owner-issued `nuri_sk_*` token. Permissionless callers can use the same `/v1/chat/completions` endpoint with x402 or MPP instead of an access token. Each model stream remains bounded to 120 seconds per attempt.



## 3. Deterministic Zero-LLM Control Plane (`src/commands.mjs`)

Operational slash commands are intercepted at the top of `daemon.chat()` **before** System-1 triage or any LLM call (`llmCalls: 0`, `<50ms` latency). They work even if the PaymentRequired Router is offline:

- `/help` — Command reference (zero-LLM + LLM-routed commands)
- `/status` — Lead model/provider/context %, token & USD spend ledger, active tasks, pending drafts, cron watchers
- `/workers` — Authoritative worker roster (running first, role, model, phase, turns)
- `/hooks` — Registered out-of-core guardrail & lifecycle hooks with live invocation/block/continue/error counters
- `/credits` — Zero-token `GET /v1/models` reachability probe against `router.paymentrequired.com`
- `/model [paymentrequired modelId]` — Show or select the default model for new workers from the live router catalog; the orchestrator remains fixed

## 4. Out-of-Core Guardrail & Lifecycle Hook Registry (`src/hooks.mjs`)

Policy and security invariants live outside `src/daemon.mjs` orchestration inside `HookRegistry`, validated via explicit manifests (`id`, `description`, `priority`, `events`, `enabled`) and wired into `pi-durable`'s `ToolTask` (`beforeTool`, `afterTool`) and `GenerationTask` (`onYield`):

- **Fail-closed `beforeTool`:** If a security hook throws, the tool call is **blocked** and `onError` is notified.
- **Built-in guardrails (`createBuiltinGuardHooks`):**
  1. `readonly-role-guard` (`p10`): blocks `write`/`edit` for `btw`, `reviewer`, `planner`; blocks `bash` for `btw`.
  2. `optmem-lead-only-guard` (`p20`): blocks `memory_note` for non-Lead roles.
  3. `destructive-bash-guard` (`p30`): blocks `rm -rf /`, `rm -fr /`, force-push, `git reset --hard`, `mkfs.`, `dd of=/dev/`, `curl|sh`, `authorized_keys`/`sshd_config`/`ufw disable`.
  4. `subagent-deploy-guard` (`p40`): blocks subagents from running `swarm-ctl apply/reload/rollback` or `git push`.
  5. `draft-only-outbound-guard` (`p50`): blocks outbound SMTP/Resend/SendGrid/X API sends for `support` and `social`.
  6. `coder-hard-test-gate` (`onYield p10`): requires `Verified: PASS` and independently runs real syntax + unit tests in `workspaceDir` before a `coder` worker can finish.
  7. `lead-auto-backup-gate` (`onYield p20`): validates, commits, pushes (append-only), and reloads `/opt/pi-durable-swarm` edits via `swarm-ctl apply`.
- **Extensible:** Custom addons can be passed via `openSwarmDaemon({ hooks: [...] })` or registered at runtime on `daemon.hooks`, and inspected live via `/hooks` or `GET /hooks` on `swarm.sock`.

## 5. Why We Built the Local Smartcard Bridge (`ops/mac-smartcard-bridge.py`)

Two browser/OS boundaries prevent a raw web tab from directly using a T=0 contact smartcard for both WebAuthn and remote SSH:

1. **Safari + T=0 Contact Reader Quirk:** macOS Safari's native WebAuthn sheet only talks USB-HID or T=1 CCID and silently skips T=0 contact readers like `ACS ACR39U ICC Reader` (`ATR=3b119580`). `nuri_pcsc.py` patches `python-fido2` with the `default -> T0 -> T1` ladder so CTAP2 works reliably on `ACR39U`.
2. **WebAuthn RP ID vs OpenSSH `application="ssh:"`:** Browser `navigator.credentials.get()` enforces `rpId = "code.emin.de"`, whereas remote `sshd` servers (`nuri.com`, `sign.nuri.com`, etc.) verify an ECDSA-SK signature over `SHA256("ssh:")` + the raw `SSH_MSG_USERAUTH_REQUEST` packet.

### How the Click-to-Sign Bridge Works (Zero Key Export)

```text
[VPS: ssh nuri.com]
   └─ ops/ssh-pcsc-sk-provider.c -> src/vps-ssh-sk-helper.mjs
        └─ POST http://127.0.0.1:3001/internal/ssh-sign/request (blocks)
             └─ [Browser: https://code.emin.de] shows:
                "SSH request: ssh nuri.com ... [Sign with Smartcard] [Deny]"
                  └─ User clicks [Sign with Smartcard]
                       └─ POST http://127.0.0.1:4199/ssh-sign (CORS locked to https://code.emin.de)
                            └─ ops/mac-smartcard-bridge.py -> physical Nuri Smartcard (ACR39U)
                                 └─ Returns ONLY one-time (sig_r, sig_s, counter) -> ssh connects!
```

- **Zero private keys leave the card:** `/home/swarm/.ssh/id_nuri_pcsc_sk_backup` on the VPS is only the public key handle stub (`ECDSA-SK`), useless without physical card presence + browser click.
- **Zero silent background SSH:** If `code.emin.de` is closed or you click `Deny`, the VPS cannot open an SSH session. `ControlPersist 15m` reuses an approved connection for 15 minutes so follow-up commands don't spam prompts.
- **Same local daemon (`127.0.0.1:4199`)** also exposes `/webauthn-create` and `/webauthn-get` (`rpId` pinned strictly to `code.emin.de`) so Safari can enroll and unlock `code.emin.de` directly with the `ACR39U` smartcard.
- **Reproducible Mac install (`launchd`):** run `./ops/install-mac-smartcard-bridge.sh` (installs `ops/de.emin.code.smartcard-bridge.plist` -> `~/Library/LaunchAgents/` and verifies `http://127.0.0.1:4199/healthz`).

## 6. VPS-First Self-Improvement + Append-Only GitHub Backup

Production installs must retain `jsdom` as a runtime dependency (`src/markdown.mjs`), and `/opt/pi-durable-swarm` must remain writable by the `swarm` service account for `git pull`, dependency installation, and deploy checks.

- Live repo on VPS: `/opt/pi-durable-swarm` (pushing via single-repo deploy key to `eminogrande/code-emin-de`).
- **No push-event deployment:** no tracked GitHub Actions/workflows or repository webhooks were found. Pushing or merging GitHub `main` does not itself update the VPS.
- **GitHub `main` → VPS:** run `sudo /usr/local/bin/swarm-ctl pull` on the VPS. This is separate from Lead's self-update flow.
- **VPS General Lead self-update:** General Lead already owns `code.emin.de` at `/opt/pi-durable-swarm`. The deterministic `lead-auto-backup-gate` (`onYield` hook in `src/hooks.mjs` / `src/daemon.mjs`) runs `sudo /usr/local/bin/swarm-ctl apply` whenever `lead` leaves modified files there, which:
  1. Runs `node --check` on `src/*.mjs` and unit tests (feeding errors back to the agent if anything fails).
  2. Blocks secrets (`.env`, `.sqlite`, `.pem`, `.key`, `authorized_keys`).
  3. Commits and pushes to `origin/main` (append-only; force-push blocked by `destructive-bash-guard`, rollbacks use `git revert`).
  4. Reloads `swarm-web` immediately and schedules `swarmd` restart cleanly after the HTTP response finishes.


## 7. External Harbor Benchmark Isolation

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
