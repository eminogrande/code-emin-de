"""python3 -m emin --help"""
import argparse
import getpass
import json
import os
import signal
import sys
import threading
from pathlib import Path

from . import runtime
from .agents import memory, status
from .pay import wallet


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    p = argparse.ArgumentParser(description="Agent Emin · start serve once, use chat or send from any terminal.")
    p.add_argument("action", choices="init serve chat send status events note recall wallet charges settle whatsapp-key whatsapp".split())
    p.add_argument("args", nargs="*")
    opts = p.parse_args()
    args, cmd = opts.args, opts.action
    s = runtime.setup(Path(os.getenv("EMIN_HOME", "~/.emin")).expanduser())
    stop = threading.Event()
    if cmd == "init":
        print(s.home)
    elif cmd == "serve":
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        runtime.serve(s, stop)
    elif cmd == "status":
        emit(status(s, int(args[0]) if args else None))
    elif cmd == "events":
        emit(runtime.events(s, int(args[0]) if args else 0))
    elif cmd == "send":
        emit(runtime.command(s, " ".join(args)))
    elif cmd in ("note", "recall"):
        print(memory(s, args[0], cmd, " ".join(args[1:])))
    elif cmd == "charges":
        emit(s.rows("SELECT * FROM charges ORDER BY at DESC LIMIT 100"))
    elif cmd == "settle":
        if len(args) != 2 or not args[1]:
            p.error("settle <reservation> <verified-receipt-or-void>")
        s.settle(args[0], None if args[1] == "void" else args[1])
    elif cmd == "wallet":
        print("Shared CEA · Base USDC ·", wallet(s.home, "cea", True).address)
    elif cmd == "whatsapp-key":
        from .whatsapp import save_key
        save_key(s, getpass.getpass("New WhatsApp agent key (hidden): ").strip())
    elif cmd == "whatsapp":
        from .whatsapp import bridge
        bridge(s)
    elif cmd == "chat":
        def follow(after):
            while not stop.wait(.2):
                for row in runtime.events(s, after):
                    after = row["id"]
                    if row["kind"] not in {"received", "progress"}:
                        print(f"#{row['job']} {row['kind']} · {row['text']}", flush=True)
        tail = s.rows("SELECT coalesce(max(id),0) last FROM events")[0]["last"]
        threading.Thread(target=follow, args=(tail,), daemon=True).start()
        print("Connected to local queue · /status · /steer ID change · /pause ID · /resume ID · /stop ID")
        for line in sys.stdin:
            if line.strip():
                try:
                    emit(runtime.command(s, line))
                except ValueError as exc:
                    print(str(exc))
        stop.set()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (ValueError, OSError, IndexError, ImportError) as exc:
        sys.exit(str(exc))
