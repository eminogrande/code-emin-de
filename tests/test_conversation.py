import tempfile
import unittest
from unittest.mock import patch

from emin import runtime, whatsapp
from emin.agents import Agents, StarterOffline


class Conversation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.s = runtime.setup(tmp.name)
        whatsapp.init(self.s)
        self.a = Agents(self.s)
        self.addCleanup(self.a.pool.shutdown)
        self.mid = 0

    def say(self, body):
        self.mid += 1
        msg = {"type":"text", "from":"user:one", "id":str(self.mid), "text":{"body":body}}
        page = {"entry":[{"changes":[{"field":"messages", "value":{"messages":[msg]}}]}],
                "next_offset":self.mid}
        whatsapp.ingest(self.s, page)
        whatsapp.ingest(self.s, page)

    def drain(self):
        messages = []
        while whatsapp.deliver(self.s, messages.append):
            self.assertLess(len(messages), 10)
        return [m["text"]["body"] for m in messages]

    def test_incomplete_answer(self):
        self.say("what does that mean")
        self.assertEqual(self.drain(), [])
        with patch.object(self.a, "model", side_effect=ValueError("Incomplete model response")):
            self.a.run(self.s.claim("chat"))
        reply, = self.drain()
        self.assertIn("cut off", reply)
        self.assertNotIn("#", reply)
        self.assertIn("ValueError", runtime.status(self.s, 1)[0]["latest"])

    def test_offline_only_sends_the_draft_once(self):
        self.say("Hello")
        self.a.cfg["local_fallback"] = True
        with patch.object(self.a, "infer", side_effect=StarterOffline("HTTP 503")):
            self.a.run(self.s.claim("chat"))
        self.assertEqual(self.drain(), [])
        job = self.s.claim("local")
        self.s.finish(job, "Local draft · no actions taken · Hello!")
        notice, reply = self.drain()
        self.assertIn("offline", notice)
        self.assertEqual("Hello!", reply)
        self.assertNotIn("#", reply)
        self.assertNotIn("done", reply)
        self.assertEqual(self.drain(), [])

    def test_work_and_controls(self):
        self.say("/work travel Check flights")
        self.say("/pause 1")
        self.say("/resume 1")
        self.say("/stop 1")
        self.say("/status")
        for reply in self.drain():
            for fragment in ("#", "{", "queued", "received", "[]"):
                self.assertNotIn(fragment, reply)
        self.assertEqual(runtime.status(self.s, 1)[0]["state"], "stopped")

    def test_attention_and_private_diagnostics(self):
        self.say("/work travel Check flights")
        job = self.s.claim("work")
        self.s.log(job, "attention", "Owner action required · https://example.org/approve")
        self.s.log(job, "attention", "Payment uncertain. Check receipt private-reference.")
        self.s.finish(job, "RuntimeError: private-reference", "paused")
        text = " ".join(self.drain())
        self.assertIn("https://example.org/approve", text)
        self.assertIn("payment", text)
        self.assertNotIn("private-reference", text)
        self.assertNotIn("RuntimeError", text)

    def test_four_bubbles_once_after_restart(self):
        self.say("What about Berlin?")
        self.s.finish(self.s.claim("chat"), "Berlin.\n\nIt’s close.\nTake the train.\nHere’s the timetable.\nhttps://example.org/a?b=2&c=3")
        whatsapp.queue_reports(self.s)
        self.s = runtime.setup(self.s.home)
        whatsapp.init(self.s)
        self.assertEqual(self.drain(), ["Berlin.", "It’s close.", "Take the train.",
                                       "Here’s the timetable.\nhttps://example.org/a?b=2&c=3"])
        self.assertEqual(self.drain(), [])

    def test_hide_thinking_and_keep_link_intact(self):
        self.say("Which one?")
        self.s.finish(self.s.claim("chat"), "hidden</think>**Berlin**\n- Here's the map\nhttps://example.org/a__b?x=1")
        self.assertEqual(self.drain(), ["Berlin", "Here's the map\nhttps://example.org/a__b?x=1"])

    def test_german_text(self):
        self.say("Kommst du?")
        self.s.finish(self.s.claim("chat"), "Ja.\nBin gleich da.")
        self.assertEqual(self.drain(), ["Ja.", "Bin gleich da."])

    def test_handoff_check(self):
        import json
        import runpy
        from pathlib import Path
        check = runpy.run_path(str(Path(__file__).resolve().parents[1]/"scripts/check-handoff.py"))["check"]
        def call(name, /, **args):
            return {"tool_calls":[{"id":"test", "function":{"name":name, "arguments":json.dumps(args)}}]}
        answers = [call("dispatch", project="garden", brief="write proof"),
                   call("assign", worker="builder", task="write proof"),
                   call("write", name="proof.txt", content="MINT84"),
                   {"content":"Created proof.txt"}, {"content":"proof.txt contains MINT84."}]
        with patch.object(Agents, "model", side_effect=answers) as model:
            self.assertTrue(check())
            schema = model.call_args_list[1].args[-1][0]["function"]["parameters"]
            self.assertEqual(schema["properties"]["worker"]["enum"], ["builder"])
        answers[-1] = {"content":"proof.txt</think>MINT84"}
        with patch.object(Agents, "model", side_effect=answers):
            self.assertFalse(check())

    def test_explicit_status_returns_answer_but_never_error(self):
        self.say("what is six times seven")
        self.s.finish(self.s.claim("chat"), "42")
        self.drain()
        self.say("/status 1")
        self.assertEqual(self.drain(), ["42"])
        self.say("Hi")
        self.s.finish(self.s.claim("chat"), "ValueError: internal", "paused")
        self.say("/status 2")
        self.assertNotIn("internal", str(self.drain()))

    def test_plain_text_tool_markup_never_reaches_chat(self):
        self.assertNotIn("<", whatsapp.bubbles("<tool_call>\n<function=Chat>")[0])
