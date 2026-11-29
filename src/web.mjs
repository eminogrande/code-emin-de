#!/usr/bin/env -S node --no-warnings
import { randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unixRpc } from "./cli.mjs";
import { ID_RE, MAX_BODY_BYTES, storeImages } from "./image-util.mjs";
import { renderMarkdown } from "./markdown.mjs";
import { openPasskeyStore } from "./webauthn.mjs";

const DEFAULT_DATA_DIR = process.env.SWARM_DATA_DIR || join(homedir(), ".pi-durable");
const DEFAULT_SOCK = process.env.SWARM_SOCK || join(DEFAULT_DATA_DIR, "swarm.sock");
const DEFAULT_AUTH_DB = process.env.SWARM_AUTH_DB || join(DEFAULT_DATA_DIR, "webauthn.sqlite");
const DEFAULT_BRIDGE_SECRET_FILE = process.env.SWARM_BRIDGE_SECRET_FILE || join(DEFAULT_DATA_DIR, "ssh-bridge.secret");
const RP_ID = process.env.WEBAUTHN_RP_ID || "code.emin.de";
const ORIGIN = process.env.WEBAUTHN_ORIGIN || `https://${RP_ID}`;
const ORIGINS_ENV = (process.env.WEBAUTHN_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const PORT = Number(process.env.SWARM_WEB_PORT || "3001");
const COOKIE_NAME = ORIGIN.startsWith("https://") ? "__Host-s" : "swarm_s";

function buildAllowedOrigins(defaultRpId, defaultOrigin, extraOrigins = []) {
  const byHost = new Map();
  const add = (orig, explicitRpId) => {
    try {
      const u = new URL(orig);
      const rp = explicitRpId || u.hostname;
      byHost.set(u.host.toLowerCase(), { rpId: rp, origin: u.origin });
      byHost.set(u.hostname.toLowerCase(), { rpId: rp, origin: u.origin });
    } catch {}
  };
  add(defaultOrigin, defaultRpId);
  for (const orig of extraOrigins) add(orig);
  return { byHost, fallback: { rpId: defaultRpId, origin: defaultOrigin } };
}

function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

async function readJsonLimited(req, maxBytes = 65_536) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw new Error("Payload too large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function extOf(mimeType) {
  return mimeType === "image/jpeg" ? "jpg" : String(mimeType).replace("image/", "");
}

function sessionCookieHeader(token, maxAgeSec = 14 * 86_400) {
  const secure = ORIGIN.startsWith("https://") ? "; Secure" : "";
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:4199; img-src 'self' data: blob: https: http:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
};

function renderSolarizedGate({ enrollToken = "", enrollLabel = "", brand = RP_ID } = {}) {
  const mode = enrollToken ? "enroll" : "login";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#fdf6e3">
<title>${brand}</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E🤔%3C/text%3E%3C/svg%3E">
<style>
:root{--paper:#fdf6e3;--paper-2:#eee8d5;--rule:#ddd6c1;--heading:#002b36;--ink:#073642;--muted:#4f646b;--accent:#b58900}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--paper);color:var(--ink);font:1.125rem/1.6 ui-sans-serif,system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased;padding:1.5rem}
main{text-align:center;max-width:26rem;display:flex;flex-direction:column;gap:.65rem;align-items:center}
.row{display:flex;gap:.6rem;flex-wrap:wrap;justify-content:center}
button{appearance:none;background:var(--paper-2);color:var(--heading);border:1px solid var(--rule);padding:.72rem 1.25rem;font:inherit;cursor:pointer;border-radius:3px}
button:hover{border-color:var(--accent)}
p{margin:.4rem 0 0;color:var(--muted);font-size:.95rem;min-height:1.5em}
</style>
</head>
<body>
<main>
  <div class="row">
    <button id="go" autofocus>${mode === "enroll" ? `Enroll passkey (${enrollLabel.replace(/[<>&"]/g, "")})` : "Unlock with passkey"}</button>
    <button id="cardBtn" style="display:none">${mode === "enroll" ? "Enroll Nuri Smartcard (ACR39U)" : "Unlock with Nuri Smartcard"}</button>
  </div>
  <p id="msg"></p>
</main>
<script>
const MODE = ${JSON.stringify(mode)};
const ENROLL = ${JSON.stringify(enrollToken)};
const BRIDGE = 'http://127.0.0.1:4199';
const b64ToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
const bufToB64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const btn = document.getElementById('go');
const cardBtn = document.getElementById('cardBtn');
const msg = document.getElementById('msg');

// Detect local Nuri PC/SC bridge on Mac (127.0.0.1:4199) so ACR39U contact card works in Safari!
fetch(BRIDGE + '/healthz').then(r => r.ok ? r.json() : null).then(d => {
  if (d && d.ok && d.readers && d.readers.length) cardBtn.style.display = '';
}).catch(() => {});

btn.onclick = async () => {
  btn.disabled = true;
  msg.textContent = '';
  try {
    if (MODE === 'enroll') {
      const r1 = await fetch('/auth/register/options', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ token: ENROLL })
      });
      const opt = await r1.json();
      if (!r1.ok) throw new Error(opt.error || 'Denied');
      opt.challenge = b64ToBuf(opt.challenge);
      opt.user.id = b64ToBuf(opt.user.id);
      opt.excludeCredentials = (opt.excludeCredentials || []).map(c => ({ ...c, id: b64ToBuf(c.id) }));
      const cred = await navigator.credentials.create({ publicKey: opt });
      const r2 = await fetch('/auth/register/verify', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          id: cred.id,
          type: cred.type,
          response: {
            clientDataJSON: bufToB64(cred.response.clientDataJSON),
            attestationObject: bufToB64(cred.response.attestationObject),
            transports: cred.response.getTransports ? cred.response.getTransports() : []
          }
        })
      });
      const v = await r2.json();
      if (!r2.ok) throw new Error(v.error || 'Enroll failed');
      location.replace('/');
    } else {
      const r1 = await fetch('/auth/login/options', { method: 'POST' });
      const opt = await r1.json();
      if (!r1.ok) throw new Error(opt.error || 'Locked');
      opt.challenge = b64ToBuf(opt.challenge);
      opt.allowCredentials = (opt.allowCredentials || []).map(c => ({ ...c, id: b64ToBuf(c.id) }));
      const cred = await navigator.credentials.get({ publicKey: opt });
      const r2 = await fetch('/auth/login/verify', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          id: cred.id,
          type: cred.type,
          response: {
            clientDataJSON: bufToB64(cred.response.clientDataJSON),
            authenticatorData: bufToB64(cred.response.authenticatorData),
            signature: bufToB64(cred.response.signature)
          }
        })
      });
      const v = await r2.json();
      if (!r2.ok) throw new Error(v.error || 'Denied');
      location.replace('/');
    }
  } catch (e) {
    msg.textContent = e.message || String(e);
    btn.disabled = false;
  }
};

