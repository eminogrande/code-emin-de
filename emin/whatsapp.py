"""Personal WhatsApp Agent Platform v1. Text only, single private owner chat."""
import fcntl
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from .pay import Direct
from .runtime import command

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
        """)


def ingest(s, page):
    offset = page["next_offset"]
    if type(offset) is not int:
        raise ValueError("Invalid offset")
    for entry in page["entry"]:
        for change in entry["changes"]:
            if change["field"] != "messages":
                continue
            for m in change["value"].get("messages", []):
                if m.get("type") != "text" or not re.fullmatch(r"user:[^\s]+", m["from"]):
                    continue
                with s.db(True) as db:
                    db.execute("UPDATE wa SET owner=? WHERE owner IS NULL", (m["from"],))
                    if db.execute("SELECT owner FROM wa").fetchone()[0] != m["from"]:
                        continue
                    if not db.execute("INSERT OR IGNORE INTO inbound VALUES(?)", (m["id"],)).rowcount:
                        continue
                    # Only accept text and the explicit control commands. Never run a shell.
                    try:
                        result = command(s, m["text"]["body"], "wa:" + m["id"], tx=db)
                        if isinstance(result, dict) and result.get("job"):
                            reply = f"#{result['job']} · {result['state']}"
                        else:
                            reply = json.dumps(result, ensure_ascii=False)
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


def deliver(s, send):
    queue_reports(s)
    with s.db(True) as db:
        row = db.execute("SELECT * FROM outgoing WHERE state='queued' ORDER BY id LIMIT 1").fetchone()
        if not row:
            return
        owner = db.execute("SELECT owner FROM wa").fetchone()[0]
        db.execute("UPDATE outgoing SET state='unknown' WHERE id=?", (row["id"],))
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
                ingest(s, page)
        except (OSError, ValueError, KeyError) as exc:
            print("WhatsApp polling failed", type(exc).__name__, getattr(exc, "code", ""), flush=True)
            time.sleep(15)
        time.sleep(max(0, 4.1 - (time.monotonic() - start)))
