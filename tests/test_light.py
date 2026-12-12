import base64
import hashlib
import json
import tempfile
import unittest
from unittest.mock import patch

from emin import runtime, voice, whatsapp
from emin.agents import Agents, StarterOffline


class Light(unittest.TestCase):
    def setUp(self):
        home=tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.s=runtime.setup(home.name)
        self.a=Agents(self.s)
        self.addCleanup(self.a.pool.shutdown)

    def chat(self):
        runtime.command(self.s,"How are you?")
        return self.s.claim("chat")

    def test_greeting_no_schemas_or_signer(self):
        runtime.command(self.s,"Hallo!")
        with patch.object(self.a,"model",return_value={"content":"Hallo"}) as model:
            self.a.run(self.s.claim("chat"))
            self.assertEqual(model.call_args.args[-1],[])
            self.assertIn("/wallet NAME", model.call_args.args[2][0]["content"])

    def test_first_turn_and_bounds(self):
        with patch.object(self.a,"model",return_value={"content":"hi"}) as model, patch.object(self.a,"wake",side_effect=AssertionError):
            self.a.run(self.chat())
            messages,tools=model.call_args.args[2:]
            self.assertLess(len(json.dumps([messages,tools])),1100)
            self.assertEqual([x["function"]["name"] for x in tools],["dispatch","memory"])
            for i in range(8):
                self.s.submit("work","z"*800)
                self.a.run(self.chat())
            messages,tools=model.call_args.args[2:]
            self.assertLessEqual(len(messages),6)
            self.assertLess(len(messages[0]["content"]),900)
            self.assertIn("control",[x["function"]["name"] for x in tools])

    def test_only_failed_first_chat_queues_short_local_reply(self):
        self.a.cfg["local_fallback"]=True
        with patch.object(self.a,"infer",side_effect=StarterOffline("offline")):
            self.a.run(self.chat())
            self.s.submit("test","Run a project")
            self.a.run(self.s.claim("work"))
        self.assertEqual(self.s.rows("SELECT state FROM jobs WHERE kind='work'")[0]["state"],"paused")
        job=self.s.claim("local")
        self.assertIsNone(self.s.claim("local"))
        with patch("emin.diagnostics.models",return_value=["lfm"]), patch("emin.pay.post",return_value=(
                {"choices":[{"message":{"content":"How are you?"}}]},{})) as post:
            self.a.run(job)
            _,_,agent,spec,body=post.call_args.args
            self.assertEqual(agent,"local")
            self.assertTrue(spec["loopback"])
            self.assertNotIn("x402",spec)
            self.assertEqual(body,{"model":"lfm","stream":False,"max_tokens":32,
                                   "messages":[{"role":"user","content":"How are you?"}]})

    def test_owner_only_voice_deduplicated(self):
        whatsapp.init(self.s)
        audio={"from":"user:a","type":"audio","id":"x","audio":{"id":"one","voice":True}}
        def ingest(items,on=True):
            whatsapp.ingest(self.s,{"next_offset":1,"entry":[{"changes":[
                {"field":"messages","value":{"messages":items}}]}]},on)
        ingest([audio])
        self.assertIsNone(self.s.rows("SELECT owner FROM wa")[0]["owner"])
        ingest([{"type":"text","from":"user:a","text":{"body":"/status"},"id":"pin"}])
        ingest([audio],False)
        self.assertFalse(self.s.rows("SELECT * FROM wa_voice"))
        ingest([dict(audio,id="bad",**{"from":"user:b"}),audio,audio])
        self.assertEqual(self.s.rows("SELECT id FROM wa_voice"),[{"id":"x"}])
        self.assertFalse(self.s.rows("SELECT * FROM jobs"))

    def test_audio_origin_and_hash(self):
        raw=b"not real audio"
        digest=hashlib.sha256(raw)
        media=dict(id="a",sha256=base64.b64encode(digest.digest()).decode())
        info=dict(id="a",file_size=len(raw),mime_type="audio/ogg",sha256=digest.hexdigest(),
                  url="https://lookaside.fbsbx.com/agent/v1/media/a/content")
        with patch("urllib.request.build_opener") as op:
            self.assertRaises(ValueError,voice.download,"key",media,lambda *_:dict(info,url="https://elsewhere.test"))
            op.assert_not_called()
            op.return_value.open.return_value.__enter__.return_value.read.return_value=raw
            self.assertEqual(voice.download("key",media,lambda *_:info),raw)
            self.assertRaises(ValueError,voice.download,"key",media,lambda *_:dict(info,sha256="0"*64))

    def test_voice_preserves_signed_query_only_for_the_exact_media_url(self):
        data=b"short opus"
        digest=hashlib.sha256(data)
        media={"id":"sample","sha256":base64.b64encode(digest.digest()).decode()}
        base="https://lookaside.fbsbx.com/agent/v1/media/sample/content"
        signed=base+"?sig=a%2Fb%3D&expires=123"
        info=dict(id="sample",url=signed,mime_type="audio/ogg",file_size=len(data),sha256=digest.hexdigest())
        with patch("urllib.request.build_opener") as build:
            client=build.return_value
            client.open.return_value.__enter__.return_value.read.return_value=data
            for bad in (base+"-other?x=1", signed+"#fragment", signed+"\n",
                        signed.replace("sample","other"), signed.replace("fbsbx.com","fbsbx.com.example")):
                self.assertRaises(ValueError,voice.download,"unused",media,lambda *_:dict(info,url=bad))
            build.assert_not_called()
            self.assertEqual(voice.download("token",media,lambda *_:info),data)
            self.assertEqual(client.open.call_args.args[0].full_url,signed)
            self.assertRaises(ValueError,voice.download,"token",dict(media,sha256="AAAA"),lambda *_:info)

    def test_local_audio_stays_on_loopback(self):
        with patch("urllib.request.build_opener") as op:
            self.assertRaises(ValueError,voice.liquid,"https://example.com/chat",b"wav")
            op.assert_not_called()
            res=op.return_value.open.return_value.__enter__.return_value
            res.read.return_value=json.dumps({"choices":[{"finish_reason":"stop",
                "message":{"content":"Hallo"}}]}).encode()
            url="http://127.0.0.1:9932/v1/chat/completions"
            self.assertEqual(voice.liquid(url,b"wav"),"Hallo")
            req=op.return_value.open.call_args.args[0]
            self.assertEqual(req.full_url,url)
            self.assertNotIn("Authorization",req.headers)
            self.assertNotIn("tools",json.loads(req.data))
            res.read.return_value=b'{"choices":[{"finish_reason":"length"}]}'
            self.assertRaises(ValueError,voice.liquid,url,b"wav")

    def test_malformed_stop_cannot_modify_job(self):
        target=self.s.submit("travel","Research hotels")
        reply={"tool_calls":[{"id":"call","function":{"name":"control",
            "arguments":json.dumps(dict(number=target,action="stop",change="OK"))}}]}
        with patch.object(self.a,"model",return_value=reply):
            self.a.run(self.chat())
        self.assertEqual(self.s.rows("SELECT state FROM jobs WHERE id=?",target)[0]["state"],"queued")