cardBtn.onclick = async () => {
  cardBtn.disabled = true;
  msg.textContent = 'Reading Nuri Smartcard…';
  try {
    if (MODE === 'enroll') {
      const r1 = await fetch('/auth/register/options', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ token: ENROLL })
      });
      const opt = await r1.json();
      if (!r1.ok) throw new Error(opt.error || 'Denied');
      const signed = await (await fetch(BRIDGE + '/webauthn-create', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ options: opt, reader: 'ACR39' })
      })).json();
      if (signed.error) throw new Error(signed.error);
      const r2 = await fetch('/auth/register/verify', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(signed)
      });
      const v = await r2.json();
      if (!r2.ok) throw new Error(v.error || 'Enroll failed');
      location.replace('/');
    } else {
      const r1 = await fetch('/auth/login/options', { method: 'POST' });
      const opt = await r1.json();
      if (!r1.ok) throw new Error(opt.error || 'Locked');
      const signed = await (await fetch(BRIDGE + '/webauthn-get', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ options: opt, reader: 'ACR39' })
      })).json();
      if (signed.error) throw new Error(signed.error);
      const r2 = await fetch('/auth/login/verify', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(signed)
      });
      const v = await r2.json();
      if (!r2.ok) throw new Error(v.error || 'Denied');
      location.replace('/');
    }
  } catch (e) {
    msg.textContent = e.message || String(e);
    cardBtn.disabled = false;
  }
};
</script>
</body>
</html>`;
}

function renderMinimalChat() {
  const brand = (arguments[0] && arguments[0].brand) || RP_ID;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#fdf6e3">
<title>${brand}</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E🤔%3C/text%3E%3C/svg%3E">
<style>
:root{--paper:#fdf6e3;--paper-2:#eee8d5;--rule:#ddd6c1;--heading:#002b36;--ink:#073642;--muted:#4f646b;--accent:#b58900}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--paper);color:var(--ink);font:1.125rem/1.62 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
body{display:flex;flex-direction:column;max-width:48rem;margin:0 auto;padding:0 1.25rem}
#log{flex:1;overflow-y:auto;padding:2rem 0 1.25rem;display:flex;flex-direction:column;gap:1.35rem}
.m{word-break:break-word}
.m::before{display:block;font-size:.68rem;font-weight:650;letter-spacing:.06em;text-transform:uppercase;margin-bottom:.2rem}
.m.u{white-space:pre-wrap;background:var(--paper-2);border:1px solid var(--rule);border-left:3px solid var(--accent);border-radius:.55rem;padding:.55rem .75rem;max-width:88%;align-self:flex-end}
.m.u::before{content:"You";color:var(--heading)}
.m.u p,.m.u ul,.m.u ol,.m.u blockquote,.m.u pre,.m.u .cb,.m.u .mmd,.m.u .table-scroll{margin:.45rem 0}
.m.u li{margin:.15rem 0}
.m.u>:first-child{margin-top:0}
.m.u>:last-child{margin-bottom:0}
.m.a::before{content:"Kimi";color:var(--muted)}
.m.a.err::before{content:"System"}
.a{color:var(--heading)}
.a>:first-child{margin-top:0}
.a p,.a ul,.a ol,.a blockquote,.a table,.a .cb,.a .mmd,.a .table-scroll{margin:.55rem 0}
.a h1,.a h2,.a h3,.a h4{line-height:1.3;margin:1rem 0 .4rem;color:var(--heading)}
.a h1{font-size:1.4em}.a h2{font-size:1.22em}.a h3{font-size:1.08em}
.a ul,.a ol{padding-left:1.4rem}
.a li{margin:.2rem 0}
.a blockquote{margin-left:0;padding:.15rem .9rem;border-left:3px solid var(--accent);color:var(--muted)}
.table-scroll{display:block;width:100%;max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch}
.a table{border-collapse:collapse;font-size:.95em;display:table;table-layout:auto;width:max-content;min-width:100%;max-width:none;margin:0}
.a th,.a td{border:1px solid var(--rule);padding:.35rem .6rem;text-align:left;vertical-align:top;white-space:normal;word-break:normal;overflow-wrap:normal;hyphens:none}
.a th:first-child,.a td:first-child{white-space:nowrap}
.a th{background:var(--paper-2)}
.a hr{border:0;border-top:1px solid var(--rule);margin:1rem 0}
.a a{color:var(--accent)}
.cb{position:relative}
.mmd-toggle{appearance:none;background:var(--paper);color:var(--muted);border:1px solid var(--rule);font:0.72em/1 ui-sans-serif,system-ui,sans-serif;padding:.28rem .5rem;border-radius:3px;cursor:pointer;opacity:.75}
.mmd-toggle:hover{opacity:1;border-color:var(--accent)}
.mmd{position:relative;border:1px solid var(--rule);border-radius:3px;padding:.5rem}
.mmd .mmd-toggle{margin:0 0 .35rem;display:inline-block}
.mmd-out{overflow-x:auto}
.mmd-out svg{max-width:100%;height:auto}
.mmd-err{border-color:#cb4b16}
.mmd-msg{color:#cb4b16;font-size:.9em;margin:.35rem 0 0}
/* --- sidebars --- */
body{display:grid;grid-template-columns:13.5rem minmax(0,1fr) 15.5rem;max-width:none;height:100dvh;padding:0}
main{display:flex;flex-direction:column;min-width:0;max-width:48rem;margin:0 auto;padding:0 1.25rem;width:100%;height:100dvh}
aside{overflow-y:auto;overscroll-behavior:contain;font-size:.86rem;padding:.85rem .7rem 1.5rem;background:#f7f0dc}
#leftCol{border-right:1px solid var(--rule)}
#rightCol{border-left:1px solid var(--rule)}
aside h2{margin:0 0 .5rem;font-size:.7rem;letter-spacing:.09em;text-transform:uppercase;color:var(--muted);font-weight:600}
.sect{margin-bottom:1.1rem}
.tgt{display:block;width:100%;text-align:left;appearance:none;background:transparent;color:var(--ink);border:1px solid transparent;border-radius:3px;padding:.35rem .45rem;font:inherit;cursor:pointer;margin-bottom:.15rem}
.tgt:hover{border-color:var(--rule)}
.tgt[aria-current="true"]{background:var(--paper);border-color:var(--accent);color:var(--heading)}
.tgt .tname{display:block;font-weight:600}
.tgt .tmeta{display:block;color:var(--muted);font-size:.78rem;word-break:break-all}
#agents{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.4rem}
.wk{border:1px solid var(--rule);border-radius:3px;padding:.4rem .5rem;background:var(--paper)}
.wk .wtop{display:flex;align-items:center;gap:.35rem}
.wk .wrole{font-weight:600;word-break:break-all}
.wk .wsub{color:var(--muted);font-size:.76rem;display:block;word-break:break-all}
.wk .werr{color:#cb4b16}
.dot{width:.5rem;height:.5rem;border-radius:50%;flex:none;background:var(--muted)}
.s-running .dot{background:#859900;animation:pulse 1.4s ease-in-out infinite}
.s-failed .dot,.s-failed_turn_limit .dot{background:#cb4b16}
.s-idle_done .dot{background:#93a1a1}
.s-idle .dot{background:#93a1a1}
@keyframes pulse{50%{opacity:.25}}
.empty{color:var(--muted);font-size:.8rem;margin:.2rem 0}
aside a{color:var(--accent)}
#topbar{display:none;grid-column:1/-1;align-items:center;justify-content:space-between;gap:.5rem;padding:.45rem .7rem;border-bottom:1px solid var(--rule);background:var(--paper-2)}
#topbar button{appearance:none;background:var(--paper);color:var(--heading);border:1px solid var(--rule);border-radius:3px;padding:.3rem .6rem;font:inherit;font-size:.85rem;cursor:pointer}
#topbar .brand{font-size:.8rem;color:var(--muted)}
#backdrop{background:#002b3655;z-index:8}
@media (max-width:959px){
  body{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}
  main{grid-row:2;padding:0 1rem}
  #topbar{display:flex}
  aside{position:fixed;top:0;bottom:0;width:15rem;z-index:9;background:var(--paper);box-shadow:0 0 12px #002b3633;transition:transform .18s ease;padding-top:3rem}
  #leftCol{left:0;transform:translateX(-102%);border-right:1px solid var(--rule)}
  #rightCol{right:0;transform:translateX(102%);border-left:1px solid var(--rule)}
  aside.open{transform:none}
  #backdrop[hidden]{display:none}
}
.hljs-comment,.hljs-quote{color:#93a1a1;font-style:italic}
.hljs-keyword,.hljs-selector-tag,.hljs-literal{color:#859900}
.hljs-string,.hljs-attr{color:#2aa198}
.hljs-number,.hljs-built_in{color:#d33682}
.hljs-title,.hljs-name{color:#268bd2}
pre,code{font:0.92em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--paper-2)}
code{padding:.1em .3em;border-radius:2px}
pre{padding:.75rem .9rem;overflow-x:auto;border-left:2px solid var(--rule);margin:.5rem 0}
#sshBar{display:none;padding:.65rem .85rem;background:var(--paper-2);border-top:1px solid var(--accent);font-size:.96rem;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap}
#sshBar button{appearance:none;background:var(--paper);color:var(--heading);border:1px solid var(--rule);padding:.32rem .75rem;font:inherit;cursor:pointer;border-radius:3px}
#sshBar button:hover{border-color:var(--accent)}
.m.err{color:#dc322f;font-size:.9rem}
#statusBar{display:flex;flex-wrap:nowrap;white-space:nowrap;overflow-x:auto;gap:.35rem .65rem;align-items:center;padding:.3rem 0;border-top:1px solid var(--rule);font-size:.75rem;color:var(--muted)}
#statusBar[hidden]{display:none}
#statusBar .sb-model{flex:0 1 auto;min-width:0;max-width:19rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--heading);font-weight:600}
#statusBar select.sb-model{appearance:none;background:var(--paper);border:1px solid var(--rule);border-radius:2px;font:inherit;color:var(--heading);font-weight:600;padding:0 .2rem;max-width:19rem;min-width:0}
#archived{margin-top:.6rem}
.cb .copy{position:absolute;top:.35rem;right:.4rem;appearance:none;border:1px solid var(--rule);border-radius:3px;background:var(--paper);color:var(--muted);font:inherit;font-size:.72rem;padding:.2rem .45rem;cursor:pointer}
.cb .copy:hover,.cb .copy:focus-visible{color:var(--heading);border-color:var(--accent)}
.mini-form{display:flex;flex-direction:column;gap:.4rem;margin:.6rem 0}
.mini-form input,.mini-form select,.mini-form textarea{box-sizing:border-box;width:100%;border:1px solid var(--rule);border-radius:3px;background:var(--paper);color:var(--ink);font:inherit;font-size:.8rem;padding:.35rem;resize:vertical}
.mini-form button,.wk button,#toggle-worker-form{appearance:none;border:1px solid var(--rule);border-radius:3px;background:var(--paper);color:var(--heading);font:inherit;font-size:.78rem;padding:.3rem .45rem;cursor:pointer}
.mini-form button:hover,.wk button:hover,#toggle-worker-form:hover{border-color:var(--accent)}
.mini-form label{font-size:.75rem;color:var(--muted)}
.mini-form label input{width:4.5rem;margin:0 .25rem}
.tgroup{font-size:.66rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:.65rem 0 .2rem;padding-left:.15rem}
.tmeta-row{display:flex;align-items:center;gap:.35rem;font-size:.72rem;color:var(--muted)}
.tbadge{border:1px solid var(--rule);border-radius:2px;padding:0 .25rem;font-size:.65rem;text-transform:uppercase}
#orch-more,#edit-orch-box{margin:.35rem 0}
#orch-more summary,#edit-orch-box summary{cursor:pointer;color:var(--muted);font-size:.74rem;user-select:none}
#orch-more .mini-fields{display:flex;flex-direction:column;gap:.35rem;margin-top:.35rem}
.wk .wactions{display:flex;gap:.35rem;margin-top:.35rem}
.wk .wgoal{font-size:.72rem;color:var(--muted);margin-top:.25rem;white-space:pre-wrap}
.cot,.wcot{border:1px solid var(--rule);border-left:3px solid var(--accent);border-radius:3px;background:var(--paper-2);margin:0 0 .5rem;font-size:.82rem;color:var(--muted)}
.wcot{margin:.35rem 0 0;font-size:.74rem}
.cot summary,.wcot summary{cursor:pointer;padding:.28rem .5rem;font-weight:600;color:var(--heading);user-select:none}
.cot[data-live="1"],.wcot[data-live="1"]{border-left-color:#859900}
.cot-body{padding:.25rem .55rem .45rem;border-top:1px solid var(--rule);white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;max-height:16rem;overflow-y:auto}
.wcot .cot-body{max-height:10rem;padding:.2rem .4rem .35rem}
.cot-tools{margin:0 0 .35rem;padding-left:1.1rem;font-size:.94em;color:var(--ink)}
.cot-tools li{margin:.12rem 0;word-break:break-all}
#archived summary{cursor:pointer;color:var(--muted);font-size:.75rem;letter-spacing:.06em;text-transform:uppercase}
#archive{list-style:none;margin:.4rem 0 0;padding:0;display:flex;flex-direction:column;gap:.3rem}
#archive .wsub{color:var(--muted);font-size:.75rem;display:block}
#archive .werr{color:#cb4b16;font-size:.75rem;display:block}
#statusBar select.sb-model:disabled{opacity:.55}
#statusBar .sb-err{color:#dc322f;max-width:20rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#statusBar .sb-num{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums}
#statusBar .warn{color:var(--accent)}
#statusBar .bad{color:#dc322f}
#statusBar .sb-workers{flex:none;border:1px solid var(--rule);border-radius:2px;padding:0 .35rem}
#statusBar .sb-workers.live{border-color:#2aa198;color:#2aa198}
#statusBar .sb-workers.bad{border-color:#dc322f}
form{padding:.75rem 0 1.25rem;border-top:1px solid var(--rule);transition:border-color .15s ease,background-color .15s ease}
form.drop-active{border-top-color:#2aa198;background:var(--paper-2)}
textarea{width:100%;border:0;outline:0;background:transparent;color:var(--heading);font:inherit;resize:none;max-height:12rem;padding:0;margin:0}
textarea::placeholder{color:var(--muted);opacity:.65}
#composer-row{display:flex;gap:.5rem;align-items:flex-start}
#composer-row textarea{flex:1;min-width:0}
#pending-images{display:flex;gap:.5rem;flex-wrap:wrap;padding-bottom:.5rem}
#pending-images[hidden]{display:none}
#pending-images figure{margin:0;position:relative;width:5rem;text-align:center}
#pending-images figure.file-chip{width:auto;min-width:5rem;max-width:10rem;padding:.35rem .5rem;border:1px solid var(--rule);border-radius:.35rem;background:var(--paper-2)}
#pending-images .file-badge{font:600 .58rem/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--heading)}
#pending-images img{width:5rem;height:4rem;object-fit:cover;border-radius:.35rem;border:1px solid var(--rule);display:block}
#pending-images figcaption{font-size:.6rem;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pending-images .rm{position:absolute;top:-.35rem;right:-.35rem;width:1.15rem;height:1.15rem;line-height:1;border-radius:50%;border:1px solid var(--rule);background:var(--paper);color:var(--heading);cursor:pointer;font-size:.85rem;padding:0}
#attach-status{margin:.35rem 0 0;font-size:.7rem;color:var(--muted);min-height:1em}
#attach-status.bad{color:#dc322f}
.himages{display:flex;gap:.4rem;flex-wrap:wrap;margin-top:.4rem}
.himages img{max-width:9rem;max-height:7rem;border-radius:.35rem;border:1px solid var(--rule);display:block}
/* --- skills --- */
#sessionSkills{display:flex;flex-wrap:wrap;gap:.25rem .3rem;align-items:center;padding:.3rem 0;font-size:.72rem;color:var(--muted);border-top:1px solid var(--rule)}
#sessionSkills[hidden]{display:none}
#sessionSkills .sk-label{font-size:.66rem;letter-spacing:.06em;text-transform:uppercase}
.skill-chip{display:inline-flex;align-items:center;border:1px solid var(--rule);border-radius:999px;padding:0 .5rem;font:inherit;font-size:.68rem;line-height:1.5;background:var(--paper);color:var(--muted);cursor:pointer}
.skill-chip[aria-pressed="true"]{border-color:var(--accent);background:var(--paper-2);color:var(--heading);font-weight:600}
.skill-chip.used{color:var(--heading);border-color:#b58900}
.skill-chip.loaded{border-style:dashed}
#skillsPanel summary{cursor:pointer;color:var(--heading);font-size:.7rem;letter-spacing:.09em;text-transform:uppercase;font-weight:600;user-select:none}
#skillsPanel .tbadge{margin-left:.25rem}
#skillsPanel>button{margin:.4rem 0 0}
#skillsList{list-style:none;margin:.4rem 0 0;padding:0;display:flex;flex-direction:column;gap:.3rem}
.skill-item{border:1px solid var(--rule);border-radius:3px;padding:.35rem .45rem;background:var(--paper)}
.skill-item .sname{display:block;font-weight:600;word-break:break-word}
.skill-item .sslug{display:block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.66rem;color:var(--muted);word-break:break-all}
.skill-item .sdesc{display:block;font-size:.74rem;color:var(--muted);margin:.15rem 0}
.skill-item .sacts{display:flex;gap:.3rem;align-items:center;margin-top:.25rem}
.skill-item .sact{appearance:none;border:1px solid var(--rule);border-radius:3px;background:var(--paper);color:var(--heading);font:inherit;font-size:.72rem;padding:.15rem .4rem;cursor:pointer}
.skill-item .sact:hover{border-color:var(--accent)}
.skill-err{color:#dc322f;font-size:.72rem;margin:.2rem 0}
.wskills{display:flex;flex-wrap:wrap;gap:.2rem;margin-top:.25rem}
.wbadge{border:1px solid var(--rule);border-radius:2px;padding:0 .25rem;font-size:.62rem;color:var(--muted)}
.wbadge.pinned{border-color:var(--accent);color:var(--heading)}
.wbadge.loaded{border-style:dashed}
.wskill-pick{margin-top:.3rem}
.wskill-pick summary{cursor:pointer;font-size:.7rem;color:var(--muted)}
.pick-list{display:flex;flex-direction:column;gap:.1rem;margin-top:.2rem}
.skill-pick{display:flex;flex-direction:column;gap:.1rem;max-height:8rem;overflow-y:auto;border:1px solid var(--rule);border-radius:3px;padding:.3rem}
.skill-pick label,.pick-list label{display:flex;align-items:center;gap:.3rem;font-size:.72rem;color:var(--ink)}
.skill-pick input,.pick-list input{width:auto;margin:0;flex:none}
#skill-form{margin-top:.4rem}
#skill-form[hidden]{display:none}
/* --- wallet & x402 tools --- */
#walletCard .wcard{border:1px solid var(--rule);border-radius:3px;padding:.45rem .5rem;background:var(--paper);display:flex;flex-direction:column;gap:.25rem}
#walletCard .wrow{display:flex;align-items:center;justify-content:space-between;gap:.3rem}
#walletCard .waddr{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.7rem;color:var(--muted);word-break:break-all}
#walletCard .wbal{font-weight:650;color:var(--heading);font-size:.9rem;font-variant-numeric:tabular-nums}
#walletCard .wmeta{font-size:.72rem;color:var(--muted);font-variant-numeric:tabular-nums}
#walletCard .wacts{display:flex;flex-wrap:wrap;gap:.3rem;margin-top:.2rem}
#walletCard .sact,#x402Panel .sact{appearance:none;border:1px solid var(--rule);border-radius:3px;background:var(--paper);color:var(--heading);font:inherit;font-size:.72rem;padding:.18rem .42rem;cursor:pointer;text-decoration:none}
#walletCard .sact:hover,#x402Panel .sact:hover{border-color:var(--accent)}
#walletCard .sact[hidden]{display:none}
#x402Panel summary{cursor:pointer;color:var(--heading);font-size:.7rem;letter-spacing:.09em;text-transform:uppercase;font-weight:600;user-select:none}
#x402Panel .tbadge{margin-left:.25rem}
.x402-presets{display:flex;flex-wrap:wrap;gap:.25rem;margin:.4rem 0 .25rem}
#x402List{list-style:none;margin:.4rem 0 0;padding:0;display:flex;flex-direction:column;gap:.3rem}
#x402-form{margin-top:.4rem}
#x402-form[hidden]{display:none}
</style>
</head>
<body>
<div id="topbar">
  <button type="button" id="tLeft" aria-controls="leftCol" aria-expanded="false">Chats</button>
  <span class="brand">${brand}</span>
  <button type="button" id="tRight" aria-controls="rightCol" aria-expanded="false">Agents</button>
</div>
<div id="backdrop" hidden></div>
<aside id="leftCol">
  <div class="sect">
    <h2>Repos</h2>
    <button type="button" class="tgt" data-target="lead" data-conv="1" aria-current="true">
      <span class="tname">code-emin-de</span>
      <span class="tmeta" id="lead-meta">main · self-host</span>
    </button>
    <div id="targets"></div>
    <details id="edit-orch-box" hidden>
      <summary>Edit selected repo</summary>
      <form id="edit-orch" class="mini-form">
        <input id="edit-orch-name" maxlength="60" required placeholder="Repo name" aria-label="Edit repo name">
        <input id="edit-orch-cwd" maxlength="300" placeholder="Folder in workspace (e.g. nuri-website)" aria-label="Edit repo folder">
        <input id="edit-orch-repo" maxlength="240" placeholder="GitHub URL (optional)" aria-label="Edit repo URL">
        <select id="edit-orch-model" aria-label="Edit repo model"></select>
        <textarea id="edit-orch-brief" rows="3" maxlength="4000" placeholder="Repo &amp; deploy instructions"></textarea>
        <button type="submit">Save</button>
      </form>
    </details>
    <form id="new-orch" class="mini-form">
      <input id="orch-name" maxlength="60" required placeholder="Add repo name" aria-label="New orchestration name">
      <details id="orch-more">
        <summary>Repo details (folder, URL, model, brief)</summary>
        <div class="mini-fields">
          <input id="orch-cwd" maxlength="300" placeholder="Folder in workspace (e.g. nuri-website)" aria-label="Repo folder">
          <input id="orch-repo" maxlength="240" placeholder="GitHub URL (optional)" aria-label="GitHub repository URL">
          <select id="orch-model" aria-label="Repo model"></select>
          <textarea id="orch-brief" rows="3" maxlength="4000" placeholder="Repo instructions (optional)"></textarea>
        </div>
      </details>
      <button type="submit">Add repo</button>
    </form>
    <p id="orch-status" class="empty" aria-live="polite"></p>
  </div>
  <div class="sect">
    <details id="skillsPanel">
      <summary>Skills <span id="skillsCount" class="tbadge">0</span></summary>
      <button type="button" id="skill-new">New skill</button>
      <p id="skills-empty" class="empty">No reusable skills yet.</p>
      <ul id="skillsList"></ul>
      <form id="skill-form" class="mini-form" hidden>
        <input id="skill-name" maxlength="80" required placeholder="Name" aria-label="Skill name">
        <input id="skill-slug" maxlength="80" placeholder="slug (optional)" aria-label="Skill slug">
        <input id="skill-desc" maxlength="200" placeholder="When to use" aria-label="When to use">
        <textarea id="skill-body" rows="6" maxlength="32000" placeholder="Playbook (markdown)" aria-label="Skill playbook"></textarea>
        <p id="skill-err" class="skill-err" hidden aria-live="polite"></p>
        <span><button type="submit">Save</button> <button type="button" id="skill-cancel">Cancel</button></span>
      </form>
    </details>
  </div>
</aside>
<main>
  <div id="log" aria-live="polite"></div>
  <div id="sshBar">
    <span id="sshDesc"></span>
    <span>
      <button type="button" id="sshApprove">Sign with Smartcard</button>
      <button type="button" id="sshDeny">Deny</button>
    </span>
  </div>
  <div id="statusBar" aria-live="off"></div>
  <div id="sessionSkills" hidden aria-label="Session skills"></div>
  <form id="f">
    <div id="pending-images" hidden></div>
    <div id="composer-row">
      <textarea id="q" rows="1" placeholder="Message… (paste or drop images & files)" autofocus></textarea>
    </div>
    <p id="attach-status" aria-live="polite"></p>
  </form>
</main>
<aside id="rightCol">
  <div class="sect">
    <h2>Workers &amp; Jobs</h2>
    <button type="button" id="toggle-worker-form">New worker / job</button>
    <form id="new-worker" class="mini-form" hidden>
      <input id="worker-name" maxlength="60" required placeholder="Name" aria-label="Worker name">
      <select id="worker-mode" aria-label="Schedule"><option value="once">One-shot worker</option><option value="recurring">Recurring job</option></select>
      <label id="worker-interval-label" hidden>Every <input id="worker-minutes" type="number" min="1" max="44640" value="5"> minutes</label>
      <textarea id="worker-goal" rows="4" maxlength="12000" required placeholder="What should it do?"></textarea>
      <div id="worker-skills" class="skill-pick" hidden aria-label="Pinned skills"></div>
      <button type="submit">Start</button>
    </form>
    <p id="worker-form-status" class="empty" aria-live="polite"></p>
    <ul id="agents"></ul>
    <p class="empty" id="agentsEmpty">No running workers.</p>
    <details id="archived">
      <summary>Archived workers</summary>
      <ul id="archive"></ul>
    </details>
  </div>
  <div class="sect" id="walletCard">
    <h2>Agent Wallet</h2>
    <div class="wcard">
      <div class="wrow">
        <span id="wallet-addr" class="waddr">Not connected</span>
        <button type="button" id="wallet-copy" class="sact" hidden>Copy</button>
      </div>
      <span id="wallet-bal" class="wbal">USDC — · BTC —</span>
      <span id="wallet-spend" class="wmeta"></span>
      <p id="wallet-status" class="empty" aria-live="polite"></p>
      <div class="wacts">
        <button type="button" id="wallet-refresh" class="sact">Refresh</button>
        <button type="button" id="wallet-connect" class="sact">Connect Nuri Wallet</button>
        <a id="wallet-approve-link" class="sact" target="_blank" rel="noopener noreferrer" hidden>Open approval</a>
        <button type="button" id="wallet-confirm" class="sact" hidden>I approved</button>
      </div>
    </div>
  </div>
  <div class="sect">
    <details id="x402Panel">
      <summary>Connected Tools <span id="x402Count" class="tbadge">0</span></summary>
      <div class="x402-presets">
        <button type="button" class="sact" data-x402-preset="slop">+ Slop</button>
        <button type="button" class="sact" data-x402-preset="vault">+ Vault</button>
        <button type="button" class="sact" data-x402-preset="treg">+ treg.to</button>
      </div>
      <button type="button" id="x402-new" class="sact">+ Add tool</button>
      <p id="x402-empty" class="empty">No connected tools yet.</p>
      <ul id="x402List"></ul>
      <form id="x402-form" class="mini-form" hidden>
        <input id="x402-name" maxlength="80" required placeholder="Tool name" aria-label="Tool name">
        <input id="x402-slug" maxlength="64" placeholder="slug (optional)" aria-label="Tool slug">
        <select id="x402-protocol" aria-label="Protocol"><option value="x402">x402 (USDC)</option><option value="treg">treg.to</option></select>
        <select id="x402-method" aria-label="HTTP method"><option value="POST">POST</option><option value="GET">GET</option><option value="PUT">PUT</option><option value="PATCH">PATCH</option><option value="DELETE">DELETE</option></select>
        <input id="x402-url" maxlength="300" placeholder="https://... (treg defaults to https://treg.to)" aria-label="Tool URL">
        <input id="x402-cap" type="number" step="0.01" min="0" max="10" value="0.10" placeholder="Max USD/call" aria-label="Max price USD">
        <input id="x402-desc" maxlength="180" placeholder="Short description" aria-label="Tool description">
        <p id="x402-err" class="skill-err" hidden aria-live="polite"></p>
        <span><button type="submit">Save</button> <button type="button" id="x402-cancel">Cancel</button></span>
      </form>
    </details>
  </div>
</aside>
<!-- No defer: these must define window.chatRender/window.chatImages before the inline boot script below runs. -->
<script src="/chat-client.js"></script>
<script src="/chat-images.js"></script>
<script>
const log = document.getElementById('log');
const q = document.getElementById('q');
const sshBar = document.getElementById('sshBar');
const sshDesc = document.getElementById('sshDesc');
const sshApprove = document.getElementById('sshApprove');
const sshDeny = document.getElementById('sshDeny');
const BRIDGE = 'http://127.0.0.1:4199';
var busy = false;
var workersTimer = null;
var sshTimer = null;
let currentSshReq = null;

async function safeJson(r) {
  if (!r) return null;
  if (typeof r.text === 'function') {
    const raw = await r.text();
    if (!raw) return {};
    try { return JSON.parse(raw); } catch { return { _nonJson: true, status: r.status }; }
  }
  return r.json();
}

function renderMd(text) {
  return fetch('/api/render', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => (d && d.html) || '')
    .catch(() => '');
}

function add(cls, text) {
  if (!text) return null;
  const d = document.createElement('div');
  d.className = 'm ' + cls;
  d.textContent = text;
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
  return d;
}

// \`html\` is server-rendered markdown: already sanitized by src/markdown.mjs
function atBottom() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

function wrapTables(node) {
  for (const table of node.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('table-scroll')) continue;
    const scroll = document.createElement('div');
    scroll.className = 'table-scroll';
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Scrollable table');
    scroll.tabIndex = 0;
    table.parentNode.replaceChild(scroll, table);
    scroll.appendChild(table);
  }
}

function renderContent(node) {
  wrapTables(node);
  if (window.chatRender) window.chatRender(node);
}

function addHtml(cls, html, fallback, id) {
  const d = document.createElement('div');
  d.className = 'm ' + cls;
  if (id) d.dataset.id = id; else d.classList.add('pending');
  if (html) d.innerHTML = html; else d.textContent = fallback || '';
  const stick = atBottom();
  log.appendChild(d);
  if (stick) log.scrollTop = log.scrollHeight;
  renderContent(d);
  return d;
}

// id -> html last applied, so a re-fetch never rebuilds unchanged entries
const rendered = new Map();

function applyCot(node, opts) {
  if (!node) return;
  const thinking = String((opts && opts.thinking) || '').trim();
  const toolCalls = Array.isArray(opts && opts.toolCalls) ? opts.toolCalls.filter(Boolean) : [];
  const tools = Array.isArray(opts && opts.tools) ? opts.tools.filter(Boolean) : [];
  const isLive = Boolean(opts && opts.live);
  let det = node.querySelector(':scope > details.cot');
  if (!thinking && !toolCalls.length && !tools.length && !isLive) {
    if (det) det.remove();
    return;
  }
  const wasOpen = det ? det.open : isLive;
  const userToggled = det && det.dataset.userToggled === '1';
  if (!det) {
    det = document.createElement('details');
    det.className = 'cot';
    const sum = document.createElement('summary');
    const body = document.createElement('div');
    body.className = 'cot-body';
    det.append(sum, body);
    det.addEventListener('toggle', () => { det.dataset.userToggled = '1'; });
    node.insertBefore(det, node.firstChild);
  }
  det.open = userToggled ? det.open : wasOpen;
  if (isLive) det.dataset.live = '1'; else delete det.dataset.live;
  const sum = det.querySelector('summary');
  const activeTools = tools.filter((t) => t && t.status !== 'done').map((t) => t.name).filter(Boolean);
  let label = isLive ? 'Working live \u00b7 Chain of thought' : 'Chain of thought';
  if (activeTools.length) label += ' (' + activeTools.join(', ') + ')';
  else if (toolCalls.length) label += ' (' + toolCalls.length + (toolCalls.length === 1 ? ' tool)' : ' tools)');
  sum.textContent = label;
  const body = det.querySelector('.cot-body');
  body.replaceChildren();
  if (tools.length || toolCalls.length) {
    const ul = document.createElement('ul');
    ul.className = 'cot-tools';
    const items = tools.length
      ? tools.map((t) => (t.name || 'tool') + ' [' + (t.status || 'running') + ']' + (t.output ? ': ' + String(t.output).slice(0, 160) : ''))
      : toolCalls;
    for (const item of items) {
      const li = document.createElement('li');
      li.textContent = String(item);
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }
  const pre = document.createElement('div');
  pre.className = 'cot-think';
  pre.textContent = thinking || (isLive ? 'Thinking\u2026' : '');
  if (pre.textContent) body.appendChild(pre);
}

// Reconcile rendered log against transcript order: reuse by id, insert new, drop vanished.
// An unsent-input draft, selection and scroll stay untouched unless the log was at the bottom.
async function syncHistory() {
  const r = await fetch('/api/history?convId=' + encodeURIComponent(currentConv));
  if (r.status === 401) { location.reload(); return; }
  if (!r.ok) throw new Error('history ' + r.status);
  const d = await safeJson(r);
  if (!d || d._nonJson) throw new Error('history non-json');
  const entries = (d.entries || []).filter((e) => e.role === 'user' || e.role === 'assistant');
  const keep = atBottom();
  const prevTop = log.scrollTop;
  const known = new Set(entries.map((e) => String(e.id)));
  for (const n of Array.from(log.children)) {
    if (n.dataset.id && !known.has(n.dataset.id)) { n.remove(); rendered.delete(n.dataset.id); }
  }
  // Walk transcript order, keeping each entry in its slot (never a full rebuild)
  let after = null;
  for (const e of entries) {
    const html = e.html || '';
    const sig = html + '\\n--cot--\\n' + (e.thinking || '') + '\\n' + ((e.toolCalls || []).join('|'));
    const cls = e.role === 'user' ? 'u' : (e.isError ? 'a err' : 'a');
    let node = known.has(String(e.id)) ? log.querySelector('[data-id="' + e.id + '"]') : null;
    if (!node) {
      node = addHtml(cls, html, e.text, e.id);
    } else if (rendered.get(e.id) !== sig) {
      const oldDet = node.querySelector(':scope > details.cot');
      const keepOpen = oldDet ? oldDet.open : false;
      const keepToggled = oldDet ? oldDet.dataset.userToggled : '';
      node.className = 'm ' + cls;
      node.innerHTML = html;
      if (oldDet) {
        oldDet.open = keepOpen;
        if (keepToggled) oldDet.dataset.userToggled = keepToggled;
        node.insertBefore(oldDet, node.firstChild);
      }
      renderContent(node);
    }
    if (e.role === 'assistant') {
      applyCot(node, { thinking: e.thinking, toolCalls: e.toolCalls, live: false });
    }
    // Attachment history: ids only, images streamed by the authenticated /api/image endpoint.
    const imgsSig = (e.images || []).join(',');
    if (imgsSig && node.dataset.images !== imgsSig && window.chatImages) {
      window.chatImages.renderHistory(node, e.images);
      node.dataset.images = imgsSig;
    }
    rendered.set(e.id, sig);
    const want = after ? after.nextElementSibling : log.firstElementChild;
    if (node !== want) log.insertBefore(node, want);
    after = node;
  }
  // Live Chain-of-Thought & partial output on active conversation or pending assistant bubble
  const live = d.live && (d.live.running || d.live.thinking || (d.live.tools && d.live.tools.length) || (d.live.toolCalls && d.live.toolCalls.length)) ? d.live : null;
  // Optimistic nodes (no data-id) go as soon as their real counterpart landed. The reply
  // placeholder survives until the last transcript entry is the assistant reply (and not still running).
  const lastRole = entries.length ? entries[entries.length - 1].role : '';
  const userTexts = new Set(entries.filter((e) => e.role === 'user').map((e) => (e.text || '').trim()));
  for (const p of Array.from(log.querySelectorAll('.pending'))) {
    if (p.dataset.settled === '1') {
      if (p.dataset.local === '1') {
        const latestId = entries.length ? String(entries[entries.length - 1].id) : '';
        if (latestId && latestId !== (p.dataset.anchorId || '')) p.remove();
        continue;
      }
      if (entries.length) p.remove();
      continue;
    }
    if (p.classList.contains('u')) {
      if (userTexts.has((p.dataset.raw || '').trim()) || p.querySelector('.himages')) p.remove();
    } else if (lastRole === 'assistant' && !live) {
      p.remove();
    }
  }
  let liveNode = log.querySelector('.pending.a:not([data-settled="1"])') || log.querySelector('.m.a.live-stream');
  if (live) {
    if (!liveNode) {
      liveNode = addHtml('a live-stream', '', '');
    }
    const oldDet = liveNode.querySelector(':scope > details.cot');
    const bodyHtml = live.html || '';
    if (bodyHtml && liveNode.dataset.liveHtml !== bodyHtml) {
      liveNode.dataset.liveHtml = bodyHtml;
      liveNode.innerHTML = bodyHtml;
      if (oldDet) liveNode.insertBefore(oldDet, liveNode.firstChild);
      renderContent(liveNode);
    } else if (!bodyHtml && !oldDet && liveNode.textContent === '\u2026') {
      liveNode.textContent = '';
    }
    applyCot(liveNode, { thinking: live.thinking, toolCalls: live.toolCalls, tools: live.tools, live: true });
  } else {
    const staleLive = log.querySelector('.m.a.live-stream');
    if (staleLive) staleLive.remove();
  }
  if (keep) log.scrollTop = log.scrollHeight; else log.scrollTop = prevTop;
}

// Poll history faster while a chat request is active so live Chain of Thought streams in real time.
const POLL_MS = 3000;
const BUSY_POLL_MS = 1000;
var pollTimer = null;
var backoff = POLL_MS;

function schedulePoll(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(tick, ms);
}

async function tick() {
  if (document.hidden) return schedulePoll(POLL_MS);
  try {
    await syncHistory();
    backoff = busy ? BUSY_POLL_MS : POLL_MS;
  } catch {
    backoff = Math.min(backoff * 2, 15000);
  }
  schedulePoll(backoff);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(pollTimer);
  else schedulePoll(0);
});

async function hydrate() {
  try { await syncHistory(); } catch {}
  try { await pollWorkers(); } catch {}
}

// ---- sidebars: send target + live agents (textContent only, read-only API) ----
let target = 'lead';
let currentConv = 1;
let currentOrchestration = 'general';
let orchestrationList = [{ id: 'general', name: 'General', conversationId: 1 }];
let allWorkers = [];
// Reusable skills (slug/name/description/body) fetched from /api/skills; never guessed.
let allSkills = [];
const targetsBox = document.getElementById('targets');
const agentsUl = document.getElementById('agents');
const agentsEmpty = document.getElementById('agentsEmpty');
const archiveBox = document.getElementById('archived');
const archiveUl = document.getElementById('archive');
const statusBar = document.getElementById('statusBar');

function fmtTok(n) {
  if (!n) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

function truncId(id, max) {
  const s = String(id || '');
  const lim = max || 40;
  return s.length > lim ? s.slice(0, lim - 1) + '\u2026' : s;
}

// % of the context window still free; null when unknown (hides the field).
function ctxFreePct(used, win) {
  const u = Number(used) || 0;
  const w = Number(win) || 0;
  if (!(w > 0)) return null;
  return Math.max(0, Math.min(100, Math.round((1 - u / w) * 100)));
}

// Severity of the remaining budget: '' ok, 'warn' <25%, 'bad' <10%.
function budgetLevel(free) {
  if (free === null || free === undefined) return '';
  return free < 10 ? 'bad' : free < 25 ? 'warn' : '';
}

// Finished one-shot workers archive automatically so active count & sidebar stay clean.
function isActiveWorker(w) {
  return Boolean(w) && (isRunning(w) || w.mode === 'recurring');
}

function workerCountText(list) {
  const l = (list || []).filter(isActiveWorker);
  const running = l.filter(isRunning).length;
  return running + ' running / ' + l.length + ' total';
}

// ---- reusable skills (textContent only; never inject markup) ----
function normalizeSkill(s) {
  if (!s || !s.slug) return null;
  return {
    slug: String(s.slug),
    name: String(s.name || s.slug),
    description: String(s.description || ''),
    body: String(s.body || ''),
    updatedAt: s.updatedAt || null,
  };
}

function setSkills(list) {
  allSkills = (Array.isArray(list) ? list : []).map(normalizeSkill).filter(Boolean);
  renderSkillsPanel();
  renderWorkerFormSkills();
  renderSessionSkills();
  renderAgents(allWorkers);
}

function sessionSkillIds() {
  const o = orchestrationList.find((x) => x.id === currentOrchestration);
  return Array.isArray(o?.skillIds) ? o.skillIds.map(String) : [];
}

function setSessionSkillIds(ids) {
  const o = orchestrationList.find((x) => x.id === currentOrchestration);
  if (o) o.skillIds = ids;
  renderSessionSkills();
  renderAgents(allWorkers);
}

function skillChip(slug, cls, pressed, title, attr, value) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'skill-chip' + (cls ? ' ' + cls : '');
  if (pressed !== null) b.setAttribute('aria-pressed', String(pressed));
  if (title) b.title = title;
  b.dataset[attr] = value;
  const sk = allSkills.find((s) => s.slug === value);
  b.textContent = sk ? sk.name : value;
  return b;
}

// Active session: skills used here (pinned vs loaded on demand) + inline attach toggles.
function renderSessionSkills() {
  const box = document.getElementById('sessionSkills');
  if (!box) return;
  const activeOrch = orchestrationList.find((x) => x.id === currentOrchestration);
  const pinned = sessionSkillIds();
  const loaded = [];
  for (const s of (Array.isArray(activeOrch?.usedSkills) ? activeOrch.usedSkills : [])) {
    const slug = String(s);
    if (!pinned.includes(slug) && !loaded.includes(slug)) loaded.push(slug);
  }
  for (const w of allWorkers) {
    if ((w.orchestrationId || 'general') !== currentOrchestration) continue;
    for (const s of (Array.isArray(w.usedSkills) ? w.usedSkills : [])) {
      const slug = String(s);
      if (!pinned.includes(slug) && !loaded.includes(slug)) loaded.push(slug);
    }
  }
  box.replaceChildren();
  box.hidden = !allSkills.length && !pinned.length && !loaded.length;
  if (box.hidden) return;
  const label = document.createElement('span');
  label.className = 'sk-label';
  label.textContent = 'Skills';
  box.appendChild(label);
  const seen = new Set();
  for (const slug of pinned) {
    seen.add(slug);
    box.appendChild(skillChip(slug, 'used', true, 'Pinned to this session \u00b7 click to detach', 'skillToggle', slug));
  }
  for (const slug of loaded) {
    seen.add(slug);
    box.appendChild(skillChip(slug, 'used loaded', true, 'Loaded on demand (load_skill) \u00b7 click to pin', 'skillToggle', slug));
  }
  for (const s of allSkills) {
    if (seen.has(s.slug)) continue;
    box.appendChild(skillChip(s.slug, '', false, 'Attach skill to this session', 'skillToggle', s.slug));
  }
}

// Sidebar list of reusable skills, reconciled in place so <details>/form state survives polls.
function renderSkillsPanel() {
  const list = document.getElementById('skillsList');
  const count = document.getElementById('skillsCount');
  const empty = document.getElementById('skills-empty');
  if (!list) return;
  if (count) count.textContent = String(allSkills.length);
  if (empty) empty.hidden = allSkills.length > 0;
  const pinned = sessionSkillIds();
  const known = new Set(allSkills.map((s) => s.slug));
  for (const li of Array.from(list.children)) if (!known.has(li.dataset.slug)) li.remove();
  let after = null;
  for (const s of allSkills) {
    let li = list.querySelector('[data-slug="' + CSS.escape(s.slug) + '"]');
    if (!li) {
      li = document.createElement('li');
      li.className = 'skill-item';
      li.dataset.slug = s.slug;
      const name = document.createElement('span'); name.className = 'sname';
      const slug = document.createElement('span'); slug.className = 'sslug';
      const desc = document.createElement('span'); desc.className = 'sdesc';
      const acts = document.createElement('div'); acts.className = 'sacts';
      const attach = document.createElement('input');
      attach.type = 'checkbox';
      attach.dataset.skillAttach = s.slug;
      const attachLabel = document.createElement('label');
      attachLabel.append(attach, document.createTextNode(' at session'));
      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'sact'; edit.textContent = 'Edit';
      edit.dataset.skillEdit = s.slug;
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'sact'; del.textContent = 'Delete';
      del.dataset.skillDelete = s.slug;
      acts.append(attachLabel, edit, del);
      li.append(name, slug, desc, acts);
    }
    li.querySelector('.sname').textContent = s.name;
    li.querySelector('.sslug').textContent = s.slug;
    li.querySelector('.sdesc').textContent = s.description;
    li.querySelector('[data-skill-attach]').checked = pinned.includes(s.slug);
    const want = after ? after.nextElementSibling : list.firstElementChild;
    if (li !== want) list.insertBefore(li, want);
    after = li;
  }
}

// Shared checkbox picker; rebuilt only when selection/options change so user checks survive polls.
function fillSkillPick(box, selected, attr) {
  if (!box) return;
  const sig = selected.join(',') + '|' + allSkills.map((s) => s.slug).join(',');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren();
  box.hidden = allSkills.length === 0;
  for (const s of allSkills) {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = s.slug;
    cb.setAttribute(attr, s.slug);
    cb.checked = selected.includes(s.slug);
    label.append(cb, document.createTextNode(' ' + s.name));
    box.appendChild(label);
  }
}

function renderWorkerFormSkills() {
  fillSkillPick(document.getElementById('worker-skills'), [], 'data-worker-form-skill');
}

function skillBadge(slug, cls, title) {
  const b = document.createElement('span');
  b.className = 'wbadge ' + cls;
  b.title = title;
  b.textContent = slug;
  return b;
}

// Worker cards: pinned/loaded skill badges + inline picker for recurring jobs.
function applyWorkerSkills(li, w) {
  const pinned = Array.isArray(w.skillIds) ? w.skillIds.map(String) : [];
  const used = Array.isArray(w.usedSkills) ? w.usedSkills.map(String) : [];
  let box = li.querySelector(':scope > .wskills');
  if (!pinned.length && !used.length) {
    if (box) box.remove();
  } else {
    if (!box) {
      box = document.createElement('div');
      box.className = 'wskills';
      li.querySelector('.wsub').after(box);
    }
    box.replaceChildren();
    for (const slug of pinned) box.appendChild(skillBadge(slug, 'pinned', 'Pinned skill'));
    for (const slug of used) if (!pinned.includes(slug)) box.appendChild(skillBadge(slug, 'loaded', 'Loaded on demand (load_skill)'));
  }
  let pick = li.querySelector(':scope > details.wskill-pick');
  if (w.mode !== 'recurring' || !allSkills.length) {
    if (pick) pick.remove();
    return;
  }
  if (!pick) {
    pick = document.createElement('details');
    pick.className = 'wskill-pick';
    const sum = document.createElement('summary');
    sum.textContent = 'Skills';
    const list = document.createElement('div');
    list.className = 'pick-list';
    pick.append(sum, list);
    (box || li.querySelector('.wsub')).after(pick);
  }
  fillSkillPick(pick.querySelector('.pick-list'), pinned, 'data-worker-skill');
}

async function postSessionSkills(ids) {
  try {
    const r = await fetch('/api/orchestration-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: currentOrchestration, skillIds: ids }),
    });
    const d = await safeJson(r);
    if (!r.ok || d.error) throw new Error(d.error || 'Skill update failed');
    setSessionSkillIds(ids);
    renderSkillsPanel();
  } catch (e) {
    document.getElementById('orch-status').textContent = String(e.message || e);
  }
}

async function toggleSessionSkill(slug) {
  const ids = sessionSkillIds();
  const next = ids.includes(slug) ? ids.filter((x) => x !== slug) : ids.concat(slug);
  await postSessionSkills(next);
}
// Badge level by worst active worker state: 'bad' on failures, 'live' while something runs.
function workerLevel(list) {
  const l = (list || []).filter(isActiveWorker);
  if (l.some((w) => w && /fail/i.test(String(w.state || '')))) return 'bad';
  return l.some(isRunning) ? 'live' : '';
}

function sbField(cls) {
  const s = document.createElement('span');
  s.className = 'sb ' + cls;
  s.hidden = true;
  statusBar.appendChild(s);
  return s;
}
// Allowlisted Lead model choices (provider/modelId); mirrors LEAD_MODEL_CHOICES in src/models.mjs.
const MODEL_CHOICES = [
  ['llmgateway', 'kimi-k3.1-pro'],
  ['paymentrequired', 'k3.1-pro'],
  ['paymentrequired', 'k3.1-pro-highspeed'],
  ['paymentrequired', 'k3'],
  ['paymentrequired', 'kimi-for-coding'],
  ['paymentrequired', 'kimi-for-coding-highspeed'],
  ['paymentrequired', 'deepseek-v4.1-flash-abliterated'],
  ['paymentrequired', 'gemini-4-neon-xhigh'],
  ['paymentrequired', 'gemini-4-hydrogen-xhigh'],
  ['paymentrequired', 'gemini-4-argon-high'],
  ['paymentrequired', 'gemini-3.8-flash-high'],
  ['paymentrequired', 'gemini-3.8-flash-tiered'],
  ['paymentrequired', 'gemini-3.5-flash-lite'],
  ['paymentrequired', 'gemini-3-flash'],
  ['paymentrequired', 'claude-opus-5-5-high'],
  ['paymentrequired', 'claude-sonnet-5-5-high'],
  ['paymentrequired', 'gpt-oss-120b-medium'],
  ['paymentrequired', 'glm-5.3-abliterated'],
  ['paymentrequired', 'glm-5.3-flash-abliterated'],
  ['paymentrequired', 'cohere/north-mini-code:free'],
  ['paymentrequired', 'dots-studio/dots-3-note-preview:free'],
  ['paymentrequired', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'],
  ['paymentrequired', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  ['paymentrequired', 'nvidia/nemotron-3.5-lightning:free'],
  ['allmodels', 'moonshotai/kimi-k3.1-pro-abliterated'],
  ['llmgateway', 'deepseek-v4.1-flash-uncensored'],
  ['allmodels', 'deepseek/deepseek-v4.1-flash-abliterated'],
  ['llmgateway', 'glm-5.3'],
  ['allmodels', 'z-ai/glm-5.3-abliterated'],
];
const PROVIDER_LABEL = { llmgateway: 'LLMGateway', allmodels: 'AllModels', paymentrequired: 'PaymentRequired' };
// Readable, provider-prefixed labels: a bare id column would read identically in 13rem.
const MODEL_LABELS = {
  'paymentrequired k3.1-pro': 'Kimi K3.1 Pro · sub router',
  'paymentrequired k3': 'Kimi K3 · sub router',
  'paymentrequired gemini-4-neon-xhigh': 'Gemini 4 Neon XHigh · sub router',
  'paymentrequired gemini-4-hydrogen-xhigh': 'Gemini 4 Hydrogen XHigh · sub router',
  'paymentrequired gemini-4-argon-high': 'Gemini 4 Argon High · sub router',
  'paymentrequired claude-opus-5-5-high': 'Claude Opus 5.5 High · sub router',
  'paymentrequired claude-sonnet-5-5-high': 'Claude Sonnet 5.5 High · sub router',
  'paymentrequired gpt-oss-120b-medium': 'GPT-OSS 120B Medium · router',
  'paymentrequired deepseek-v4.1-flash-abliterated': 'DeepSeek V4.1 Flash Abliterated · router',
};
function modelLabel(pv, md) {
  return MODEL_LABELS[pv + ' ' + md] || (PROVIDER_LABEL[pv] || pv) + ' · ' + md;
}
function fillModelSelect(sel, includeDefault) {
  if (!sel) return;
  sel.replaceChildren();
  if (includeDefault) {
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'Model: Default (Lead)';
    sel.appendChild(def);
  }
  for (const [pv, md] of MODEL_CHOICES) {
    const o = document.createElement('option');
    o.value = pv + ' ' + md;
    o.textContent = modelLabel(pv, md);
    sel.appendChild(o);
  }
}
function parseModelValue(val) {
  const s = String(val || '').trim();
  if (!s) return { provider: '', modelId: '' };
  const parts = s.split(' ');
  return { provider: parts[0] || '', modelId: parts.slice(1).join(' ') };
}
fillModelSelect(document.getElementById('orch-model'), true);
fillModelSelect(document.getElementById('edit-orch-model'), true);
const sbModel = statusBar ? document.createElement('select') : null;
const sbErr = statusBar ? sbField('sb-err') : null;
if (sbModel) {
  sbModel.className = 'sb sb-model';
  sbModel.hidden = true;
  sbModel.setAttribute('aria-label', 'Active agent model');
  sbModel.title = 'Lead model for new turns (global)';
  fillModelSelect(sbModel, false);
  statusBar.appendChild(sbModel);
}
let modelPending = false;
let lastStatusSnapshot = null;

function showModelError(msg) {
  if (!sbErr) return;
  sbErr.textContent = msg || '';
  sbErr.hidden = !msg;
  sbErr.title = msg || '';
}

if (sbModel) {
  sbModel.onchange = async () => {
    if (modelPending) return;
    const { provider, modelId } = parseModelValue(sbModel.value);
    const prev = sbModel.dataset.active || '';
    modelPending = true;
    sbModel.disabled = true;
    showModelError('');
    try {
      const isNamed = currentOrchestration && currentOrchestration !== 'general';
      const url = isNamed ? '/api/orchestration-update' : '/api/model';
      const body = isNamed ? { id: currentOrchestration, provider, modelId } : { provider, modelId };
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await safeJson(r);
      if (!r.ok || !d || d._nonJson || d.error) {
        throw new Error((d && d.error) || 'Switch failed');
      }
      const nextActive = isNamed
        ? (provider + ' ' + modelId)
        : (d.active ? d.active.provider + ' ' + d.active.modelId : '');
      if (nextActive) {
        sbModel.dataset.active = nextActive;
        sbModel.value = nextActive;
      }
      if (isNamed) {
        const hit = orchestrationList.find((x) => x.id === currentOrchestration);
        if (hit) hit.model = { provider, modelId };
        syncEditOrchForm(true);
      }
      if (d.warning) showModelError(d.warning);
    } catch (e) {
      if (prev) sbModel.value = prev;
      showModelError(String(e.message || e));
    } finally {
      modelPending = false;
      sbModel.disabled = false;
    }
  };
}
const sbCtx = statusBar ? sbField('sb-ctx sb-num') : null;
const sbWorkers = statusBar ? sbField('sb-workers') : null;

function renderStatus(st, list) {
  if (!statusBar) return;
  if (st) lastStatusSnapshot = st;
  const eff = st || lastStatusSnapshot;
  const lead = (eff && eff.lead) || null;
  busy = Boolean(lead?.busy);
  const workers = (list || []).filter(isWorker);
  const activeOrch = currentOrchestration && currentOrchestration !== 'general'
    ? orchestrationList.find((x) => x.id === currentOrchestration)
    : null;
  if (sbModel) {
    const pv = activeOrch?.model?.provider || (lead && lead.provider ? String(lead.provider) : '');
    const id = activeOrch?.model?.modelId || (lead && lead.model ? String(lead.model) : '');
    sbModel.hidden = !id;
    if (id) {
      const active = pv + ' ' + id;
      sbModel.dataset.active = active;
      if (!modelPending && sbModel.value !== active && MODEL_CHOICES.some(([p, m]) => p + ' ' + m === active)) {
        sbModel.value = active;
      }
      sbModel.disabled = (!activeOrch && Boolean(lead?.busy)) || modelPending;
      sbModel.title = activeOrch
        ? ('Model for ' + activeOrch.name + ' (per-agent)')
        : ('Lead model for new turns (global)' + (lead?.busy ? ' — busy: runs keep model, next turn changes' : ''));
    }
  }
  if (sbCtx) {
    const used = lead ? Number(lead.contextTokens) || 0 : 0;
    const win = lead ? Number(lead.contextWindow) || 0 : 0;
    const free = lead ? ctxFreePct(used, win) : null;
    sbCtx.hidden = free === null;
    sbCtx.textContent = free === null ? '' : 'Kontext ' + free + '% frei \u00b7 ' + fmtTok(used) + '/' + fmtTok(win);
    sbCtx.className = 'sb sb-ctx sb-num ' + budgetLevel(free);
    sbCtx.title = free === null ? '' : free + '% context free';
  }
  if (sbWorkers) {
    const activeWorkers = workers.filter(isActiveWorker);
    const archivedCount = workers.length - activeWorkers.length;
    const has = activeWorkers.length > 0 || archivedCount > 0;
    sbWorkers.hidden = !has;
    sbWorkers.textContent = has ? workerCountText(activeWorkers) : '';
    sbWorkers.title = archivedCount > 0 ? (archivedCount + ' finished one-shot worker' + (archivedCount > 1 ? 's' : '') + ' archived') : '';
    sbWorkers.className = 'sb sb-workers sb-num ' + workerLevel(activeWorkers);
  }
  statusBar.hidden = !lead && workers.length === 0;
}

function setTarget(id, convId, orchestrationId) {
  target = id;
  currentConv = Number(convId) || 1;
  currentOrchestration = orchestrationId || 'general';
  rendered.clear();
  log.replaceChildren();
  q.placeholder = 'Message ' + (orchestrationList.find((o) => o.id === currentOrchestration)?.name || 'orchestration') + '…';
  for (const b of document.querySelectorAll('[data-target]')) {
    b.setAttribute('aria-current', String(b.dataset.target === id));
  }
  renderAgents(allWorkers);
  renderStatus(null, allWorkers);
  renderSkillsPanel();
  renderSessionSkills();
  syncEditOrchForm();
  syncHistory().catch(() => {});
}
document.addEventListener('click', (ev) => {
  const b = ev.target.closest?.('[data-target]');
  if (b) { setTarget(b.dataset.target, b.dataset.conv, b.dataset.orch); closeDrawers(); }
});
// Initial General/Lead state is declared above and rendered by the static HTML.

// Registry states: running, idle_done, failed:turn_limit, stopped:<reason>, failed.
const STATE_LABEL = { running: 'running', idle_done: 'idle', failed: 'failed', 'failed:turn_limit': 'failed (turn limit)' };
const stateKey = (s) => String(s || 'idle_done').replace(/[:\s]/g, '_');
const isRunning = (w) => Boolean(w) && String(w.state || '') === 'running';
const isWorker = (w) => Boolean(w) && w.id && w.id !== 'lead' && w.role !== 'btw' && !/^cron/i.test(String(w.role || w.id));
function elapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}

function applyWorkerCot(li, w) {
  if (!li) return;
  const live = w && w.live ? w.live : null;
  const thinking = String((live && live.thinking) || (w && w.lastThinking) || '').trim();
  const toolCalls = Array.isArray(live && live.toolCalls) && live.toolCalls.length
    ? live.toolCalls
    : (Array.isArray(w && w.lastToolCalls) ? w.lastToolCalls : []);
  const tools = Array.isArray(live && live.tools) ? live.tools : [];
  const active = isRunning(w) || Boolean(live && live.running);
  let det = li.querySelector(':scope > details.wcot');
  if (!thinking && !toolCalls.length && !tools.length && !active) {
    if (det) det.remove();
    return;
  }
  const wasOpen = det ? det.open : active;
  const userToggled = det && det.dataset.userToggled === '1';
  if (!det) {
    det = document.createElement('details');
    det.className = 'wcot';
    const sum = document.createElement('summary');
    const body = document.createElement('div');
    body.className = 'cot-body';
    det.append(sum, body);
    det.addEventListener('toggle', () => { det.dataset.userToggled = '1'; });
    const actions = li.querySelector('.wactions');
    if (actions) li.insertBefore(det, actions); else li.appendChild(det);
  }
  det.open = userToggled ? det.open : wasOpen;
  if (active) det.dataset.live = '1'; else delete det.dataset.live;
  const sum = det.querySelector('summary');
  const activeTools = tools.filter((t) => t && t.status !== 'done').map((t) => t.name).filter(Boolean);
  let label = active ? 'Working live \u00b7 CoT' : 'Chain of thought';
  if (activeTools.length) label += ' (' + activeTools.join(', ') + ')';
  else if (toolCalls.length) label += ' (' + toolCalls.length + ')';
  sum.textContent = label;
  const body = det.querySelector('.cot-body');
  body.replaceChildren();
  if (tools.length || toolCalls.length) {
    const ul = document.createElement('ul');
    ul.className = 'cot-tools';
    const items = tools.length
      ? tools.map((t) => (t.name || 'tool') + ' [' + (t.status || 'running') + ']' + (t.output ? ': ' + String(t.output).slice(0, 140) : ''))
      : toolCalls;
    for (const item of items) {
      const liItem = document.createElement('li');
      liItem.textContent = String(item);
      ul.appendChild(liItem);
    }
    body.appendChild(ul);
  }
  const pre = document.createElement('div');
  pre.className = 'cot-think';
  pre.textContent = thinking || (live && live.text ? String(live.text).slice(0, 400) : '') || (active ? 'Thinking\u2026' : '');
  if (pre.textContent) body.appendChild(pre);
}

// Reconcile one <ul> against a worker list (running-first order comes from the server).
function fillList(ul, list, withDot) {
  const known = new Set(list.map((w) => w.id));
  for (const n of Array.from(ul.children)) if (!known.has(n.dataset.id)) n.remove();
  const now = Date.now();
  let after = null;
  for (const w of list) {
    let li = ul.querySelector('[data-id="' + CSS.escape(w.id) + '"]');
    if (!li) {
      li = document.createElement('li');
      li.dataset.id = w.id;
      li.innerHTML = (withDot ? '<div class="wtop"><span class="dot"></span><span class="wrole"></span></div>' : '<span class="wrole"></span>') + '<span class="wsub"></span><span class="werr"></span><div class="wactions"><button type="button" data-worker-action="run">Run now</button><button type="button" data-worker-action="pause"></button></div>';
      li.querySelector('.wrole').textContent = w.role || w.id;
    }
    li.className = 'wk s-' + stateKey(w.state);
    li.querySelector('.wrole').textContent = w.name || ((w.role || 'worker') + ' · ' + w.id);
    const schedule = w.mode === 'recurring' ? ' · every ' + Math.round((w.everyMs || 0) / 60000) + 'm' : ' · once';
    li.querySelector('.wsub').textContent =
      (w.enabled === false ? 'paused' : (STATE_LABEL[w.state] || String(w.state || 'idle'))) + schedule + ' · ' + (w.runCount || 0) + ' runs';
    li.querySelector('.werr').textContent = w.lastError ? String(w.lastError).slice(0, 120) : '';
    applyWorkerSkills(li, w);
    applyWorkerCot(li, w);
    const runBtn = li.querySelector('[data-worker-action="run"]');
    runBtn.dataset.workerId = w.id;
    runBtn.disabled = w.enabled === false || isRunning(w);
    const pauseBtn = li.querySelector('[data-worker-action="pause"]');
    pauseBtn.dataset.workerId = w.id;
    pauseBtn.hidden = w.mode !== 'recurring';
    pauseBtn.dataset.workerAction = w.enabled === false ? 'resume' : 'pause';
    pauseBtn.textContent = w.enabled === false ? 'Resume' : 'Pause';
    const want = after ? after.nextElementSibling : ul.firstElementChild;
    if (li !== want) ul.insertBefore(li, want);
    after = li;
  }
}

// Right sidebar: running and recurring agents stay in the active list; finished one-shot workers collapse into Archived workers.
function renderAgents(list) {
  const workers = list.filter(isWorker).filter((w) => (w.orchestrationId || 'general') === currentOrchestration);
  const active = workers.filter(isActiveWorker);
  const archived = workers.filter((w) => !isActiveWorker(w));
  fillList(agentsUl, active, true);
  agentsEmpty.hidden = agentsUl.children.length > 0;
  agentsEmpty.textContent = 'No running agents.';
  if (archiveUl) fillList(archiveUl, archived, false);
  if (archiveBox) {
    archiveBox.hidden = archived.length === 0;
    const sum = archiveBox.querySelector('summary');
    if (sum) sum.textContent = 'Archived workers (' + archived.length + ')';
  }
}

const editOrchBox = document.getElementById('edit-orch-box');
const editOrchForm = document.getElementById('edit-orch');
let lastEditedOrchId = '';

function syncEditOrchForm(force) {
  if (!editOrchBox || !editOrchForm) return;
  const o = orchestrationList.find((x) => x.id === currentOrchestration && x.id !== 'general');
  editOrchBox.hidden = !o;
  if (!o) { lastEditedOrchId = ''; return; }
  if (!force && lastEditedOrchId === o.id && editOrchBox.open) return;
  lastEditedOrchId = o.id;
  document.getElementById('edit-orch-name').value = o.name || '';
  document.getElementById('edit-orch-cwd').value = o.cwd || '';
  document.getElementById('edit-orch-repo').value = o.repoUrl || '';
  const editModelEl = document.getElementById('edit-orch-model');
  if (editModelEl) editModelEl.value = o.model?.provider && o.model?.modelId ? (o.model.provider + ' ' + o.model.modelId) : '';
  document.getElementById('edit-orch-brief').value = o.instructions || '';
}

function repoMetaText(o, fallback) {
  const parts = [];
  if (o.branch) parts.push(o.branch + (o.dirty > 0 ? '*' : ''));
  parts.push(o.state || fallback || 'idle');
  return parts.join(' · ');
}

// Left sidebar lists durable repo orchestrators directly — flat list with real git branch + state.
function renderTargets(list) {
  orchestrationList = list && list.length ? list : orchestrationList;
  const root = orchestrationList.find((x) => x.id === 'general');
  const leadMeta = document.getElementById('lead-meta');
  if (leadMeta && root) leadMeta.textContent = repoMetaText(root, 'self-host');
  targetsBox.replaceChildren();
  for (const o of orchestrationList.filter((x) => x.id !== 'general')) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tgt';
    b.dataset.target = 'orchestration:' + o.id;
    b.dataset.conv = String(o.conversationId);
    b.dataset.orch = o.id;
    b.setAttribute('aria-current', String(currentOrchestration === o.id));
    const name = document.createElement('span'); name.className = 'tname'; name.textContent = o.name;
    const meta = document.createElement('span'); meta.className = 'tmeta'; meta.textContent = repoMetaText(o, 'idle');
    b.append(name, meta); targetsBox.appendChild(b);
  }
  syncEditOrchForm(false);
}

// Poll the read-only agent list on the shared backoff; paused while hidden.
async function pollWorkers() {
  if (document.hidden) return;
  try {
    const [r, or, sk] = await Promise.all([
      fetch('/api/workers'),
      fetch('/api/orchestrations'),
      fetch('/api/skills').catch(() => null),
    ]);
    if (r.status === 401 || or.status === 401 || sk?.status === 401) { location.reload(); return; }
    if (!r.ok) return;
    const d = await safeJson(r);
    const od = or.ok ? await safeJson(or) : null;
    // Missing/404/empty /api/skills must never break the poll.
    const sd = sk && sk.ok ? await safeJson(sk).catch(() => null) : null;
    if (!d || d._nonJson) return;
    const list = (d.workers || []).filter((w) => w && w.id && w.id !== 'lead');
    allWorkers = list;
    if (sd && !sd._nonJson && Array.isArray(sd.skills)) allSkills = sd.skills.map(normalizeSkill).filter(Boolean);
    renderTargets(od?.orchestrations || orchestrationList);
    renderAgents(list);
    renderStatus(d.status || null, list);
    renderSkillsPanel();
    renderWorkerFormSkills();
    renderSessionSkills();
    if (document.getElementById('walletCard')) pollWallet(false).catch(() => null);
    if (document.getElementById('x402Panel')) pollX402Tools().catch(() => null);
    agentsEmpty.textContent = list.length ? '' : 'No running agents.';
  } catch (e) {
    // Surface the real poll failure instead of a silently stale/empty sidebar.
    if (!agentsUl.children.length && !agentsEmpty.hidden) agentsEmpty.textContent = 'Poll failed: ' + String((e && e.message) || e);
  }
}
workersTimer = setInterval(pollWorkers, POLL_MS);

// Durable orchestration and worker controls. No prompt/LLM is needed to create or control these.
const orchStatus = document.getElementById('orch-status');
document.getElementById('new-orch').onsubmit = async (ev) => {
  ev.preventDefault();
  orchStatus.textContent = 'Creating…';
  try {
    const picked = parseModelValue(document.getElementById('orch-model')?.value || '');
    const payload = {
      name: document.getElementById('orch-name').value,
      preset: 'repo',
      group: 'Repos',
      cwd: document.getElementById('orch-cwd')?.value || '',
      repoUrl: document.getElementById('orch-repo')?.value || '',
      instructions: document.getElementById('orch-brief')?.value || '',
      provider: picked.provider,
      modelId: picked.modelId,
    };
    const r = await fetch('/api/orchestrations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await safeJson(r);
    if (!r.ok || d.error) throw new Error(d.error || 'Create failed');
    document.getElementById('new-orch').reset();
    const more = document.getElementById('orch-more');
    if (more) more.open = false;
    orchStatus.textContent = 'Added ' + d.name;
    await pollWorkers();
    setTarget('orchestration:' + d.id, d.conversationId, d.id);
  } catch (e) { orchStatus.textContent = String(e.message || e); }
};

if (editOrchForm) {
  editOrchForm.onsubmit = async (ev) => {
    ev.preventDefault();
    if (!currentOrchestration || currentOrchestration === 'general') return;
    orchStatus.textContent = 'Saving…';
    try {
      const picked = parseModelValue(document.getElementById('edit-orch-model')?.value || '');
      const payload = {
        id: currentOrchestration,
        name: document.getElementById('edit-orch-name').value,
        preset: 'repo',
        group: 'Repos',
        cwd: document.getElementById('edit-orch-cwd').value,
        repoUrl: document.getElementById('edit-orch-repo').value,
        instructions: document.getElementById('edit-orch-brief').value,
        provider: picked.provider,
        modelId: picked.modelId,
      };
      const r = await fetch('/api/orchestration-update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const d = await safeJson(r);
      if (!r.ok || d.error) throw new Error(d.error || 'Save failed');
      editOrchBox.open = false;
      orchStatus.textContent = 'Saved ' + d.name;
      await pollWorkers();
      syncEditOrchForm(true);
    } catch (e) { orchStatus.textContent = String(e.message || e); }
  };
}

const workerForm = document.getElementById('new-worker');
const workerMode = document.getElementById('worker-mode');
const intervalLabel = document.getElementById('worker-interval-label');
document.getElementById('toggle-worker-form').onclick = () => { workerForm.hidden = !workerForm.hidden; };
workerMode.onchange = () => { intervalLabel.hidden = workerMode.value !== 'recurring'; };
workerForm.onsubmit = async (ev) => {
  ev.preventDefault();
  const status = document.getElementById('worker-form-status');
  status.textContent = 'Creating…';
  try {
    const mode = workerMode.value;
    const payload = {
      orchestrationId: currentOrchestration,
      name: document.getElementById('worker-name').value,
      role: document.getElementById('worker-role')?.value || 'coder',
      goal: document.getElementById('worker-goal').value,
      mode,
      everyMs: mode === 'recurring' ? Number(document.getElementById('worker-minutes').value) * 60000 : undefined,
      skillIds: Array.from((document.getElementById('worker-skills')?.querySelectorAll('input[data-worker-form-skill]:checked')) || []).map((c) => c.value),
    };
    const r = await fetch('/api/orchestration-workers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await safeJson(r);
    if (!r.ok || d.error) throw new Error(d.error || 'Create failed');
    workerForm.reset(); intervalLabel.hidden = true; workerForm.hidden = true;
    status.textContent = mode === 'recurring' ? 'Recurring worker started.' : 'One-shot worker started.';
    await pollWorkers();
  } catch (e) { status.textContent = String(e.message || e); }
};

document.addEventListener('click', async (ev) => {
  const b = ev.target.closest?.('[data-worker-action]');
  if (!b) return;
  b.disabled = true;
  try {
    const r = await fetch('/api/orchestration-worker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workerId: b.dataset.workerId, action: b.dataset.workerAction }) });
    const d = await safeJson(r);
    if (!r.ok || d.error) throw new Error(d.error || 'Action failed');
    await pollWorkers();
  } catch (e) {
    document.getElementById('worker-form-status').textContent = String(e.message || e);
    b.disabled = false;
  }
});

// ---- reusable skills panel ----
const skillsPanel = document.getElementById('skillsPanel');
const skillForm = document.getElementById('skill-form');
const skillErr = document.getElementById('skill-err');
let editingSkillSlug = '';

function showSkillError(msg) {
  if (!skillErr) return;
  skillErr.textContent = msg || '';
  skillErr.hidden = !msg;
}

function openSkillForm(slug) {
  if (!skillForm) return;
  editingSkillSlug = slug || '';
  const sk = slug ? allSkills.find((s) => s.slug === slug) : null;
  document.getElementById('skill-name').value = sk ? sk.name : '';
  document.getElementById('skill-slug').value = sk ? sk.slug : '';
  document.getElementById('skill-desc').value = sk ? sk.description : '';
  document.getElementById('skill-body').value = sk ? sk.body : '';
  showSkillError('');
  skillForm.hidden = false;
  if (skillsPanel) skillsPanel.open = true;
}

function closeSkillForm() {
  if (!skillForm) return;
  editingSkillSlug = '';
  skillForm.hidden = true;
  skillForm.reset();
  showSkillError('');
}

document.getElementById('skill-new')?.addEventListener('click', () => openSkillForm(''));
document.getElementById('skill-cancel')?.addEventListener('click', closeSkillForm);
skillForm?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showSkillError('');
  const payload = {
    slug: document.getElementById('skill-slug').value.trim() || undefined,
    name: document.getElementById('skill-name').value.trim(),
    description: document.getElementById('skill-desc').value.trim(),
    body: document.getElementById('skill-body').value,
  };
  if (!payload.name) { showSkillError('Name is required'); return; }
  try {
    const r = await fetch('/api/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await safeJson(r);
    if (!r.ok || d.error) throw new Error(d.error || 'Save failed');
    closeSkillForm();
    await pollWorkers();
  } catch (e) { showSkillError(String(e.message || e)); }
});

// Click: session/card skill toggles, edit, delete.
document.addEventListener('click', async (ev) => {
  const toggle = ev.target.closest?.('[data-skill-toggle]');
  if (toggle) { await toggleSessionSkill(toggle.dataset.skillToggle); return; }
  const edit = ev.target.closest?.('[data-skill-edit]');
  if (edit) { openSkillForm(edit.dataset.skillEdit); return; }
  const del = ev.target.closest?.('[data-skill-delete]');
  if (del) {
    const slug = del.dataset.skillDelete;
    del.disabled = true;
    try {
      const r = await fetch('/api/skill-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug }) });
      const d = await safeJson(r);
      if (!r.ok || d.error) throw new Error(d.error || 'Delete failed');
      if (editingSkillSlug === slug) closeSkillForm();
      await pollWorkers();
    } catch (e) {
      document.getElementById('orch-status').textContent = String(e.message || e);
      del.disabled = false;
    }
  }
});

// Change: attach checkbox in the skills list, and per-worker (recurring) picker.
document.addEventListener('change', async (ev) => {
  const attach = ev.target.closest?.('[data-skill-attach]');
  if (attach) { await toggleSessionSkill(attach.dataset.skillAttach); return; }
  const pick = ev.target.closest?.('[data-worker-skill]');
  if (!pick) return;
  const li = pick.closest('li[data-id]');
  if (!li) return;
  const w = allWorkers.find((x) => x.id === li.dataset.id);
  if (!w) return;
  const ids = (Array.isArray(w.skillIds) ? w.skillIds.map(String) : []);
  const slug = pick.dataset.workerSkill;
  const next = pick.checked ? (ids.includes(slug) ? ids : ids.concat(slug)) : ids.filter((x) => x !== slug);
  try {
    const r = await fetch('/api/orchestration-worker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workerId: w.id, action: 'skills', skillIds: next }) });
    const d = await safeJson(r);
    if (!r.ok || d.error) throw new Error(d.error || 'Skill update failed');
    w.skillIds = next;
    renderAgents(allWorkers);
    renderSessionSkills();
  } catch (e) {
    document.getElementById('worker-form-status').textContent = String(e.message || e);
    pick.checked = !pick.checked;
  }
});

// ---- agent wallet & connected x402 / treg.to tools ----
const X402_PRESET_MAP = {
  slop: {
    slug: 'slop',
    name: 'Slop AI Detector',
    url: 'https://slop.paymentrequired.com/v1/detect',
    method: 'POST',
    protocol: 'x402',
    description: 'Detect AI-generated text via slop.paymentrequired.com x402 API',
    maxPriceUsd: 0.1,
    enabled: true,
  },
  vault: {
    slug: 'vault',
    name: 'PaymentRequired Vault',
    url: 'https://vault.paymentrequired.com/vault/list',
    method: 'POST',
    protocol: 'x402',
    description: 'Access PaymentRequired Vault endpoints via x402',
    maxPriceUsd: 0.01,
    enabled: true,
  },
  treg: {
    slug: 'treg',
    name: 'treg.to Tool Catalog',
    url: 'https://treg.to',
    method: 'POST',
    protocol: 'treg',
    description: 'Browse treg.to catalog (free GET) and call routed paid tools',
    maxPriceUsd: 0.1,
    enabled: true,
  },
};
let walletState = null;
let pendingWalletReqId = '';
let allX402Tools = [];
let editingX402Slug = '';

function fmtUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0.00';
  return n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2);
}

function shortAddr(addr) {
  const s = String(addr || '').trim();
  if (!s) return '';
  return s.length > 18 ? s.slice(0, 8) + '\u2026' + s.slice(-6) : s;
}

function fmtBtcBalance(btc, sats) {
  const sNum = sats !== null && sats !== undefined && sats !== '' ? Number(sats) : NaN;
  const bNum = btc !== null && btc !== undefined && btc !== '' ? Number(btc) : (Number.isFinite(sNum) ? sNum / 1e8 : NaN);
  if (!Number.isFinite(bNum) && !Number.isFinite(sNum)) return 'BTC \u2014';
  const btcStr = Number.isFinite(bNum) ? (bNum === 0 ? '0' : bNum.toFixed(8).replace(/0+$/, '').replace(/\.$/, '')) : '0';
  const satsInt = Number.isFinite(sNum) ? Math.round(sNum) : Math.round(bNum * 1e8);
  return btcStr + ' BTC (' + satsInt.toLocaleString('en-US') + ' sats)';
}

function renderWallet(w) {
  const card = document.getElementById('walletCard');
  if (!card || !w || typeof w.configured !== 'boolean') return;
  walletState = w;
  const addrEl = document.getElementById('wallet-addr');
  const copyBtn = document.getElementById('wallet-copy');
  const balEl = document.getElementById('wallet-bal');
  const spendEl = document.getElementById('wallet-spend');
  const statusEl = document.getElementById('wallet-status');
  const connectBtn = document.getElementById('wallet-connect');
  if (addrEl) {
    addrEl.textContent = w.configured ? (shortAddr(w.address) || 'Connected') : 'Not connected';
    addrEl.title = w.address ? String(w.address) : '';
  }
  if (copyBtn) {
    copyBtn.hidden = !(w.configured && w.address);
    copyBtn.dataset.addr = w.address ? String(w.address) : '';
  }
  if (balEl) {
    if (!w.configured) {
      balEl.textContent = 'USDC \u2014 \u00b7 BTC \u2014';
    } else {
      const usdcPart = (w.usdc !== null && w.usdc !== undefined) ? ('$' + fmtUsd(w.usdc) + ' USDC') : 'USDC \u2014';
      const btcPart = fmtBtcBalance(w.btc, w.sats);
      balEl.textContent = usdcPart + ' \u00b7 ' + btcPart;
    }
  }
  if (spendEl) {
    const sp = w.spend || null;
    spendEl.textContent = sp
      ? ('Today: $' + fmtUsd(sp.usd) + ' / $' + fmtUsd(sp.dailyCapUsd) + ' \u00b7 cap $' + fmtUsd(sp.maxCallUsd) + '/call')
      : '';
  }
  if (connectBtn) {
    connectBtn.hidden = Boolean(w.configured);
  }
  if (statusEl && !pendingWalletReqId) {
    statusEl.textContent = w.error ? String(w.error) : '';
  }
}

async function pollWallet(refresh) {
  const card = document.getElementById('walletCard');
  if (!card) return null;
  try {
    const r = await fetch(refresh ? '/api/wallet?refresh=1' : '/api/wallet').catch(() => null);
    if (!r || !r.ok) return null;
    const d = await safeJson(r).catch(() => null);
    if (d && !d._nonJson && typeof d.configured === 'boolean') renderWallet(d);
    return d;
  } catch {
    return null;
  }
}

function normalizeX402Tool(t) {
  if (!t || !t.slug) return null;
  return {
    slug: String(t.slug),
    name: String(t.name || t.slug),
    url: String(t.url || ''),
    method: String(t.method || 'POST'),
    protocol: String(t.protocol || 'x402'),
    description: String(t.description || ''),
    maxPriceUsd: Number.isFinite(Number(t.maxPriceUsd)) ? Number(t.maxPriceUsd) : 0,
    enabled: t.enabled !== false,
  };
}

function renderX402Panel() {
  const list = document.getElementById('x402List');
  const count = document.getElementById('x402Count');
  const empty = document.getElementById('x402-empty');
  if (!list) return;
  if (count) count.textContent = String(allX402Tools.length);
  if (empty) empty.hidden = allX402Tools.length > 0;
  const known = new Set(allX402Tools.map((t) => t.slug));
  for (const li of Array.from(list.children)) if (!known.has(li.dataset.slug)) li.remove();
  let after = null;
  for (const t of allX402Tools) {
    let li = list.querySelector('[data-slug="' + CSS.escape(t.slug) + '"]');
    if (!li) {
      li = document.createElement('li');
      li.className = 'skill-item';
      li.dataset.slug = t.slug;
      const name = document.createElement('span'); name.className = 'sname';
      const meta = document.createElement('span'); meta.className = 'sslug';
      const desc = document.createElement('span'); desc.className = 'sdesc';
      const acts = document.createElement('div'); acts.className = 'sacts';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.dataset.x402Toggle = t.slug;
      const toggleLabel = document.createElement('label');
      toggleLabel.append(toggle, document.createTextNode(' enabled'));
      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'sact'; edit.textContent = 'Edit';
      edit.dataset.x402Edit = t.slug;
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'sact'; del.textContent = 'Delete';
      del.dataset.x402Delete = t.slug;
      acts.append(toggleLabel, edit, del);
      li.append(name, meta, desc, acts);
    }
    li.querySelector('.sname').textContent = t.name;
    li.querySelector('.sslug').textContent = t.slug + ' \u00b7 ' + t.protocol + ' \u00b7 $' + fmtUsd(t.maxPriceUsd);
    li.querySelector('.sdesc').textContent = t.description;
    li.querySelector('[data-x402-toggle]').checked = t.enabled !== false;
    const want = after ? after.nextElementSibling : list.firstElementChild;
    if (li !== want) list.insertBefore(li, want);
    after = li;
  }
}

async function pollX402Tools() {
  const panel = document.getElementById('x402Panel');
  if (!panel) return null;
  try {
    const r = await fetch('/api/x402-tools').catch(() => null);
    if (!r || !r.ok) return null;
    const d = await safeJson(r).catch(() => null);
    if (d && !d._nonJson && Array.isArray(d.tools)) {
      allX402Tools = d.tools.map(normalizeX402Tool).filter(Boolean);
      renderX402Panel();
    }
    return d;
  } catch {
    return null;
  }
}

const x402Panel = document.getElementById('x402Panel');
const x402Form = document.getElementById('x402-form');
const x402Err = document.getElementById('x402-err');

function showX402Error(msg) {
  if (!x402Err) return;
  x402Err.textContent = msg || '';
  x402Err.hidden = !msg;
}

function openX402Form(slug) {
  if (!x402Form) return;
  editingX402Slug = slug || '';
  const t = slug ? allX402Tools.find((x) => x.slug === slug) : null;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('x402-name', t ? t.name : '');
  setVal('x402-slug', t ? t.slug : '');
  setVal('x402-protocol', t ? t.protocol : 'x402');
  setVal('x402-method', t ? t.method : 'POST');
  setVal('x402-url', t ? t.url : '');
  setVal('x402-cap', t ? String(t.maxPriceUsd) : '0.10');
  setVal('x402-desc', t ? t.description : '');
  showX402Error('');
  x402Form.hidden = false;
  if (x402Panel) x402Panel.open = true;
}

function closeX402Form() {
  if (!x402Form) return;
  editingX402Slug = '';
  x402Form.hidden = true;
  x402Form.reset();
  showX402Error('');
}

document.getElementById('x402-new')?.addEventListener('click', () => openX402Form(''));
document.getElementById('x402-cancel')?.addEventListener('click', closeX402Form);

x402Form?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showX402Error('');
  const getVal = (id) => String(document.getElementById(id)?.value || '').trim();
  const payload = {
    slug: getVal('x402-slug') || undefined,
    name: getVal('x402-name'),
    protocol: getVal('x402-protocol') || 'x402',
    method: getVal('x402-method') || 'POST',
    url: getVal('x402-url') || undefined,
    maxPriceUsd: Number(getVal('x402-cap') || '0.10'),
    description: getVal('x402-desc'),
    enabled: true,
  };
  if (!payload.name) { showX402Error('Name is required'); return; }
  try {
    const r = await fetch('/api/x402-tools', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await safeJson(r);
    if (!r.ok || !d || d.error) throw new Error((d && d.error) || 'Save failed');
    closeX402Form();
    await pollX402Tools();
  } catch (e) { showX402Error(String(e.message || e)); }
});

document.getElementById('wallet-refresh')?.addEventListener('click', async () => {
  const st = document.getElementById('wallet-status');
  if (st) st.textContent = 'Refreshing\u2026';
  await pollWallet(true);
  if (st && st.textContent === 'Refreshing\u2026') st.textContent = '';
});

document.getElementById('wallet-copy')?.addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  const addr = btn?.dataset?.addr || walletState?.address || '';
  if (!addr) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(addr);
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  } catch {}
});

document.getElementById('wallet-connect')?.addEventListener('click', async () => {
  const st = document.getElementById('wallet-status');
  const link = document.getElementById('wallet-approve-link');
  const confirmBtn = document.getElementById('wallet-confirm');
  if (st) st.textContent = 'Starting Nuri Wallet connect\u2026';
  try {
    const r = await fetch('/api/wallet-connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d = await safeJson(r);
    if (!r.ok || !d || d.error) throw new Error((d && d.error) || 'Connect failed');
    if (d.status === 'done') {
      pendingWalletReqId = '';
      if (link) link.hidden = true;
      if (confirmBtn) confirmBtn.hidden = true;
      if (st) st.textContent = 'Wallet connected.';
      await pollWallet(true);
      return;
    }
    pendingWalletReqId = String(d.request_id || '');
    if (d.approval_url && String(d.approval_url).toLowerCase().startsWith('https://')) {
      if (link) { link.href = String(d.approval_url); link.hidden = false; }
      try { window.open(String(d.approval_url), '_blank', 'noopener,noreferrer'); } catch {}
    }
    if (confirmBtn) confirmBtn.hidden = false;
    if (st) st.textContent = 'Approve in Nuri Wallet, then click I approved.';
  } catch (e) {
    if (st) st.textContent = String(e.message || e);
  }
});

document.getElementById('wallet-confirm')?.addEventListener('click', async () => {
  const st = document.getElementById('wallet-status');
  const link = document.getElementById('wallet-approve-link');
  const confirmBtn = document.getElementById('wallet-confirm');
  if (!pendingWalletReqId) return;
  if (st) st.textContent = 'Checking approval\u2026';
  try {
    const r = await fetch('/api/wallet-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: pendingWalletReqId }),
    });
    const d = await safeJson(r);
    if (!r.ok || !d || d.error) throw new Error((d && d.error) || 'Approval check failed');
    if (d.status === 'done') {
      pendingWalletReqId = '';
      if (link) link.hidden = true;
      if (confirmBtn) confirmBtn.hidden = true;
      if (st) st.textContent = 'Wallet connected.';
      await pollWallet(true);
    } else {
      if (st) st.textContent = 'Waiting for approval\u2026';
    }
  } catch (e) {
    if (st) st.textContent = String(e.message || e);
  }
});

document.addEventListener('click', async (ev) => {
  const presetBtn = ev.target.closest?.('[data-x402-preset]');
  if (presetBtn) {
    const preset = X402_PRESET_MAP[presetBtn.dataset.x402Preset];
    if (!preset) return;
    presetBtn.disabled = true;
    showX402Error('');
    try {
      const r = await fetch('/api/x402-tools', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(preset) });
      const d = await safeJson(r);
      if (!r.ok || !d || d.error) throw new Error((d && d.error) || 'Preset add failed');
      if (x402Panel) x402Panel.open = true;
      await pollX402Tools();
    } catch (e) {
      showX402Error(String(e.message || e));
    } finally {
      presetBtn.disabled = false;
    }
    return;
  }
  const edit = ev.target.closest?.('[data-x402-edit]');
  if (edit) { openX402Form(edit.dataset.x402Edit); return; }
  const del = ev.target.closest?.('[data-x402-delete]');
  if (del) {
    const slug = del.dataset.x402Delete;
    del.disabled = true;
    showX402Error('');
    try {
      const r = await fetch('/api/x402-tool-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug }) });
      const d = await safeJson(r);
      if (!r.ok || !d || d.error) throw new Error((d && d.error) || 'Delete failed');
      if (editingX402Slug === slug) closeX402Form();
      await pollX402Tools();
    } catch (e) {
      showX402Error(String(e.message || e));
      del.disabled = false;
    }
  }
});

document.addEventListener('change', async (ev) => {
  const tog = ev.target.closest?.('[data-x402-toggle]');
  if (!tog) return;
  const slug = tog.dataset.x402Toggle;
  const enabled = Boolean(tog.checked);
  showX402Error('');
  try {
    const r = await fetch('/api/x402-tool-toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug, enabled }) });
    const d = await safeJson(r);
    if (!r.ok || !d || d.error) throw new Error((d && d.error) || 'Toggle failed');
    await pollX402Tools();
  } catch (e) {
    showX402Error(String(e.message || e));
    tog.checked = !enabled;
  }
});

// ---- responsive drawers ----
const leftCol = document.getElementById('leftCol');
const rightCol = document.getElementById('rightCol');
const backdrop = document.getElementById('backdrop');
const tLeft = document.getElementById('tLeft');
const tRight = document.getElementById('tRight');
function closeDrawers() {
  for (const el of [leftCol, rightCol]) el.classList.remove('open');
  tLeft.setAttribute('aria-expanded', 'false');
  tRight.setAttribute('aria-expanded', 'false');
  backdrop.hidden = true;
}
function toggleDrawer(el, btn) {
  const open = !el.classList.contains('open');
  closeDrawers();
  if (!open) return;
  el.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  backdrop.hidden = false;
}
tLeft.onclick = () => toggleDrawer(leftCol, tLeft);
tRight.onclick = () => toggleDrawer(rightCol, tRight);
backdrop.onclick = closeDrawers;
addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeDrawers(); });


// Poll pending Click-to-Sign SSH challenges when swarm is working or every 1.5s
async function pollSsh() {
  try {
    const r = await fetch('/api/ssh-sign/pending');
    if (r.ok) {
      const d = await safeJson(r);
      if (!d || d._nonJson) return;
      const p = (d.pending || [])[0] || null;
      currentSshReq = p;
      if (p) {
        sshDesc.textContent = 'SSH request: ' + p.sshCommand;
        sshBar.style.display = 'flex';
      } else {
        sshBar.style.display = 'none';
      }
    }
  } catch {}
}
sshTimer = setInterval(pollSsh, 1500);
addEventListener('unload', () => { clearTimeout(pollTimer); clearInterval(workersTimer); clearInterval(sshTimer); });

sshApprove.onclick = async () => {
  if (!currentSshReq) return;
  const req = currentSshReq;
  sshApprove.disabled = true;
  sshDesc.textContent = 'Signing on local Nuri Smartcard…';
  try {
    const sr = await fetch(BRIDGE + '/ssh-sign', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(req)
    });
    const sig = await sr.json();
    if (!sr.ok || !sig.ok) throw new Error(sig.error || 'Local smartcard bridge failed');
    await fetch('/api/ssh-sign/resolve', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ id: req.id, approve: true, ...sig })
    });
    sshBar.style.display = 'none';
    currentSshReq = null;
  } catch (e) {
    sshDesc.textContent = 'Smartcard error: ' + (e.message || e);
  } finally {
    sshApprove.disabled = false;
  }
};

sshDeny.onclick = async () => {
  if (!currentSshReq) return;
  const id = currentSshReq.id;
  sshBar.style.display = 'none';
  currentSshReq = null;
  await fetch('/api/ssh-sign/resolve', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ id, approve: false, error: 'Denied by Emin in browser' })
  });
};

function fit() {
  q.style.height = 'auto';
  q.style.height = Math.min(q.scrollHeight, 192) + 'px';
}
q.addEventListener('input', fit);

async function send(steer = false) {
  let text = q.value.trim();
  const imgs = window.chatImages ? window.chatImages.take() : [];
  if (!text && !imgs.length) return;
  const requestId = globalThis.crypto?.randomUUID?.();
  let payloadImages = [];
  let fileBlocks = [];
  if (imgs.length) {
    try {
      payloadImages = await window.chatImages.toDataUrls(imgs);
      if (window.chatImages.toTextBlocks) {
        fileBlocks = await window.chatImages.toTextBlocks(imgs);
      }
    } catch (e) {
      window.chatImages.note(e.message || 'Attachment read failed', true);
      return;
    }
  }
  if (fileBlocks.length) {
    const fence = '\\u0060\\u0060\\u0060';
    const appendix = fileBlocks.map((fb) => 'File: ' + fb.name + '\\n' + fence + '\\n' + fb.text + '\\n' + fence).join('\\n\\n');
    text = text ? (text + '\\n\\n' + appendix) : appendix;
  }
  q.value = '';
  fit();
  const userNode = addHtml('u', '', text);
  if (userNode) {
    userNode.dataset.raw = text;
    if (payloadImages.length) {
      const box = document.createElement('div');
      box.className = 'himages';
      payloadImages.forEach((p) => {
        const img = document.createElement('img');
        img.src = p.dataUrl;
        img.alt = p.name;
        box.appendChild(img);
      });
      userNode.appendChild(box);
    }
  }
  if (text) {
    renderMd(text).then((h) => {
      if (h && userNode && userNode.isConnected) {
        const keepImgs = userNode.querySelector('.himages');
        userNode.innerHTML = h;
        if (keepImgs) userNode.appendChild(keepImgs);
        renderContent(userNode);
      }
    });
  }
  for (const old of Array.from(log.querySelectorAll('.pending'))) {
    if (old !== userNode && old.dataset.settled === '1') old.remove();
  }
  const pending = addHtml('a', '', '…');
  schedulePoll(BUSY_POLL_MS);
  try {
    const r = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, steer, requestId, targetWorkerId: target, images: payloadImages })
    });
    if (r.status === 401) { location.reload(); return; }
    const d = await safeJson(r);
    const anchorNodes = log.querySelectorAll('[data-id]');
    const anchorId = anchorNodes.length ? (anchorNodes[anchorNodes.length - 1].dataset.id || '') : '';
    const markSettled = (local) => {
      for (const n of [userNode, pending]) {
        if (!n) continue;
        n.dataset.settled = '1';
        if (local) { n.dataset.local = '1'; n.dataset.anchorId = anchorId; }
      }
    };
    // Single accepted-send cleanup: every accepted path (text/html/images/reload/pending)
    // clears the composer deck exactly once and revokes its object URLs. Error paths keep
    // the attachments so the user can retry. Runs before rendering so a render throw
    // cannot leave stale thumbnails behind. History thumbnails are unaffected.
    let deckCleared = false;
    const acceptSend = () => {
      if (deckCleared || !imgs.length) return;
      deckCleared = true;
      window.chatImages.clear();
    };
    if (r.ok && !(d && d.error)) acceptSend();
    let waitForBackend = false;
    if (r.status === 413) {
      markSettled(true);
      pending.classList.add('err');
      pending.textContent = 'Error: Payload too large (max 4MB per image, 20MB total).';
    } else if (!d || d._nonJson || r.status === 502 || r.status === 503 || r.status === 504) {
      waitForBackend = true;
      pending.textContent = 'Swarm reloading — syncing reply…';
      setTimeout(() => { syncHistory().catch(() => {}); }, 2000);
    } else if (d.error) {
      markSettled(true);
      pending.classList.add('err');
      pending.textContent = 'Error: ' + d.error +
        (payloadImages.length ? ' — the current model may not accept images; switch to a vision model.' : '');
    } else if (d.html) {
      const oldDet = pending.querySelector(':scope > details.cot');
      pending.innerHTML = d.html;
      if (oldDet) pending.insertBefore(oldDet, pending.firstChild);
      renderContent(pending);
      if (d.thinking || (d.toolCalls && d.toolCalls.length)) {
        applyCot(pending, { thinking: d.thinking, toolCalls: d.toolCalls, live: false });
      }
    } else {
      pending.textContent = d.text || '(done)';
      if (d && (d.thinking || (d.toolCalls && d.toolCalls.length))) {
        applyCot(pending, { thinking: d.thinking, toolCalls: d.toolCalls, live: false });
      }
    }
    if (!waitForBackend && d && !d.error) {
      const localOnly = d.route === 'command' || d.route === 'btw' || d.route === 'reinforce' || d.route === 'invalid' ||
        (d.conversationId && Number(d.conversationId) !== Number(currentConv));
      markSettled(localOnly);
      if (!localOnly) {
        await syncHistory().catch(() => {});
      }
    }
  } catch (e) {
    pending.textContent = 'Swarm reconnecting — syncing reply…';
    setTimeout(() => { syncHistory().catch(() => {}); }, 2000);
  } finally {
    log.scrollTop = log.scrollHeight;
    schedulePoll(POLL_MS);
  }
}

const composerForm = document.getElementById('f');
composerForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  send(false);
});

q.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey) {
    ev.preventDefault();
    composerForm.requestSubmit();
    return;
  }
  // Ctrl/Cmd+V is handled by chat-images.js so pasted text stays untouched.
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
    ev.preventDefault();
    send(true);
  }
});

hydrate();
pollSsh();
pollWorkers();
schedulePoll(POLL_MS);
</script>
</body>
</html>`;
}

