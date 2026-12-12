import fcntl
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from emin import diagnostics, runtime
from emin.agents import Agents, configuration


class Startup(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = runtime.setup(Path(temp.name))
        self.config = self.store.home/"config.json"

    def server(self):
        requests = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass

            def respond(self,status,body):
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def do_GET(self):
                requests.append((self.path,None))
                self.respond(200,{"data":[{"id":"small-gguf"}]})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((self.path,body))
                if body["model"]=="small-gguf":
                    self.respond(200,{"choices":[{"message":{"content":"OK"}}]})
                else:
                    self.respond(404,{})
        srv = ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        threading.Thread(target=srv.serve_forever,args=(.02,),daemon=True).start()
        return f"http://localhost:{srv.server_port}/v1/chat/completions",requests

    def test_partial_config_and_local_model(self):
        url,requests = self.server()
        self.config.write_text(json.dumps({"local":{"url":url},"memory":"off"}))
        before = self.config.read_bytes()
        a = Agents(self.store)
        self.addCleanup(a.pool.shutdown)
        self.assertEqual(a.mem,"off")
        self.assertTrue(a.workers)
        runtime.command(self.store,"/local reply OK")
        a.run(self.store.claim("local"))
        self.assertEqual(runtime.status(self.store,1)[0]["latest"],"OK")
        self.assertEqual(requests[0],("/v1/models",None))
        self.assertEqual(requests[1][1]["model"],"small-gguf")
        self.assertEqual(self.config.read_bytes(),before)

    def test_free_outage_has_local_instructions_without_replay(self):
        url,requests = self.server()
        self.config.write_text(json.dumps({"free":{"url":url},"memory":"off"}))
        a = Agents(self.store)
        self.addCleanup(a.pool.shutdown)
        runtime.command(self.store,"hello")
        a.run(self.store.claim("chat"))
        latest=runtime.status(self.store,1)[0]["latest"]
        self.assertIn("HTTP 404",latest)
        self.assertIn("/local",latest)
        self.assertEqual(len(requests),1)

    def test_doctor_only_reads_loopback_models(self):
        url,requests = self.server()
        self.config.write_text(json.dumps({"local":{"url":url}}))
        with (self.store.home/"runner.lock").open("a") as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            report=diagnostics.report(self.store,configuration(self.store.home))
            self.assertEqual(report["runner"],"running")
        self.assertFalse(diagnostics.running(self.store.home))
        self.assertIn("automatically",report["local"])
        self.assertEqual(requests,[("/v1/models",None)])
        self.assertFalse((self.store.home/"wallets").exists())
        with self.assertRaises(ValueError):
            diagnostics.models("https://example.org/v1/chat/completions")

    def test_custom_auto_needs_payment_opt_in(self):
        self.config.write_text('{"auto":{"url":"https://example.org/v1/chat/completions"}}')
        self.assertFalse(configuration(self.store.home)["auto"]["x402"])

    def test_chat_runner_warning(self):
        proc = subprocess.run([sys.executable,"-m","emin","chat"],input="",capture_output=True,
                              text=True,check=True,env=dict(os.environ,EMIN_HOME=str(self.store.home)))
        self.assertIn("Service stopped",proc.stderr)
