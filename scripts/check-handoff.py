"""Run one synthetic WhatsApp conversation against sponsored Auto. No messages or payments."""
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from emin import runtime, whatsapp


def check(s):
    a = runtime.Agents(s)
    a.cfg.update(cea_model="free", work_model="free", local_fallback=False,
                 paymentrequired=False, circle=False, hub="", tools={}, workers=["builder"])
    a.mem = "off"
    whatsapp.init(s)
    goal = ("Delegate to project garden. Ask builder to use write to create proof.txt "
            "containing exactly MINT84. Report the filename and content.")
    msg = {"from":"user:test", "id":"one", "type":"text", "text":{"body":goal}}
    page = {"next_offset":1, "entry":[{"changes":[{"field":"messages","value":{"messages":[msg]}}]}]}
    whatsapp.ingest(s, page)
    whatsapp.ingest(s, page)
    with a.pool:
        for role in ("chat", "work"):
            job = s.claim(role, 75 if role == "chat" else 600)
            if not job:
                print("Missing", role)
                return False
            start = time.monotonic()
            a.run(job)
            row = runtime.status(s, job["id"])[0]
            print(role, row["state"], row["calls"], "requests", round(time.monotonic()-start, 1), "s", flush=True)
            if row["state"] != "done":
                print(row["latest"][:160])
                return False
    sent = []
    while whatsapp.deliver(s, sent.append):
        if len(sent) > 10:
            return False
    proof = s.home / "work" / "garden" / str(job["id"]) / "proof.txt"
    reports = [m["text"]["body"] for m in sent]
    return (len(s.rows("SELECT id FROM jobs")) == 2 and not s.rows("SELECT id FROM charges")
            and proof.is_file() and proof.read_bytes() == b"MINT84"
            and "proof.txt" in row["latest"] and "MINT84" in row["latest"]
            and any("MINT84" in text for text in reports)
            and all(m["to"] == "user:test" for m in sent))


if __name__ == "__main__":
    if sys.argv[1:] != ["--live"]:
        sys.exit("Use --live for one sponsored run in a temporary home.")
    with tempfile.TemporaryDirectory() as folder:
        ok = check(runtime.setup(folder))
    print("PASS" if ok else "CHECK", "sponsored handoff")
    sys.exit(int(not ok))
