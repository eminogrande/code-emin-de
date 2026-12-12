import base64
import importlib.util
import json
import os
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from emin import pay, runtime, whatsapp
from emin.agents import Agents, memory
from emin.mote import skills
from emin.store import Stale


def call(name, /, **args):
    return {"tool_calls": [{"id": "c1", "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)}}]}


def eventually(check):
    for _ in range(150):
        if check():
            return
        time.sleep(.03)
    raise AssertionError("No expected event")


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.s = runtime.setup(tmp.name)
        self.a = Agents(self.s)
        self.addCleanup(self.a.pool.shutdown)

    def job(self):
        self.s.submit("demo", "task")
        return self.s.claim("work")


class Jobs(Base):
    def test_steering(self):
        j = self.job()
        self.s.control(j["id"], "steer", "Saturday only")
        self.s.finish(j, "stale report")
        with self.assertRaises(Stale):
            self.s.log(j, "worker", "late")
        new = self.s.claim("work")
        self.assertIn("Saturday", new["goal"])
        self.assertEqual(j["deadline"], new["deadline"])
        self.assertFalse(self.s.rows("select * from events where kind='done'"))

    def test_expired_resume_never_requeues(self):
        j = self.job()
        self.s.control(j["id"], "pause")
        with patch("emin.store.time.time", return_value=j["deadline"] + 1):
            with self.assertRaisesRegex(ValueError, "fresh assignment"):
                runtime.command(self.s, f"/resume {j['id']}")
            self.assertIsNone(self.s.claim("work"))
        self.assertEqual(runtime.status(self.s, j["id"])[0]["state"], "paused")

    def test_slow_balance_check(self):
        with patch("urllib.request.build_opener") as opener:
            def rpc(request, timeout):
                if timeout < 7:
                    raise TimeoutError("slow RPC")
                response = opener.return_value.open.return_value
                response.__enter__.return_value.read.return_value = json.dumps({"result": "0x" + "0"*63+"1"}).encode()
                return response
            opener.return_value.open.side_effect = rpc
            self.assertEqual(pay.balance("0x" + "ab"*20), 1)
            self.assertEqual(opener.return_value.open.call_count, 1)

    def test_paid_cea_allows_slow_completion(self):
        def post(store, job, role, spec, data, timeout):
            if timeout < 15:
                raise TimeoutError("slow completion")
            return {"choices":[{"message":{"content":"42"}, "finish_reason":"stop"}]}, {}
        with patch.object(pay,"post", side_effect=post) as send:
            self.assertEqual(self.a.infer(self.job(),"cea",[],[],"auto")["content"],"42")
            self.assertEqual(send.call_count, 1)

    def test_manual_pause(self):
        j = self.job()
        for op in ("pause", "steer"):
            self.s.control(j["id"], op, "new constraints")
        self.assertIsNone(self.s.claim("work"))
        self.s.control(j["id"], "resume")
        self.assertEqual(self.s.claim("work")["revision"], 4)

    def test_crash(self):
        j = self.job()
        other = runtime.setup(self.s.home)
        other.recover()
        self.assertIsNone(other.claim("work"))
        self.assertEqual(runtime.status(other, j["id"])[0]["state"], "paused")

    def test_schedule_coalesces_after_restart(self):
        path = self.s.home / "calendar/watch.md"
        path.write_text("---\nwhen: every 5m\nproject: trips\n---\ncollect fares")
        when = datetime.now() + timedelta(hours=5)
        self.s.tick(when)
        runtime.setup(self.s.home).tick(when)
        self.assertEqual(len(runtime.status(self.s)), 1)
        self.s.tick(when + timedelta(minutes=5))
        self.assertEqual(len(runtime.status(self.s)), 2)

    def test_deadline(self):
        j = self.job()
        self.s.heartbeat(j["deadline"] + 1)
        self.assertRaises(Stale, self.s.log, j, "late", "no")

    def test_mote_and_optmem(self):
        memory(self.s, "personal", "note", "Use Berlin time.")
        self.assertIn("Berlin", memory(self.s, "personal", "recall", "Berlin"))
        self.assertNotIn("Berlin", memory(self.s, "ewa-builder", "wake"))
        self.assertIn("primary sources", skills(self.s.home / "skills", "research"))
        self.assertRaises(ValueError, memory, self.s, "../other", "wake")

    def test_repeated_actions_pause(self):
        with patch.object(self.a, "model", return_value=call("skill", query="research")):
            with self.assertRaisesRegex(ValueError, "Repeated"):
                self.a.worker(self.job(), "builder", "draft")

    def test_no_path_traversal(self):
        with patch.object(self.a, "model", return_value=call("write", name="../whatsapp.key", content="no")):
            with self.assertRaisesRegex(ValueError, "filename"):
                self.a.worker(self.job(), "builder", "draft")

    def test_budget_race(self):
        j = self.job()
        self.s.set_cap("cea", 10)
        def reserve(worker):
            try:
                self.s.reserve(j, worker, "cea", worker, 6, "test")
                return True
            except ValueError:
                return False
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sum(pool.map(reserve, ["A", "B"])), 1)
        self.s.control(j["id"], "steer", "change")
        self.assertIsNone(self.s.claim("work"))

    def test_interrupt_during_worker(self):
        gate, started, done = threading.Event(), threading.Event(), threading.Event()
        def model(self, job, agent, msgs, tools):
            if agent == "cea":
                return {"content": "Still here"}
            if agent.startswith("pma"):
                return call("assign", worker="builder", task="build")
            started.set()
            gate.wait(6)
            return {"content": "old"}
        j = self.s.submit("repo", "build")
        with patch.object(Agents, "model", model):
            daemon = threading.Thread(target=runtime.serve, args=(self.s, done))
            daemon.start()
            try:
                self.assertTrue(started.wait(4))
                chat = runtime.command(self.s, "Are you there?")["job"]
                eventually(lambda: runtime.status(self.s, chat)[0]["latest"] == "Still here")
                self.assertEqual(runtime.command(self.s, f"/stop {j}")["state"], "stopped")
            finally:
                gate.set()
                done.set()
                daemon.join(5)
        self.assertEqual(runtime.status(self.s, j)[0]["state"], "stopped")


class LocalServer(Base):
    def setUp(self):
        super().setUp()
        self.requests = []
        parent = self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                parent.requests.append((body, self.headers))
                status, result, headers = parent.respond(body, self.headers)
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, args=(.02,), daemon=True).start()
        self.url = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        self.a.cfg["free"]["url"] = self.url


class HTTP(LocalServer):
    def test_local_slow_does_not_block_or_send_context(self):
        ready, release, stop = threading.Event(), threading.Event(), threading.Event()
        cfg = self.a.cfg
        cfg["local"].update(url=self.url, model="small", x402=True, key_env="UNSET")
        (self.s.home/"config.json").write_text(json.dumps(cfg))
        def respond(body, headers):
            if body["model"]=="small":
                ready.set()
                release.wait(6)
            return 200,{"choices":[{"message":{"content":body["model"]},"finish_reason":"stop"}]},{}
        self.respond = respond
        runner = threading.Thread(target=runtime.serve,args=(self.s,stop))
        runner.start()
        try:
            job = runtime.command(self.s,"/local short prompt")["job"]
            self.assertTrue(ready.wait(3))
            chat = runtime.command(self.s,"are you available?")["job"]
            eventually(lambda:runtime.status(self.s,chat)[0]["state"]=="done")
            self.assertEqual(runtime.status(self.s,job)[0]["state"],"running")
            self.assertNotIn("short prompt",json.dumps(self.requests[1][0]))
            body,headers = self.requests[0]
            self.assertEqual(body["messages"],[{"role":"user","content":"short prompt"}])
            self.assertNotIn("tools",body)
            self.assertNotIn("Payment-Signature",headers)
            self.assertNotIn("Authorization",headers)
            runtime.command(self.s,f"/stop {job}")
        finally:
            release.set()
            stop.set()
            runner.join(5)
        self.assertEqual(runtime.status(self.s,job)[0]["state"],"stopped")

    def test_local_refuses_remote_and_never_pays(self):
        runtime.command(self.s,"/local hello")
        job = self.s.claim("local")
        self.a.cfg["local"]["url"]="https://example.com/v1/chat/completions"
        with self.assertRaisesRegex(ValueError,"loopback"):
            self.a.local(job)
        self.a.cfg["local"].update(url=self.url,x402=True)
        self.respond=lambda body,headers:(402,{},{"Payment-Required":"invalid"})
        self.assertRaises(RuntimeError,self.a.local,job)
        self.assertEqual(len(self.requests),1)
        self.assertFalse(self.s.rows("SELECT * FROM charges"))


    @patch.object(pay, "sign", return_value="test-signature")
    @patch.object(pay, "wallet")
    def test_free_then_funded_then_uncertain(self, wallet, sign):
        self.a.cfg["auto"]["url"] = self.url
        job = self.job()
        def ask():
            return self.a.model(job,"cea",[{"role":"user","content":"hi"}],[])["content"]
        def enc(value):
            return base64.b64encode(json.dumps(value).encode()).decode()
        q = dict(scheme="exact", network=pay.NETWORK, asset=pay.USDC, amount="123",
                 payTo="0x"+"ab"*20, maxTimeoutSeconds=60)
        challenge = dict(x402Version=2, accepts=[q], resource={"url": self.url})
        def respond(body,h):
            headers = {}
            if body["model"]=="auto":
                if not h.get("Payment-Signature"):
                    return 402, {}, {"Payment-Required":enc(challenge)}
                if fail == "lost":
                    return 502, {}, {}
                headers["Payment-Response"] = enc(dict(success=True,network=pay.NETWORK,
                    transaction=None if fail else "0x"+"ab"*32,payer=account.address))
            else:
                self.assertNotIn("Payment-Signature",h)
            return 200, {"choices":[{"message":{"content":body["model"]},"finish_reason":"stop"}]}, headers
        self.respond = respond
        fail = False
        self.assertEqual(ask(),"free")
        (self.s.home / "wallets").mkdir()
        (self.s.home / "wallets/cea").touch()
        account = wallet.return_value
        account.address = "0x" + "cd"*20
        with patch.object(pay,"balance",side_effect=[0,122,123,1000,1000]) as balance:
            self.assertEqual(ask(),"free")
            self.assertEqual(ask(),"free")
            self.assertFalse(self.s.rows("select id from charges"))
            self.assertEqual(ask(),"auto")
            for fail in ("lost", "malformed"):
                self.assertEqual(ask(),"free")
                self.assertEqual(ask(),"free")
                held, = self.s.rows("SELECT id FROM charges WHERE state='held'")
                self.assertIn(held["id"], self.s.rows("SELECT text FROM events WHERE kind='attention' ORDER BY id DESC")[0]["text"])
                if fail == "lost":
                    self.s.settle(held["id"])
            self.assertEqual(balance.call_count,5)
        self.assertEqual(sign.call_count,3)
        self.assertEqual(sum("Payment-Signature" in h for _,h in self.requests),3)
        self.assertEqual(self.s.rows("select state from charges order by rowid"),[{"state":"paid"},{"state":"void"},{"state":"held"}])

    def test_unusable_auto_responses_fall_back_unsigned(self):
        (self.s.home / "wallets").mkdir()
        (self.s.home / "wallets/cea").touch()
        self.a.cfg["auto"]["url"] = self.url
        job = self.job()
        for broken in ((402, {}, {}), (402, {}, {"Payment-Required":"e30="}),
                       (200, {"choices":[]}, {}), (200, {"choices":[{"finish_reason":"stop", "message":None}]}, {})):
            with self.subTest(response=broken):
                self.respond = lambda b, h: broken if b["model"] == "auto" else (
                    200, {"choices":[{"message":{"content":"free"},"finish_reason":"stop"}]}, {})
                self.assertEqual(self.a.model(job, "ewa-builder", [], [])["content"], "free")
        self.assertFalse(self.s.rows("SELECT id FROM charges"))

    def test_auto_rechecks_holds_after_balance_lookup(self):
        (self.s.home / "wallets").mkdir()
        (self.s.home / "wallets/cea").touch()
        self.a.cfg["auto"]["url"] = self.url
        job, other = self.job(), self.job()
        def balance(_):
            self.s.reserve(other, "ewa-builder", "cea", "pending", 1, "test")
            return 10
        self.respond = lambda b, h: ((402, {}, {"Payment-Required":"e30="}) if b["model"] == "auto" else
            (200, {"choices":[{"message":{"content":"free"},"finish_reason":"stop"}]}, {}))
        with patch.object(pay, "wallet"), patch.object(pay, "balance", side_effect=balance), \
                patch.object(pay, "quote", return_value={"amount":"1", "payTo":"test"}), \
                patch.object(pay, "sign", return_value="test-signature") as sign:
            self.assertEqual(self.a.model(job,"cea",[],[])["content"], "free")
            sign.assert_not_called()
        self.assertEqual(self.s.rows("SELECT id FROM charges"), [{"id":"pending"}])

    def test_end_to_end(self):
        replies = iter([call("dispatch", project="docs", brief="build"),
                        call("assign", worker="builder", task="write a summary"),
                        call("write", name="summary.md", content="complete"),
                        {"content": "saved summary.md"}, {"content": "verified summary"}])
        def respond(body, h):
            reply = next(replies)
            why = "tool_calls" if "tool_calls" in reply else "stop"
            return 200, {"choices": [{"message": reply, "finish_reason": why}]}, {}
        self.respond = respond
        self.s.submit("inbox", "build", "chat")
        self.a.run(self.s.claim("chat"))
        self.a.run(self.s.claim("work"))
        self.assertEqual(runtime.status(self.s, 2)[0]["latest"], "verified summary")
        self.assertEqual((self.s.home / "work/docs/2/summary.md").read_text(), "complete")
        self.assertEqual(self.requests[-1][0]["messages"][-1]["tool_call_id"], "c1")
        self.assertNotIn("write", [x["function"]["name"] for x in self.requests[0][0]["tools"]])

    def test_mcp(self):
        def respond(b, h):
            r = {"initialize": {"protocolVersion": "2025-06-18"}, "tools/list": {"tools": [{"name": "hello"}]},
                 "tools/call": {"content": [{"type": "text", "text": "hi"}]}}.get(b["method"], {})
            return 200, {"id": b.get("id"), "result": r}, {"Mcp-Session-Id": "S"}
        self.respond = respond
        self.a.cfg["tools"] = {"demo": {"url": self.url}}
        self.assertEqual(self.a.external(self.job(), "ewa-demo", "demo", "hello", {}), "hi")
        self.assertEqual(self.requests[-1][1]["Mcp-Session-Id"], "S")
        self.assertEqual(self.a.tools("cea"), {})

    def test_bad_quotes(self):
        for url in ("https://different.example", self.url):
            self.assertRaises(ValueError, pay.quote,
                              {"x402Version": 2, "resource": {"url": url}, "accepts": []}, self.url)

    @unittest.skipUnless(importlib.util.find_spec("eth_account"), "optional signer")
    def test_signed_payment_and_ambiguous_response(self):
        from eth_account import Account
        from eth_account.messages import encode_typed_data
        account = pay.wallet(self.s.home, "cea", True)
        def enc(data):
            return base64.b64encode(json.dumps(data).encode()).decode()
        quote = dict(scheme="exact", network=pay.NETWORK, asset=pay.USDC, amount="123",
                     payTo="0x"+"ab"*20, maxTimeoutSeconds=60, extra={"name": "USD Coin", "version": "2"})
        challenge = dict(x402Version=2, accepts=[quote], resource={"url": self.url})
        receipt = dict(success=True, transaction="0x"+"aa"*32, network=pay.NETWORK, payer=account.address)
        def respond(body, h):
            if not h.get("Payment-Signature"):
                return 402, {}, {"Payment-Required": enc(challenge)}
            return (200, {"ok": True}, {"Payment-Response": enc(receipt)}) if body["ok"] else (500, {}, {})
        self.respond = respond
        spec = {"url": self.url, "x402": True}
        j = self.job()
        self.assertTrue(pay.post(self.s, j, "ewa-a", spec, {"ok": True})[0]["ok"])
        with self.assertRaisesRegex(RuntimeError, "Check payment"):
            pay.post(self.s, j, "pma-b", spec, {"ok": False})
        self.assertEqual(len(self.requests), 4)
        for _, h in self.requests[1::2]:
            p = pay.decode(h["Payment-Signature"])["payload"]
            msg = encode_typed_data(**pay.typed(p["authorization"]))
            self.assertEqual(Account.recover_message(msg, signature=p["signature"]), account.address)
        self.assertEqual(self.s.rows("select state from charges order by rowid"), [{"state":"paid"}, {"state":"held"}])


class Channel(Base):
    def test_ingest_duplicate_and_wrong_owner(self):
        whatsapp.init(self.s)
        msgs = [{"type": "text", "from": "user:one", "id": "1", "text": {"body": "hello"}},
                {"type": "text", "from": "user:two", "id": "2", "text": {"body": "ignore"}}]
        batch = {"entry": [{"changes": [{"field":"messages","value":{"messages":msgs}}]}], "next_offset": 123}
        whatsapp.ingest(self.s, batch)
        whatsapp.ingest(self.s, batch)
        self.assertEqual(len(runtime.status(self.s)), 1)
        self.s.finish(self.s.claim("chat"), "Hello")
        sends = []
        for _ in range(3):
            whatsapp.deliver(self.s, sends.append)
        self.assertEqual([m["text"]["body"] for m in sends], ["Hello"])
        self.assertEqual(sends[0]["to"], "user:one")
        self.assertEqual(self.s.rows("select cursor from wa")[0]["cursor"], 123)

    def test_only_valid_owner_text_can_pin_and_steer(self):
        whatsapp.init(self.s)
        job = self.job()
        msgs = [{"type":"text", "from":"user:other", "id":"bad", "text":{}},
                {"type":"text", "from":"user:one", "id":"1", "text":{"body":"/status"}},
                {"type":"text", "from":"user:other", "id":"2", "text":{"body":f"/stop {job['id']}"}},
                {"type":"text", "from":"user:one", "id":"large", "text":{"body":"/status 999999999999999999999"}},
                {"type":"text", "from":"user:one", "id":"3", "text":{"body":f"/pause {job['id']}"}}]
        whatsapp.ingest(self.s, {"entry":[{"changes":[{"field":"messages","value":{"messages":msgs}}]}], "next_offset":4})
        self.assertEqual(self.s.rows("SELECT owner FROM wa"), [{"owner":"user:one"}])
        self.assertEqual(runtime.status(self.s,job["id"])[0]["state"], "paused")
        self.assertEqual(self.s.rows("SELECT id FROM inbound ORDER BY id"), [{"id":"1"},{"id":"3"},{"id":"large"}])

    @patch("emin.whatsapp.time.time", return_value=1800000000)
    def test_owner_reminders_restart_and_cancel(self, clock):
        whatsapp.init(self.s)
        sends = []

        def message(mid, body, owner="user:one"):
            msg = {"type":"text", "from":owner, "id":mid, "text":{"body":body}}
            whatsapp.ingest(self.s, {"entry":[{"changes":[{"field":"messages", "value":{"messages":[msg]}}]}],
                                     "next_offset":1})

        for _ in range(2):
            message("create", "/remind 1h 2 Call Sam")
        message("foreign", "/remind cancel 1", "user:other")
        whatsapp.deliver(self.s, sends.append)
        self.assertIn("/remind cancel 1", sends.pop()["text"]["body"])
        clock.return_value += 3599
        self.assertIsNone(whatsapp.deliver(self.s, self.fail))
        clock.return_value += 7201  # Coalesce downtime, even across another restart before send.
        self.s = runtime.setup(self.s.home)
        whatsapp.init(self.s)
        whatsapp.queue_reports(self.s)
        with self.s.db(True) as db:
            db.execute("UPDATE wa SET owner='user:other'")
        clock.return_value += 7200
        self.assertIsNone(whatsapp.deliver(self.s, self.fail))
        with self.s.db(True) as db:
            db.execute("UPDATE wa SET owner='user:one'")
        self.s = runtime.setup(self.s.home)
        whatsapp.init(self.s)
        whatsapp.deliver(self.s, sends.append)
        self.assertIsNone(whatsapp.deliver(self.s, self.fail))
        clock.return_value += 3600
        whatsapp.deliver(self.s, sends.append)
        self.assertEqual([m["to"] for m in sends], ["user:one"] * 2)
        self.assertTrue(all("Call Sam" in m["text"]["body"] for m in sends))
        clock.return_value += 3600
        self.assertIsNone(whatsapp.deliver(self.s, self.fail))

        message("more", "/remind 5m 3 Stretch")
        whatsapp.deliver(self.s, sends.append)
        clock.return_value += 300
        whatsapp.queue_reports(self.s)
        message("stop", "/remind cancel 2")
        whatsapp.deliver(self.s, sends.append)
        self.assertIn("Cancelled", sends[-1]["text"]["body"])
        for bad in ("0m 3", "5m 0", "5m 31"):
            message(bad, f"/remind {bad} invalid")
            whatsapp.deliver(self.s, sends.append)
            self.assertIn("Usage", sends[-1]["text"]["body"])
        clock.return_value += 86400
        self.assertIsNone(whatsapp.deliver(self.s, self.fail))
        self.assertFalse(self.s.rows("SELECT id FROM jobs"))
        self.assertFalse(self.s.rows("SELECT id FROM charges"))

    def test_ambiguous_send_not_replayed(self):
        whatsapp.init(self.s)
        with self.s.db(True) as db:
            db.execute("INSERT INTO outgoing(text,state) VALUES('hello','queued')")
        def fail(_):
            raise TimeoutError
        self.assertRaises(TimeoutError, whatsapp.deliver, self.s, fail)
        self.assertIsNone(whatsapp.deliver(self.s, self.fail))


class LiveProcess(LocalServer):
    def test_cli_service(self):
        import subprocess
        import sys
        config = self.s.home / "config.json"
        cfg = json.loads(config.read_text())
        cfg["free"]["url"] = self.url
        config.write_text(json.dumps(cfg))
        self.respond = lambda b, h: (200, {"choices": [
            {"message": {"content": "I'm here"}, "finish_reason": "stop"}]}, {})
        env = dict(os.environ, EMIN_HOME=str(self.s.home))
        cli = [sys.executable, "-m", "emin"]
        proc = subprocess.Popen(cli + ["serve"], env=env)
        try:
            ack = json.loads(subprocess.check_output(cli + ["send", "Hello"], env=env))
            eventually(lambda: runtime.status(self.s, ack["job"])[0]["state"] == "done")
            data = json.loads(subprocess.check_output(cli + ["status"], env=env))
            self.assertEqual(data[0]["latest"], "I'm here")
        finally:
            proc.terminate()
            proc.wait(5)
