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
        return f"Cancelled reminder #{cancel[1]}"

    match = re.fullmatch(r"/remind\s+([1-9][0-9]?[mhd])\s+([1-9][0-9]?)\s+(\S.{0,999})", body, re.S)
    if not match or int(match[2]) > 30:
        return "Usage: /remind 1h 3 Call Sam (1–99 m/h/d, 1–30 sends, 1–1000 characters) or /remind cancel ID"
    schedule = "every " + match[1]
    rid = db.execute("INSERT INTO wa_reminders(owner,schedule,remaining,text,due) VALUES(?,?,?,?,?)",
                     (owner, schedule, int(match[2]), match[3], next_due(schedule))).lastrowid
    return f"Reminder #{rid}: {match[2]} sends {schedule}. Stop: /remind cancel {rid}"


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
                            if isinstance(result, dict) and result.get("job"):
                                reply = f"#{result['job']} · {result['state']}"
                            else:
                                reply = json.dumps(result, ensure_ascii=False)
                    except OverflowError:
                        reply = "Invalid job number"
                    except (KeyError, ValueError) as exc:
                        reply = str(exc)[:200]
                    db.execute("INSERT INTO outgoing(text,state) VALUES(?,'queued')", (reply[:4096],))
    with s.db(True) as db:
        db.execute("UPDATE wa SET cursor=?", (offset,))


def queue_reports(s):
    # Only return work originating from this channel, including CEA child jobs.
    with s.db(True) as db:
        db.execute("""INSERT OR IGNORE INTO outgoing(event,text,state)
            SELECT e.id, substr('#'||e.job||' '||e.kind||' · '||e.text,1,4096),'queued'
            FROM events e JOIN jobs j ON j.id=e.job
            WHERE e.kind IN ('done','paused','waiting','attention')
            AND (j.origin LIKE 'wa:%' OR EXISTS (SELECT 1 FROM jobs p
                WHERE p.origin LIKE 'wa:%' AND j.origin LIKE 'child:'||p.id||':%'))
            ORDER BY e.id""")
        # Consume one repeat per outbox row, never per send attempt.
        for r in db.execute("""SELECT r.* FROM wa_reminders r JOIN wa ON wa.owner=r.owner
                WHERE r.remaining>0 AND r.due<=? AND NOT EXISTS
                (SELECT 1 FROM outgoing WHERE id=r.pending AND state='queued')""", (time.time(),)).fetchall():
            text = f"Reminder #{r['id']}: {r['text']}"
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
