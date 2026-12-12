"""Personal WhatsApp Agent Platform v1. Private owner chat and optional offline transcripts."""
import fcntl
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from .pay import Direct
from .runtime import command
from .upstream import following

API = "https://api.whatsapp.com/agent/v1"


def save_key(s, key):
    if not key or not key.isascii() or any(c.isspace() for c in key):
        raise ValueError("Invalid key")
    tmp = s.home / "whatsapp.key.new"
    with open(tmp, "x", opener=lambda p, f: os.open(p, f, 0o600)) as out:
        out.write(key)
    tmp.replace(s.home / "whatsapp.key")


def request(key, path, body=None):
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), Direct)
    req = urllib.request.Request(API + path, json.dumps(body).encode() if body else None,
                                 {"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    with client.open(req, timeout=60) as r:
        return None if r.status == 204 else json.load(r)


def init(s):
    with s.db(True) as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS wa(id INTEGER PRIMARY KEY, owner TEXT, cursor INTEGER);
        INSERT OR IGNORE INTO wa(id) VALUES(1);
        CREATE TABLE IF NOT EXISTS inbound(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS outgoing(id INTEGER PRIMARY KEY, event INTEGER UNIQUE, text TEXT, state TEXT);
        CREATE TABLE IF NOT EXISTS wa_voice(id TEXT PRIMARY KEY,owner TEXT,media TEXT);
        CREATE TABLE IF NOT EXISTS wa_reminders(
            id INTEGER PRIMARY KEY, owner TEXT, schedule TEXT, remaining INTEGER, text TEXT,
            due REAL, pending INTEGER UNIQUE);
        CREATE INDEX IF NOT EXISTS wa_due ON wa_reminders(due) WHERE remaining>0;
        """)


def next_due(schedule):
    return following(schedule, datetime.fromtimestamp(time.time(), timezone.utc)).timestamp()


def reminder(db, owner, body):
    cancel = re.fullmatch(r"/remind\s+cancel\s+([1-9][0-9]{0,17})", body)
    if cancel:
        args = (cancel[1], owner)
        if not db.execute("UPDATE wa_reminders SET due=NULL WHERE id=? AND owner=? AND due IS NOT NULL",
                          args).rowcount:
            return "No such reminder"
        db.execute("""UPDATE outgoing SET state='cancelled' WHERE state='queued' AND id IN
                      (SELECT pending FROM wa_reminders WHERE id=? AND owner=?)""", args)
        return "Cancelled. I won’t send that reminder again."

    match = re.fullmatch(r"/remind\s+([1-9][0-9]?[mhd])\s+([1-9][0-9]?)\s+(\S.{0,999})", body, re.S)
    if not match or int(match[2]) > 30:
        return "Usage: /remind 1h 3 Call Sam (1–99 m/h/d, 1–30 sends, 1–1000 characters) or /remind cancel ID"
    schedule = "every " + match[1]
    rid = db.execute("INSERT INTO wa_reminders(owner,schedule,remaining,text,due) VALUES(?,?,?,?,?)",
                     (owner, schedule, int(match[2]), match[3], next_due(schedule))).lastrowid
    return f"I’ll remind you {schedule}, {match[2]} times. To stop, send /remind cancel {rid}."


def ingest(s, page, voice=False):
    offset = page["next_offset"]
    if type(offset) is not int:
        raise ValueError("Invalid offset")
    for entry in page["entry"]:
        for change in entry["changes"]:
            if change["field"] != "messages":
                continue
            for m in change["value"].get("messages", []):
                if voice and isinstance(m,dict) and m.get("type")=="audio":
                    audio = m.get("audio")
                    if (isinstance(audio,dict) and audio.get("voice") is True
                            and isinstance(m.get("from"),str) and isinstance(m.get("id"),str) and m["id"]):
                        with s.db(True) as db:
                            if (m["from"] == db.execute("SELECT owner FROM wa").fetchone()[0]
                                    and db.execute("INSERT OR IGNORE INTO inbound VALUES(?)",(m["id"],)).rowcount):
                                db.execute("INSERT INTO wa_voice VALUES(?,?,?)",
                                           (m["id"],m["from"],json.dumps(audio)))
                    continue
                if not isinstance(m, dict) or m.get("type") != "text" or not isinstance(m.get("text"), dict):
                    continue
                body = m["text"].get("body")
                if (not isinstance(m.get("from"), str) or not re.fullmatch(r"user:[^\s]+", m["from"])
                        or not isinstance(m.get("id"), str) or not m["id"].strip()
                        or not isinstance(body, str) or not body.strip()):
                    continue
                with s.db(True) as db:
                    db.execute("UPDATE wa SET owner=? WHERE owner IS NULL", (m["from"],))
                    if db.execute("SELECT owner FROM wa").fetchone()[0] != m["from"]:
                        continue
                    if not db.execute("INSERT OR IGNORE INTO inbound VALUES(?)", (m["id"],)).rowcount:
                        continue
                    # Only accept text and the explicit control commands. Never run a shell.
                    try:
                        if body.split(maxsplit=1)[0] == "/remind":
                            reply = reminder(db, m["from"], body.strip())
                        else:
                            result = command(s, body, "wa:" + m["id"], tx=db)
                            reply = command_reply(body.strip(), result)
                            if not reply:
                                continue
                    except (OverflowError, KeyError, ValueError) as exc:
                        if str(exc).startswith("Deadline expired"):
                            reply = "That task timed out. Check what finished before starting it again."
                        elif body.strip().startswith("/wallet"):
                            reply = "Try a short wallet name starting with a letter, like /wallet atlas."
                        else:
                            reply = "I couldn’t do that. Send /status to see what’s active."
                    db.execute("INSERT INTO outgoing(text,state) VALUES(?,'queued')", (reply[:4096],))
    with s.db(True) as db:
        db.execute("UPDATE wa SET cursor=?", (offset,))


def command_reply(body, result):
    cmd = body.partition(" ")[0]
    if cmd == "/status":
        if not result:
            return "I couldn’t find that task." if " " in body else "Nothing is waiting on me right now."
        if " " in body and result[0]["state"] == "done" and result[0].get("latest"):
            row = result[0]
            answer = report("done", row["latest"], row["kind"])
            if answer:
                return "\n".join(bubbles(answer))
        states = {"running":"in progress", "queued":"up next", "paused":"on hold",
                  "stopped":"stopped", "done":"finished"}
        return "\n".join(f"{r['id']}. {r['goal'][:96]} — {states[r['state']]}" for r in result)
    if cmd == "/wallet":
        if "register" in result:
            return "Set up your wallet here — " + result["register"] + "\n" + result["next"]
        return "Your wallet is already connected."
    if cmd == "/work":
        return "I’ll get started and keep you posted."
    if cmd in ("/pause", "/stop", "/resume", "/steer"):
        if result["state"] == "paused" and cmd != "/pause":
            return "That’s still on hold."
        return {"/pause":"I’ve put that on hold.", "/stop":"I’ve stopped that.",
                "/resume":"I’ll pick that back up.", "/steer":"I’ll adjust the plan."}[cmd]
    # Ordinary chat and local questions get one answer when it is ready.


def report(kind, text, role):
    if kind == "waiting":
        return "I’m still waiting for an answer. I’ll keep you posted."
    if kind == "attention":
        if text.startswith("Owner action required · https://"):
            return "I need your help to continue. " + text.split(" · ", 1)[1]
        return "I can’t confirm the payment. Please check it before trying again."
    if kind == "paused":
        if role == "work":
            return "I’ve put this task on hold. Please check what finished before continuing."
        if "Incomplete model response" in text or "Empty model response" in text:
            return "My answer got cut off. Could you ask me again?"
        if text.startswith("StarterOffline"):
            return "I can’t reach the online service right now. Please try again in a moment."
        return "I couldn’t finish that. Could you try again?"
    if role == "local":
        if text.startswith("Local draft · no actions taken · "):
            text = "I’m offline, so I can only chat.\n" + text.split(" · ", 2)[2]
        return text.removesuffix(" [truncated]") + ("…" if text.endswith(" [truncated]") else "")
    if role == "chat":
        if text.startswith("Auto offline. Local text only #"):
            return None  # The local child sends the actual answer.
        if re.match(r"Queued #\d+ · ", text):
            return "I’ll get started and keep you posted."
        control = re.fullmatch(r"#\d+ · (paused|queued|stopped)", text)
        if control:
            return {"paused":"That’s on hold.", "queued":"I’ll pick that up.",
                    "stopped":"I’ve stopped that."}[control[1]]
    return text


def bubbles(text):
    """Keep each link with its introduction. Preserve overflow in the last bubble."""
    if "<tool_call" in text or "<function=" in text:
        return ["I couldn’t finish that answer. Could you try again?"]
    parts = []
    for line in text.rsplit("</think>", 1)[-1].split("<think>", 1)[0].splitlines():
        line = re.sub(r"^(?:[-*•] |#{1,6} )", "", line.strip())
        if "://" not in line:
            line = line.replace("**", "").strip("`")
        if not line:
            continue
        if parts and (len(parts) == 4 or line.startswith("https://")):
            parts[-1] += "\n" + line
        else:
            parts.append(line)
    return parts or ["I couldn’t finish that answer. Could you try again?"]


def queue_reports(s):
    with s.db(True) as db:
        rows = db.execute("""SELECT e.id,e.kind,e.text,j.kind AS role
            FROM events e JOIN jobs j ON j.id=e.job
            WHERE e.kind IN ('done','paused','waiting','attention')
            AND NOT EXISTS (SELECT 1 FROM outgoing o WHERE o.event=e.id)
            AND (j.origin LIKE 'wa:%' OR EXISTS (SELECT 1 FROM jobs p
                WHERE p.origin LIKE 'wa:%' AND j.origin LIKE 'child:'||p.id||':%'))
            ORDER BY e.id""").fetchall()
        for row in rows:
            text = report(row["kind"], row["text"], row["role"])
            # Insert the entire group atomically. The first row deduplicates the event.
            parts = bubbles(text) if text and row["kind"] == "done" else [text or ""]
            for i, part in enumerate(parts):
                db.execute("INSERT INTO outgoing(event,text,state) VALUES(?,?,?)",
                           (None if i else row["id"], part[:4096], "queued" if part else "silent"))
        # Consume one repeat per outbox row, never per send attempt.
        for r in db.execute("""SELECT r.* FROM wa_reminders r JOIN wa ON wa.owner=r.owner
                WHERE r.remaining>0 AND r.due<=? AND NOT EXISTS
                (SELECT 1 FROM outgoing WHERE id=r.pending AND state='queued')""", (time.time(),)).fetchall():
            text = "Reminder — " + r["text"]
            pending = db.execute("INSERT INTO outgoing(text,state) VALUES(?,'queued')", (text,)).lastrowid
            db.execute("UPDATE wa_reminders SET pending=?, remaining=remaining-1 WHERE id=?", (pending, r["id"]))


def deliver(s, send):
    queue_reports(s)
    with s.db(True) as db:
        owner = db.execute("SELECT owner FROM wa").fetchone()[0]
        row = db.execute("""SELECT o.*, r.schedule FROM outgoing o LEFT JOIN wa_reminders r ON r.pending=o.id
            WHERE o.state='queued' AND (r.id IS NULL OR (r.owner=? AND r.due IS NOT NULL))
            ORDER BY o.id LIMIT 1""", (owner,)).fetchone()
        if not row:
            return
        db.execute("UPDATE outgoing SET state='unknown' WHERE id=?", (row["id"],))
        if row["schedule"]:
            # Start the next interval here, even if this row waited through a long outage.
            db.execute("UPDATE wa_reminders SET due=? WHERE pending=?", (next_due(row["schedule"]), row["id"]))
    state = "sent"
    try:
        send({"messaging_product": "whatsapp", "to": owner, "type": "text", "text": {"body": row["text"]}})
    except urllib.error.HTTPError as exc:
        if exc.code not in (429, 503):
            raise
        state = "queued"
    with s.db(True) as db:
        db.execute("UPDATE outgoing SET state=? WHERE id=?", (state, row["id"]))
    return state


def bridge(s):
    key = (s.home / "whatsapp.key").read_text().strip()
    lock = (s.home / "whatsapp.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    init(s)
    voice = json.loads((s.home/"config.json").read_text()).get("voice") is True
    if voice:
        from .voice import worker
        threading.Thread(target=worker,args=(s,key,request),daemon=True).start()

    def sender():
        while True:
            try:
                sent = deliver(s, lambda msg: request(key, "/messages", msg))
                time.sleep(12 if sent == "queued" else 5.1 if sent else .5)
            except Exception as exc:
                print("WhatsApp send unresolved. Inspect outgoing.", type(exc).__name__, flush=True)
                time.sleep(10)

    threading.Thread(target=sender, daemon=True).start()
    while True:
        start = time.monotonic()
        params = {"timeout": 15, "limit": 50}
        offset = s.rows("SELECT cursor FROM wa")[0]["cursor"]
        if offset is not None:
            params["offset"] = offset
        try:
            page = request(key, "/updates?" + urllib.parse.urlencode(params))
            if page:
                ingest(s, page, voice)
        except (OSError, ValueError, KeyError) as exc:
            print("WhatsApp polling failed", type(exc).__name__, getattr(exc, "code", ""), flush=True)
            time.sleep(15)
        time.sleep(max(0, 4.1 - (time.monotonic() - start)))
