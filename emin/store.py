"""A queue, progress log and spending journal in one local SQLite file."""
import re
import sqlite3
import time
from contextlib import closing, contextmanager, nullcontext
from datetime import datetime
from pathlib import Path

from .upstream import following, parse


class Stale(Exception):
    """The owner changed this assignment."""


def ident(s):
    if not isinstance(s, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}", s):
        raise ValueError("Use a short name with letters, numbers, dash or underscore")
    return s


def event(db, job, kind, text):
    db.execute("INSERT INTO events(job,at,kind,text) VALUES(?,?,?,?)",
               (job, int(time.time()), kind, str(text)[:8000]))


class Store:
    def __init__(self, path):
        self.home = Path(path)
        self.home.mkdir(parents=True, exist_ok=True, mode=0o700)
        (self.home / "calendar").mkdir(exist_ok=True)
        with self.db() as db:
            db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS jobs(
              id INTEGER PRIMARY KEY, project TEXT, kind TEXT, goal TEXT,
              revision INTEGER DEFAULT 1, state TEXT DEFAULT 'queued', calls INTEGER DEFAULT 0,
              created INTEGER, deadline INTEGER, origin TEXT UNIQUE);
            CREATE TABLE IF NOT EXISTS events(
              id INTEGER PRIMARY KEY, job INTEGER, at INTEGER, kind TEXT, text TEXT);
            CREATE INDEX IF NOT EXISTS by_job ON events(job,id);
            CREATE TABLE IF NOT EXISTS ticks(name TEXT PRIMARY KEY, last REAL);
            CREATE TABLE IF NOT EXISTS budgets(scope TEXT PRIMARY KEY, cap INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS charges(
              id TEXT PRIMARY KEY, job INTEGER, revision INTEGER, agent TEXT, scope TEXT,
              amount INTEGER NOT NULL, payee TEXT, state TEXT, receipt TEXT, at INTEGER);
            """)

    @contextmanager
    def db(self, write=False):
        with closing(sqlite3.connect(self.home / "state.db", timeout=4)) as db, db:
            db.row_factory = sqlite3.Row
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    def rows(self, sql, *args):
        with self.db() as db:
            return [dict(x) for x in db.execute(sql, args)]

    def submit(self, project, goal, kind="work", origin=None, parent=None, tx=None):
        with (nullcontext(tx) if tx else self.db(True)) as db:
            if parent:
                self.check(db, parent)
                origin = "child:" + str(parent["id"]) + ":" + str(parent["revision"])
            return self._new(db, project or "inbox", goal, kind, origin)

    def _new(self, db, project, goal, kind, origin):
        if not isinstance(goal, str) or not goal.strip() or len(goal) > 12000:
            raise ValueError("Need 1–12000 characters")
        now = int(time.time())
        cur = db.execute("INSERT OR IGNORE INTO jobs(project,goal,kind,origin,created) VALUES(?,?,?,?,?)",
                         (ident(project), goal, kind, origin, now))
        if cur.rowcount:
            event(db, cur.lastrowid, "received", goal)
            return cur.lastrowid

    def control(self, job, action, change="", parent=None, tx=None):
        with (nullcontext(tx) if tx else self.db(True)) as db:
            if parent:
                self.check(db, parent)
            r = db.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
            if not r or r["state"] in ("done", "stopped"):
                raise ValueError("Unknown or closed job")
            if parent and r["kind"] != "work":
                raise ValueError("Only a work item may be changed by the CEA")
            state = {"pause": "paused", "stop": "stopped", "resume": "queued", "steer": "queued"}[action]
            if action == "resume" and r["state"] != "paused":
                raise ValueError("Only a paused job can resume")
            goal = r["goal"]
            if action == "steer":
                if not change.strip() or len(goal) + len(change) > 11800:
                    raise ValueError("Give a short correction")
                goal += "\nNew direction (supersedes conflicts): " + change
                if r["state"] == "paused":
                    state = "paused"
            if state == "queued" and db.execute(
                    "SELECT 1 FROM charges WHERE job=? AND state='held'", (job,)).fetchone():
                state = "paused"
                event(db, job, "attention", "Payment unresolved. Check receipt before resuming.")
            if state == "queued" and r["deadline"] is not None and time.time() > r["deadline"]:
                raise ValueError("Deadline expired. Review previous effects before creating a fresh assignment.")
            db.execute("UPDATE jobs SET state=?, revision=revision+1,goal=? WHERE id=?", (state, goal, job))
            event(db, job, action, change or state)
            return state

    def claim(self, kind, seconds=600, busy=(), only=None):
        with self.db(True) as db:
            for r in db.execute("SELECT * FROM jobs WHERE kind=? AND state='queued' ORDER BY id", (kind,)):
                if r["project"] in busy or (only is not None and only != r["id"]):
                    continue
                db.execute("UPDATE jobs SET state='running',deadline=coalesce(deadline,?) WHERE id=?",
                           (int(time.time()) + seconds, r["id"]))
                event(db, r["id"], "started", f"{r['project']} revision {r['revision']}")
                return dict(db.execute("SELECT * FROM jobs WHERE id=?", (r["id"],)).fetchone())

    @staticmethod
    def check(db, job, count=False):
        r = db.execute("SELECT * FROM jobs WHERE id=?", (job["id"],)).fetchone()
        if not r or r["revision"] != job["revision"] or r["state"] != "running":
            raise Stale()
        if time.time() > r["deadline"] or (count and r["calls"] >= 36):
            raise TimeoutError("Time or call budget exhausted")
        if count:
            db.execute("UPDATE jobs SET calls=calls+1 WHERE id=?", (job["id"],))

    def log(self, job, kind, text):
        with self.db(True) as db:
            self.check(db, job)
            event(db, job["id"], kind, text)

    def finish(self, job, result, state="done"):
        with self.db(True) as db:
            if state == "done" and time.time() > job["deadline"]:
                state, result = "paused", "Deadline reached. Check evidence."
            ok = db.execute("UPDATE jobs SET state=? WHERE id=? AND revision=? AND state='running'",
                            (state, job["id"], job["revision"])).rowcount
            if ok:
                event(db, job["id"], state, result)

    def recover(self):
        with self.db(True) as db:
            for r in db.execute("SELECT id FROM jobs WHERE state='running'").fetchall():
                event(db, r["id"], "paused", "Interrupted. Check previous effects before resuming.")
            db.execute("UPDATE jobs SET state='paused',revision=revision+1 WHERE state='running'")

    def tick(self, now=None):
        now = now or datetime.now()
        for path in sorted((self.home / "calendar").glob("*.md")):
            try:
                cfg, goal = parse(path)
                with self.db(True) as db:
                    r = db.execute("SELECT last FROM ticks WHERE name=?", (path.name,)).fetchone()
                    after = datetime.fromtimestamp(max(path.stat().st_mtime, r[0] if r else 0))
                    due = following(cfg["when"], after)
                    if due and due <= now:
                        self._new(db, cfg.get("project", "inbox"), goal, "work", f"{path.name}/{due.isoformat()}")
                        db.execute("INSERT OR REPLACE INTO ticks VALUES(?,?)", (path.name, now.timestamp()))
            except (KeyError, ValueError, OSError, OverflowError) as exc:
                with self.db(True) as db:
                    error = f"{path.name}: {exc}"
                    if not db.execute("SELECT 1 FROM events WHERE kind='calendar-error' AND text=?", (error,)).fetchone():
                        event(db, None, "calendar-error", error)

    def heartbeat(self, now):
        with self.db(True) as db:
            for r in db.execute("""SELECT j.id, j.deadline, max(CASE WHEN e.kind IN ('started','worker','waiting','artifact') THEN e.at END) last FROM jobs j
                    JOIN events e ON e.job=j.id WHERE j.state='running'
                    GROUP BY j.id""").fetchall():
                if now > r["deadline"]:
                    db.execute("UPDATE jobs SET state='paused',revision=revision+1 WHERE id=?", (r["id"],))
                    event(db, r["id"], "paused", "Deadline reached. Inspect before restarting.")
                elif now - r["last"] >= 60:
                    event(db, r["id"], "waiting", "Still waiting for a result. No new evidence in 60s.")

    def set_cap(self, scope, cap):
        if type(cap) is not int or cap < 0:
            raise ValueError("Cap is a non-negative integer in micro-USDC")
        with self.db(True) as db:
            db.execute("INSERT OR REPLACE INTO budgets VALUES(?,?)", (ident(scope), cap))

    def reserve(self, job, agent, scope, key, amount, payee, *, require_clear=False):
        if type(amount) is not int or not 0 < amount < 2**63:
            raise ValueError("Invalid price")
        with self.db(True) as db:
            self.check(db, job)
            # Another worker may have reserved funds during Auto's quote or balance lookup.
            if require_clear and db.execute("SELECT 1 FROM charges WHERE scope=? AND state='held'", (scope,)).fetchone():
                raise ValueError("Payment unresolved. Check receipts before paying for Auto.")
            cap = db.execute("SELECT cap FROM budgets WHERE scope=?", (scope,)).fetchone()
            used = db.execute("SELECT coalesce(sum(amount),0) FROM charges WHERE scope=? AND state!='void'",
                              (scope,)).fetchone()[0]
            if cap and used + amount > cap[0]:
                raise ValueError("Insufficient remaining budget")
            db.execute("INSERT INTO charges VALUES(?,?,?,?,?,?,?,'held',NULL,?)",
                       (key, job["id"], job["revision"], agent, scope, amount, payee, int(time.time())))
            event(db, job["id"], "reserved", f"{agent} {amount} micro-USDC / {key}")

    def settle(self, key, receipt=None):
        with self.db(True) as db:
            changed = db.execute("UPDATE charges SET state=?,receipt=? WHERE id=? AND state='held'",
                                 ("paid" if receipt else "void", receipt, key)).rowcount
            if not changed:
                raise ValueError("No such pending reservation")
            job = db.execute("SELECT job FROM charges WHERE id=?", (key,)).fetchone()[0]
            event(db, job, "receipt" if receipt else "released", f"{key} {receipt or ''}")