export async function startWebServer({
  port = PORT,
  host = "127.0.0.1",
  sockPath = DEFAULT_SOCK,
  authDbPath = DEFAULT_AUTH_DB,
  bridgeSecretFile = join(dirname(authDbPath), "ssh-bridge.secret"),
  rpId = RP_ID,
  origin = ORIGIN,
  origins = ORIGINS_ENV,
} = {}) {
  const dataDirResolved = dirname(authDbPath);
  await mkdir(dirname(authDbPath), { recursive: true });
  await mkdir(dirname(bridgeSecretFile), { recursive: true });
  const auth = openPasskeyStore(authDbPath, { rpId, rpName: rpId, expectedOrigin: origin });
  const allowedOrigins = buildAllowedOrigins(rpId, origin, origins);
  const resolveReqOrigin = (req) => {
    const rawHost = String(req.headers.host || "").trim().toLowerCase();
    return allowedOrigins.byHost.get(rawHost) || allowedOrigins.byHost.get(rawHost.split(":")[0]) || allowedOrigins.fallback;
  };

  // Local 0600 shared secret so ONLY local `swarm` user SSH helper can post `/internal/ssh-sign/request`
  let bridgeSecret = "";
  try {
    bridgeSecret = (await readFile(bridgeSecretFile, "utf8")).trim();
  } catch {}
  if (!bridgeSecret) {
    bridgeSecret = randomBytes(32).toString("base64url");
    writeFileSync(bridgeSecretFile, bridgeSecret + "\n", { mode: 0o600 });
  }
  const bridgeSecretBuf = Buffer.from(bridgeSecret, "utf8");

  // Pending Click-to-Sign SSH challenges (id -> { req, resolve, timer })
  const pendingSsh = new Map();
  // Tiny TTL cache for the sidebar worker list (avoids a socket round-trip per poll)
  let workersCache = null;
  const WORKERS_TTL_MS = 2000;

  const server = createServer(async (req, res) => {
    const sendJson = (code, obj, extraHeaders = {}) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...extraHeaders });
      res.end(JSON.stringify(obj));
    };
    const sendHtml = (code, html, extraHeaders = {}) => {
      res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS, ...extraHeaders });
      res.end(html);
    };
    const sendAsset = (code, body, type) => {
      res.writeHead(code, { "Content-Type": type, ...SECURITY_HEADERS, "Cache-Control": "public, max-age=3600" });
      res.end(body);
    };
    const assetFile = async (relPath, type) => {
      try {
        return sendAsset(200, await readFile(new URL(relPath, import.meta.url)), type);
      } catch {
        return sendJson(404, { error: "not_found" });
      }
    };

    try {
      const reqAuth = resolveReqOrigin(req);
      const url = new URL(req.url || "/", reqAuth.origin);
      const ip = req.headers["x-real-ip"] || req.socket.remoteAddress || "unknown";

      // Internal loopback-only endpoint called by vps-ssh-sk-helper.mjs when `ssh` runs on VPS
      if (req.method === "POST" && url.pathname === "/internal/ssh-sign/request") {
        const remote = req.socket.remoteAddress || "";
        if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
          return sendJson(403, { error: "Loopback only" });
        }
        const hdr = Buffer.from(String(req.headers["x-bridge-secret"] || ""), "utf8");
        if (hdr.length !== bridgeSecretBuf.length || !timingSafeEqual(hdr, bridgeSecretBuf)) {
          return sendJson(403, { error: "Forbidden" });
        }
        const body = await readJsonLimited(req, 16_384);
        const id = randomBytes(12).toString("base64url");
        const item = {
          id,
          application: String(body.application || "ssh:"),
          dataHex: String(body.dataHex || ""),
          keyHandleHex: String(body.keyHandleHex || ""),
          flags: Number(body.flags || 1),
          sshCommand: String(body.sshCommand || "ssh"),
          createdAt: Date.now(),
        };
        const result = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            pendingSsh.delete(id);
            resolve({ ok: false, error: "Timed out waiting for browser smartcard approval" });
          }, 90_000);
          pendingSsh.set(id, { item, resolve, timer });
        });
        return sendJson(result.ok ? 200 : 403, result);
      }

      const cookies = parseCookies(req.headers.cookie);
      const authed = auth.verifySession(cookies[COOKIE_NAME]);

      if (req.method === "GET" && url.pathname === "/healthz") {
        return sendJson(200, { ok: true });
      }

      if (req.method === "GET" && url.pathname.startsWith("/enroll/")) {
        const rawTok = decodeURIComponent(url.pathname.slice("/enroll/".length));
        const valid = auth.checkEnrollToken(rawTok);
        if (!valid) {
          console.error(`[WEBAUTHN_FAIL] ip=${ip} reason=invalid_enroll_token`);
          return sendJson(404, { error: "not_found" });
        }
        return sendHtml(200, renderSolarizedGate({ enrollToken: rawTok, enrollLabel: valid.label, brand: reqAuth.rpId }));
      }

      if (req.method === "POST" && url.pathname === "/auth/register/options") {
        const body = await readJsonLimited(req, 4096);
        try {
          return sendJson(200, auth.beginRegistration(body.token, { rpId: reqAuth.rpId, rpName: reqAuth.rpId }));
        } catch (err) {
          console.error(`[WEBAUTHN_FAIL] ip=${ip} reason=${err.message}`);
          return sendJson(403, { error: "Forbidden" });
        }
      }

      if (req.method === "POST" && url.pathname === "/auth/register/verify") {
        const body = await readJsonLimited(req, 16_384);
        try {
          const out = auth.finishRegistration(body, { rpId: reqAuth.rpId, expectedOrigin: reqAuth.origin });
          return sendJson(200, { ok: true, label: out.label }, { "Set-Cookie": sessionCookieHeader(out.sessionToken) });
        } catch (err) {
          console.error(`[WEBAUTHN_FAIL] ip=${ip} reason=${err.message}`);
          return sendJson(403, { error: err.message });
        }
      }

      if (req.method === "POST" && url.pathname === "/auth/login/options") {
        try {
          return sendJson(200, auth.beginAuthentication({ rpId: reqAuth.rpId }));
        } catch (err) {
          return sendJson(403, { error: err.message });
        }
      }

      if (req.method === "POST" && url.pathname === "/auth/login/verify") {
        const body = await readJsonLimited(req, 16_384);
        try {
          const out = auth.finishAuthentication(body, { rpId: reqAuth.rpId, expectedOrigin: reqAuth.origin });
          return sendJson(200, { ok: true }, { "Set-Cookie": sessionCookieHeader(out.sessionToken) });
        } catch (err) {
          console.error(`[WEBAUTHN_FAIL] ip=${ip} reason=${err.message}`);
          return sendJson(403, { error: "Authentication failed" });
        }
      }

      if (!authed) {
        if (req.method === "GET" && url.pathname === "/") {
          return sendHtml(200, renderSolarizedGate({ brand: reqAuth.rpId }));
        }
        return sendJson(401, { error: "Passkey required" });
      }

      if (req.method === "GET" && url.pathname === "/") {
        return sendHtml(200, renderMinimalChat({ brand: reqAuth.rpId }));
      }

      // Static chat assets (same-origin, cacheable; CSP script-src 'self')
      if (req.method === "GET" && url.pathname === "/chat-client.js") {
        return assetFile("./chat-client.js", "text/javascript; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/mermaid-vendor.js") {
        return assetFile("../node_modules/mermaid/dist/mermaid.min.js", "text/javascript; charset=utf-8");
      }

      if (req.method === "GET" && url.pathname === "/chat-images.js") {
        return assetFile("./chat-images.js", "text/javascript; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/image/")) {
        const id = url.pathname.slice("/api/image/".length);
        if (!ID_RE.test(id)) return sendJson(404, { error: "not_found" });
        for (const ext of ["png", "jpg", "gif", "webp"]) {
          try {
            const buf = await readFile(join(dataDirResolved, "images", `${id}.${ext}`));
            res.writeHead(200, {
              "Content-Type": ext === "jpg" ? "image/jpeg" : `image/${ext}`,
              ...SECURITY_HEADERS,
              "Cache-Control": "private, max-age=31536000, immutable",
            });
            return res.end(buf);
          } catch {}
        }
        return sendJson(404, { error: "not_found" });
      }

      if (req.method === "POST" && url.pathname === "/api/render") {
        const body = await readJsonLimited(req, 65_536);
        return sendJson(200, { html: renderMarkdown(String(body.text || "")) });
      }

      if (req.method === "GET" && url.pathname === "/api/ssh-sign/pending") {
        const pending = Array.from(pendingSsh.values()).map((p) => p.item);
        return sendJson(200, { pending });
      }

      if (req.method === "POST" && url.pathname === "/api/ssh-sign/resolve") {
        const body = await readJsonLimited(req, 8192);
        const entry = pendingSsh.get(String(body.id || ""));
        if (!entry) return sendJson(404, { error: "No such pending SSH request" });
        clearTimeout(entry.timer);
        pendingSsh.delete(entry.item.id);
        if (!body.approve) {
          entry.resolve({ ok: false, error: String(body.error || "Denied") });
          return sendJson(200, { ok: true });
        }
        entry.resolve({
          ok: true,
          flags: String(body.flags || "01"),
          counter: Number(body.counter || 1),
          sigR: String(body.sigR || ""),
          sigS: String(body.sigS || ""),
        });
        return sendJson(200, { ok: true });
      }

      if (req.method === "GET" && url.pathname === "/api/workers") {
        // Short cache: sidebar polls; daemon snapshot is authoritative, never guessed.
        const now = Date.now();
        if (!workersCache || now - workersCache.at > WORKERS_TTL_MS) {
          const [out, st] = await Promise.all([
            unixRpc(sockPath, "GET", "/workers"),
            unixRpc(sockPath, "GET", "/status").catch(() => null),
          ]);
          if (out?.error) return sendJson(500, out);
          const statusSummary = st && !st.error
            ? { lead: st.lead || null, liveTasks: st.liveTasks || 0, usage: { totalTokens: st.usage?.totalTokens || 0, costUsd: st.usage?.costUsd || 0 } }
            : null;
          workersCache = { at: now, body: { workers: out?.workers || [], status: statusSummary } };
        }
        return sendJson(200, workersCache.body, { "Cache-Control": "private, max-age=2" });
      }

      if (req.method === "GET" && url.pathname === "/api/orchestrations") {
        const out = await unixRpc(sockPath, "GET", "/orchestrations");
        return sendJson(out?.error ? 500 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/orchestrations") {
        const body = await readJsonLimited(req, 16_384);
        const out = await unixRpc(sockPath, "POST", "/orchestrations", {
          name: body.name,
          preset: body.preset,
          group: body.group,
          cwd: body.cwd,
          repoUrl: body.repoUrl,
          instructions: body.instructions,
          provider: body.provider,
          modelId: body.modelId,
          skillIds: body.skillIds,
        });
        return sendJson(out?.error ? 400 : 201, out);
      }
      if (req.method === "POST" && url.pathname === "/api/orchestration-update") {
        const body = await readJsonLimited(req, 16_384);
        const out = await unixRpc(sockPath, "POST", "/orchestration-update", body);
        if (!out?.error) workersCache = null;
        return sendJson(out?.error ? 400 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/orchestration-workers") {
        const body = await readJsonLimited(req, 32_768);
        const out = await unixRpc(sockPath, "POST", "/orchestration-workers", body);
        workersCache = null;
        return sendJson(out?.error ? 400 : 201, out);
      }
      if (req.method === "POST" && url.pathname === "/api/orchestration-worker") {
        const body = await readJsonLimited(req, 8192);
        const out = await unixRpc(sockPath, "POST", "/orchestration-worker", body);
        workersCache = null;
        return sendJson(out?.error ? 400 : 200, out);
      }

      if (req.method === "GET" && url.pathname === "/api/skills") {
        const out = await unixRpc(sockPath, "GET", "/skills");
        return sendJson(out?.error ? 500 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/skills") {
        const body = await readJsonLimited(req, 32_768);
        const out = await unixRpc(sockPath, "POST", "/skills", {
          slug: body.slug,
          name: body.name,
          description: body.description,
          body: body.body,
        });
        return sendJson(out?.error ? 400 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/skill-delete") {
        const body = await readJsonLimited(req, 4096);
        const out = await unixRpc(sockPath, "POST", "/skill-delete", { slug: body.slug });
        workersCache = null;
        return sendJson(out?.error ? 400 : 200, out);
      }

      if (req.method === "GET" && url.pathname === "/api/wallet") {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const out = await unixRpc(sockPath, "GET", refresh ? "/wallet?refresh=1" : "/wallet");
        if (out && typeof out === "object") delete out.wallet_key;
        return sendJson(out?.error && !("configured" in out) ? 500 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/wallet-connect") {
        const body = await readJsonLimited(req, 4096);
        const out = await unixRpc(sockPath, "POST", "/wallet-connect", {
          requestId: body.requestId || body.request_id || undefined,
        });
        if (out && typeof out === "object") delete out.wallet_key;
        return sendJson(out?.error ? 400 : 200, out);
      }
      if (req.method === "GET" && url.pathname === "/api/x402-tools") {
        const out = await unixRpc(sockPath, "GET", "/x402-tools");
        return sendJson(out?.error ? 500 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/x402-tools") {
        const body = await readJsonLimited(req, 16_384);
        const out = await unixRpc(sockPath, "POST", "/x402-tools", {
          slug: body.slug,
          name: body.name,
          url: body.url,
          method: body.method,
          protocol: body.protocol,
          description: body.description,
          maxPriceUsd: body.maxPriceUsd,
          enabled: body.enabled,
        });
        return sendJson(out?.error ? 400 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/x402-tool-toggle") {
        const body = await readJsonLimited(req, 4096);
        const out = await unixRpc(sockPath, "POST", "/x402-tool-toggle", {
          slug: body.slug,
          enabled: body.enabled,
        });
        return sendJson(out?.error ? 400 : 200, out);
      }
      if (req.method === "POST" && url.pathname === "/api/x402-tool-delete") {
        const body = await readJsonLimited(req, 4096);
        const out = await unixRpc(sockPath, "POST", "/x402-tool-delete", { slug: body.slug });
        return sendJson(out?.error ? 400 : 200, out);
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const st = await unixRpc(sockPath, "GET", "/status");
        if (st?.error) return sendJson(500, st);
        return sendJson(200, {
          lead: st.lead || null,
          liveTasks: st.liveTasks || 0,
          pendingSubmissions: st.pendingSubmissions || 0,
          usage: st.usage || null,
        });
      }

      if (req.method === "GET" && url.pathname === "/api/history") {
        const max = Math.min(Math.max(Number(url.searchParams.get("max") || 40) || 40, 1), 200);
        const requestedConv = Number(url.searchParams.get("convId") || "1");
        const convId = Number.isSafeInteger(requestedConv) && requestedConv > 0 ? requestedConv : 1;
        const out = await unixRpc(sockPath, "GET", `/transcript?convId=${convId}&max=${max}`);
        if (out?.error) return sendJson(500, out);
        // Entry ids let the client reconcile in place (no re-render wipe, no duplicates).
        const entries = [];
        for (const e of out?.entries || []) {
          const text = String(e.text || "");
          const thinking = String(e.thinking || "").trim();
          const toolCalls = Array.isArray(e.toolCalls) ? e.toolCalls.filter(Boolean).map(String) : [];
          if (e.role === "user") {
            const clean = text.replace(/^\[ROUTER_HINT:[^\]]+\]\n/, "");
            entries.push({ id: e.id, role: "user", text: clean, html: renderMarkdown(clean), ...(e.images?.length ? { images: e.images } : {}) });
          } else if (e.role === "assistant") {
            const cot = {
              ...(thinking ? { thinking } : {}),
              ...(toolCalls.length ? { toolCalls } : {}),
            };
            if (text) {
              entries.push({ id: e.id, role: "assistant", text, html: renderMarkdown(text), ...cot });
            } else if (e.errorMessage) {
              const errText = `Error: ${e.errorMessage}`;
              entries.push({ id: e.id, role: "assistant", isError: true, text: errText, html: renderMarkdown(errText), ...cot });
            } else if (thinking || toolCalls.length) {
              entries.push({ id: e.id, role: "assistant", text: "", html: "", ...cot });
            }
          }
        }
        const live = out?.live
          ? {
              ...out.live,
              ...(out.live.text ? { html: renderMarkdown(String(out.live.text)) } : {}),
            }
          : null;
        return sendJson(200, { conversationId: out?.conversationId || 1, entries, ...(live ? { live } : {}) });
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        const body = await readJsonLimited(req, MAX_BODY_BYTES);
        const text = String(body.text || "").trim();
        let images = [];
        try {
          images = await storeImages(dataDirResolved, body.images);
        } catch (err) {
          const msg = String(err?.message || err);
          return sendJson(msg.startsWith("Payload") ? 413 : 400, { error: msg });
        }
        if (!text && !images.length) return sendJson(400, { error: "Empty prompt" });
        if (!images.length) {
          const out = await unixRpc(sockPath, "POST", "/chat", {
            text,
            steer: !!body.steer,
            targetWorkerId: body.targetWorkerId || "lead",
            requestId: body.requestId,
            wait: true,
          });
          if (out && !out.error && out.text) out.html = renderMarkdown(out.text);
          return sendJson(out?.error ? 500 : 200, out);
        }
        // Images present: ship base64 content blocks alongside the text.
        const payload = [];
        for (const i of images) {
          payload.push({ mimeType: i.mimeType, data: (await readFile(join(dataDirResolved, "images", `${i.id}.${extOf(i.mimeType)}`))).toString("base64") });
        }
        const out = await unixRpc(sockPath, "POST", "/chat", {
          text,
          images: payload,
          steer: !!body.steer,
          targetWorkerId: body.targetWorkerId || "lead",
          requestId: body.requestId,
          wait: true,
        });
        if (out && !out.error && out.text) out.html = renderMarkdown(out.text);
        if (out && !out.error) out.images = images.map((i) => i.id);
        return sendJson(out?.error ? 500 : 200, out);
      }

      if (req.method === "POST" && url.pathname === "/api/model") {
        const body = await readJsonLimited(req, 4096);
        const out = await unixRpc(sockPath, "POST", "/model", {
          provider: String(body.provider || ""),
          modelId: String(body.modelId || ""),
        });
        workersCache = null; // next poll reflects the new Lead model immediately
        return sendJson(out?.error ? 400 : 200, out);
      }

      if (req.method === "POST" && url.pathname === "/auth/logout") {
        auth.revokeSession(cookies[COOKIE_NAME]);
        return sendJson(200, { ok: true }, { "Set-Cookie": sessionCookieHeader("", 0) });
      }

      return sendJson(404, { error: "not_found" });
    } catch (err) {
      return sendJson(500, { error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const shutdown = () => {
    server.close();
    auth.close();
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  return { server, auth, port, bridgeSecret };
}

const isMain = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const cmd = process.argv[2] || "serve";
  if (cmd === "enroll") {
    await mkdir(dirname(DEFAULT_AUTH_DB), { recursive: true });
    const label = process.argv[3] || "passkey";
    const baseOrigin = (process.argv[4] || ORIGIN).replace(/\/+$/, "");
    const ttlMin = Math.min(Math.max(Number(process.argv[5] || "120") || 120, 5), 1440);
    const store = openPasskeyStore(DEFAULT_AUTH_DB, { rpId: RP_ID, rpName: RP_ID, expectedOrigin: ORIGIN });
    const { token, expiresAt } = store.createEnrollToken(label, ttlMin * 60_000);
    store.close();
    console.log(`${baseOrigin}/enroll/${token}  (label=${label}, expires=${new Date(expiresAt).toISOString()})`);
  } else if (cmd === "list-keys") {
    const store = openPasskeyStore(DEFAULT_AUTH_DB, { rpId: RP_ID, rpName: RP_ID, expectedOrigin: ORIGIN });
    console.log(JSON.stringify(store.listCredentials(), null, 2));
    store.close();
  } else {
    const { port } = await startWebServer();
    console.log(`swarm-web listening on 127.0.0.1:${port} (rpId=${RP_ID})`);
  }
}
