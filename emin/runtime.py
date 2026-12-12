"""Single owner process. Independent queues for conversation and work."""
import fcntl
import json
import os
import shutil
import time
from concurrent.futures import ThreadPoolExecutor

from .agents import Agents, ROOT, status
from .store import Store


def setup(path):
    os.umask(0o077)
    s = Store(path)
    for name in ("config.json", "SOUL.md"):
        if not (s.home / name).exists():
            shutil.copyfile(ROOT / name, s.home / name)
    (s.home / "skills").mkdir(exist_ok=True)
    for item in (ROOT / "skills").glob("*/SKILL.md"):
        dest = s.home / "skills" / item.parent.name
        dest.mkdir(exist_ok=True)
        if not (dest / item.name).exists():
            shutil.copyfile(item, dest / item.name)
    return s


def command(s, text, origin=None, tx=None):
    """Commands bypass inference. Natural language always enters the CEA inbox."""
    name, _, rest = text.strip().partition(" ")
    if name == "/wallet":
        from .pair import registration
        if (s.home / "wallets" / "cea").exists():
            return {"wallet":"Already paired. Check the address with python3 -m emin wallet on your Pi."}
        return {"register":registration(rest), "next":"Run python3 -m emin pair on your Pi. Never share device codes in chat."}
    if name == "/status":
        if rest:
            return status(s, int(rest))
        # Show current work without replaying old chat completions or upstream branding.
        return s.rows("""SELECT id,project,kind,state,revision,substr(goal,1,96) goal
                        FROM jobs WHERE state IN ('queued','running','paused')
                        ORDER BY state='paused',id DESC LIMIT 12""")
    if name in ("/steer", "/pause", "/stop", "/resume"):
        num, _, change = rest.partition(" ")
        return {"job": int(num), "state": s.control(int(num), name[1:], change, tx=tx)}
    if name == "/local":
        job = s.submit("local", rest, "local", origin, tx=tx)
    elif name == "/work":
        project, _, goal = rest.partition(" ")
        job = s.submit(project, goal, origin=origin, tx=tx)
    elif name.startswith("/"):
        raise ValueError("Commands: /local question, /wallet [name], /status [id], /work project goal, /steer id change, /pause id, /resume id, /stop id")
    else:
        job = s.submit("inbox", text, "chat", origin, tx=tx)
    return {"job": job, "state": "received"}


def events(s, after):
    return s.rows("SELECT * FROM events WHERE id>? ORDER BY id LIMIT 100", after)


def serve(s, stop):
    with (s.home / "runner.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        a = Agents(s)
        s.recover()
        last = 0
        with a.pool, ThreadPoolExecutor(max_workers=4) as runner:
            active = {}
            while not stop.is_set():
                now = time.monotonic()
                if not last or now - last > 5:
                    s.tick()
                    s.heartbeat(time.time())
                    last = now
                for key, fut in list(active.items()):
                    if fut.done():
                        fut.result()
                        del active[key]
                if "@" not in active:
                    chat = s.claim("chat", 75)
                    if chat:
                        active["@"] = runner.submit(a.run, chat)
                if "@local" not in active:
                    local = s.claim("local", 135)
                    if local:
                        active["@local"] = runner.submit(a.run, local)
                busy = [x for x in active if not x.startswith("@")]
                if len(busy) < 2:
                    job = s.claim("work", busy=busy)
                    if job:
                        active[job["project"]] = runner.submit(a.run, job)
                stop.wait(.2)
