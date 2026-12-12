"""Optional local voice notes. No API key goes to a subprocess or a model."""
import base64
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

from .pay import Direct

LIMIT = 4 * 1024 * 1024


def download(key, media, metadata):
    ident = media["id"]
    if not isinstance(ident, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", ident):
        raise ValueError("Invalid media id")
    info = metadata(key, "/media/" + ident)
    expected = "https://lookaside.fbsbx.com/agent/v1/media/" + ident + "/content"
    # Meta signs the query. Keep it byte-for-byte, never relax the origin or path.
    url = info["url"]
    if (not isinstance(url, str) or url.partition("?")[0] != expected or "#" in url
            or not re.fullmatch(r"[!-~]+", url)
            or info["id"] != ident or not info["mime_type"].startswith("audio/")
            or not 0 < info["file_size"] <= LIMIT):
        raise ValueError("Unexpected media")
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), Direct)
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key})
    with client.open(req, timeout=15) as r:
        raw = r.read(LIMIT + 1)
    digest = hashlib.sha256(raw)
    if (len(raw) != info["file_size"] or digest.hexdigest() != info["sha256"].lower()
            or digest.digest() != base64.b64decode(media["sha256"], validate=True)):
        raise ValueError("Media mismatch")
    return raw


def liquid(url, wav, language='auto'):
    prompt = {'auto':'Perform ASR.', 'de':'Perform ASR in German.', 'en':'Perform ASR in English.'}[language]
    from .diagnostics import endpoint
    audio = base64.b64encode(wav).decode()
    body = {"model":"local","messages":[{"role":"system","content":prompt},
            {"role":"user","content":[{"type":"input_audio","input_audio":{"format":"wav","data":audio}}]}],
            "temperature":0,"stream":False,"max_tokens":512}
    req = urllib.request.Request(endpoint(url), json.dumps(body).encode(), {"Content-Type":"application/json"})
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), Direct)
    with client.open(req, timeout=90) as r:
        choice = json.loads(r.read(65536))["choices"][0]
    if choice.get("finish_reason")!="stop" or choice["message"].get("tool_calls"):
        raise ValueError("Incomplete transcript")
    return choice["message"]["content"].strip()


def transcribe(home, raw):
    model = home / "voice/ggml-tiny.bin"
    with tempfile.TemporaryDirectory() as folder:
        def run(*cmd):
            subprocess.run(cmd, input=raw if cmd[0]=="ffmpeg" else b"", check=True,
                           env={"PATH":os.environ.get("PATH", os.defpath)}, cwd=folder,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        run("ffmpeg","-nostdin","-protocol_whitelist","pipe","-i","pipe:0","-vn","-t","61",
            "-ar","16000","-ac","1","-c:a","pcm_s16le","note.wav")
        if (Path(folder)/"note.wav").stat().st_size > 60*32000 + 128:
            raise ValueError("Keep notes under one minute")
        cfg = json.loads((home/"config.json").read_text())
        url = cfg.get("voice_url")
        language = cfg.get("voice_language","auto")
        if language not in ("en","de","auto"):
            raise ValueError("Set voice_language to en, de or auto")
        if url:
            text = liquid(url,(Path(folder)/"note.wav").read_bytes(),language)
        else:
            run(str(home/"voice/whisper-cli"),"-m",str(model),"-f","note.wav","-t","2",
                "-l",language,"-nt","-otxt","-of","note")
            text = (Path(folder)/"note.txt").read_text().strip()
        if not text or len(text)>3500:
            raise ValueError("No short transcript")
        return text


def worker(s, key, metadata):
    while True:
        try:
            rows = s.rows("SELECT * FROM wa_voice WHERE owner=(SELECT owner FROM wa) ORDER BY rowid LIMIT 1")
            if not rows:
                time.sleep(1)
                continue
            row = rows[0]
            try:
                raw = download(key, json.loads(row["media"]), metadata)
            except Exception:
                reply = "I couldn’t open your voice note. Could you resend it?"
            else:
                try:
                    reply = "Here’s what I heard. I haven’t acted on it.\n" + transcribe(s.home, raw)
                except Exception:
                    reply = "I couldn’t make that out. Could you send a shorter recording?"
                finally:
                    del raw
            with s.db(True) as db:
                if db.execute("DELETE FROM wa_voice WHERE id=? AND owner=(SELECT owner FROM wa)",
                              (row["id"],)).rowcount:
                    db.execute("INSERT INTO outgoing(text,state) VALUES(?,'queued')", (reply,))
        except Exception:
            time.sleep(5)
