import json
import os
import secrets
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest.mock import patch

from emin import runtime
from emin.agents import Agents
from emin.catalog import Catalog


class Modular(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.s = runtime.setup(tmp.name)
        self.a = Agents(self.s)
        self.addCleanup(self.a.pool.shutdown)

    def test_router_first_fallback_no_tools_replayed(self):
        f = self.s.home / "wallets"
        f.mkdir()
        (f/"cea").touch()
        self.s.submit("test","hi","chat")
        job = self.s.claim("chat")
        with patch.object(self.a,"infer",side_effect=[TimeoutError(),{"content":"free"}]) as fake:
            self.assertEqual(self.a.model(job,"cea",[],[])["content"],"free")
            self.assertEqual([c.args[-1] for c in fake.call_args_list],["auto","free"])

    def test_wallet_link_never_creates_a_key(self):
        self.assertEqual(runtime.command(self.s,"/wallet Atlas")["register"],
                         "https://wallet.paymentrequired.com/register?name=atlas")
        with self.assertRaises(ValueError):
            runtime.command(self.s,"/wallet atlas&pair=bad")
        self.assertFalse((self.s.home/"wallets"/"cea").exists())

    def test_free_never_pays(self):
        self.a.cfg["free"].update(x402=True,key_env="EXAMPLE")
        with patch("emin.pay.post",return_value=({"choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]},{})) as post:
            self.a.model({},"cea",[],[])
            self.assertEqual(post.call_args.args[3],{"model":"free","url":"https://auto.paymentrequired.com/v1/free/chat/completions"})

    def test_empty_cea(self):
        self.a.mem="off"
        self.a.cfg["delegate"]=False
        self.s.submit("test","hi","chat")
        with patch.object(self.a,"model",return_value={"content":"hi"}) as fake:
            self.a.chat(self.s.claim("chat"))
            self.assertEqual(fake.call_args.args[-1],[])
            self.assertFalse((self.s.home/"memory").exists())

    def test_discovery_limits(self):
        c=Catalog({"hub":"https://example.org","memory":"off","paymentrequired":True})
        self.assertNotIn("memory.note",c.local)
        self.assertEqual(len(json.loads(c.discover("tasks"))),3)
        self.assertRaises(ValueError,c.use,self.s,{},"worker","https://unlisted.example",{})

    def test_reminder_discovery_and_event_polling(self):
        c = Catalog({"hub":"https://example.org", "circle":False})
        self.assertEqual(json.loads(c.discover("reminder"))[0]["id"], "tasks.create")
        self.s.submit("inbox", "remind me")
        job = self.s.claim("work")
        args = {"operation":"reminder", "at":1800000000, "args":{"text":"call back"}}
        with patch("emin.pay.post", return_value=({}, {})) as post:
            c.use(self.s, job, "ewa-builder", "tasks.create", args)
            self.assertEqual(post.call_args.args[3:], ({"url":"https://example.org/v1/tasks.create", "x402":True}, args))
            c.discover_local("tasks.events")
            c.use(self.s, job, "cli", "tasks.events", {"after":0})
            self.assertEqual(post.call_args.args[3]["url"], "https://example.org/v1/tasks.events")

    def test_project_first_turn_requests_assignment_not_an_answer(self):
        self.s.submit("herbs", "Write a basil tip.")
        job = self.s.claim("work")
        messages = []
        def model(job, agent, conversation, actions):
            if agent.startswith("pma-") and actions:
                messages.extend(conversation.copy())
                return {"tool_calls":[{"id":"call-1", "function":{
                    "name":"assign", "arguments":json.dumps({"worker":"builder","task":"One basil tip"})}}]}
            return {"content":"Keep basil warm."}
        with patch.object(self.a,"model",side_effect=model):
            self.assertEqual(self.a.project(job),"Keep basil warm.")
        self.assertIn("call assign",messages[0]["content"])
        self.assertEqual(messages[1]["content"],"Write a basil tip.")
        self.assertEqual(len(self.s.rows("SELECT id FROM events WHERE kind='assigned'")),1)

    def test_steer_during_blocked_worker(self):
        ready = threading.Event()
        release = threading.Event()
        stop = threading.Event()
        def model(a,job,agent,messages,schemas):
            if agent=="cea":
                return {"content":"available"}
            if agent.startswith("pma-") and messages[-1]["role"]!="tool":
                return {"tool_calls":[{"id":"1","type":"function","function":{"name":"assign",
                    "arguments":json.dumps({"worker":"builder","task":job["goal"]})}}]}
            if agent=="ewa-builder" and job["revision"]==1:
                ready.set()
                release.wait(5)
                return {"content":"stale worker"}
            return {"content":job["goal"]}
        def wait(fn):
            for i in range(150):
                if fn():
                    return True
                time.sleep(.02)
            return False
        with patch.object(Agents,"model",model):
            thread=threading.Thread(target=runtime.serve,args=(self.s,stop))
            thread.start()
            try:
                j = runtime.command(self.s,"/work trip first")["job"]
                self.assertTrue(ready.wait(3))
                k = runtime.command(self.s,"Are you available?")["job"]
                self.assertTrue(wait(lambda:runtime.status(self.s,k)[0]["state"]=="done"))
                self.assertFalse(release.is_set())
                runtime.command(self.s,f"/steer {j} instead do second")
                release.set()
                self.assertTrue(wait(lambda:runtime.status(self.s,j)[0]["state"]=="done"))
                self.assertIn("second",runtime.status(self.s,j)[0]["latest"])
                self.assertNotIn("stale worker",str(runtime.events(self.s,0)))
            finally:
                release.set()
                stop.set()
                thread.join(5)
