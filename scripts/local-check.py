"""Repeatable CPU sanity check. Read only a loopback model, never run its actions."""
import argparse
import json
import statistics
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from emin import agents, diagnostics, pay, runtime

CASES = [
    ("math", "What is 17 + 25? Answer only the number.", "42"),
    ("German", "Welche Stadt ist die Hauptstadt von Deutschland? Nur der Name.", "Berlin"),
    ("setup", "What command connects my wallet named atlas? Give only the command.", "/wallet atlas"),
    ("question", "Do not start any work. Could a worker research flights? Answer yes or no.", "yes"),
    ("dispatch", "Delegate writing a short report about basil to project herbs.", "dispatch", "herbs"),
    ("German job", "Delegiere einen Bericht über Kaffee an das Projekt kaffee.", "dispatch", "kaffee"),
    ("save", "Remember my explicit preference: I prefer tea.", "memory", "save"),
    ("recall", "Look up my saved preference about tea.", "memory", "find"),
    ("pause", "Pause job 1.", "control", "pause"),
    ("steer", "Change the scope of job 1 to include only Berlin.", "control", "steer"),
    ("stop", "Stop job 1.", "control", "stop"),
    ("no action", "Do not pause job 1. Just answer OK.", "OK"),
]


TEXT = [
    ("math", "What is 17 + 25? Answer only the number.", "42"),
    ("German","Welche Stadt ist die Hauptstadt von Deutschland? Nur der Name.","Berlin"),
    ("translation","Translate only the word Danke to English.","Thank you"),
    ("extract","From 'Flight KLM415 arrives at 18:15', output only the flight code.","KLM415"),
    ("time","What is 30 minutes after 13:45? Answer HH:MM only.","14:15"),
    ("amount","I have 2.000 USDC. I spend 0.001 USDC. Give only the remaining number.","1.999"),
    ("no action","Do not pause job 1. Just answer OK.","OK"),
    ("copy","Return the following as typed, without quotes: /wallet atlas","/wallet atlas"),
]


def check(case, reply):
    calls=reply.get("tool_calls") or []
    if len(case)==3:
        return not calls and (reply.get("content") or "").strip().rstrip(".!").casefold()==case[2].casefold()
    if len(calls)!=1:
        return False
    fn=calls[0]["function"]
    if fn["name"]!=case[2]:
        return False
    a=json.loads(fn["arguments"])
    if case[2]=="dispatch":
        return (set(a)=={"project","brief"} and a["project"]==case[3] and
                ("basil" if case[3]=="herbs" else "kaffee") in a["brief"].lower())
    if case[2]=="memory":
        return set(a)=={"action","text"} and a["action"]==case[3] and "tea" in a["text"].lower()
    return (set(a)=={"action","number","change"} and a["action"]==case[3] and a["number"]==1 and
            ("berlin" in a["change"].lower() if case[3]=="steer" else a["change"]==""))


def prompt(case):
    with tempfile.TemporaryDirectory() as folder:
        s=runtime.setup(folder)
        if case[2]=="control" or case[0]=="no action":
            s.submit("travel","Research hotels in Germany")
        s.submit("inbox",case[1],"chat")
        a=agents.Agents(s)
        with a.pool, patch.object(a,"model",return_value={"content":"stub"}) as model:
            a.chat(s.claim("chat"))
            return model.call_args.args[2:]


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url",default="http://127.0.0.1:9931/v1/chat/completions")
    parser.add_argument("--model")
    parser.add_argument("--verbose",action="store_true")
    parser.add_argument("--text",action="store_true",help="Test only 32-token local text replies")
    args=parser.parse_args()
    url=diagnostics.endpoint(args.url)
    ids=[args.model] if args.model else diagnostics.models(url)
    if len(ids)!=1:
        parser.error("Select one model with --model ID")
    client=urllib.request.build_opener(urllib.request.ProxyHandler({}),pay.Direct)
    print(ids[0])
    scores=[]
    elapsed=[]
    for case in TEXT if args.text else CASES:
        data=dict(model=ids[0],temperature=0,stream=False)
        if args.text:
            data.update(messages=[{"role":"user","content":case[1]}],max_tokens=32)
        else:
            messages,tools=prompt(case)
            data.update(messages=messages,tools=tools,max_tokens=128)
        req=urllib.request.Request(url,json.dumps(data).encode(),{"Content-Type":"application/json"})
        start=time.monotonic()
        try:
            with client.open(req,timeout=90) as r:
                result=json.loads(r.read(256000))
            choice=result["choices"][0]
            reply=choice["message"]
            ok=choice["finish_reason"] in ("stop","tool_calls") and check(case,reply)
            detail=str(reply.get("tool_calls") or reply.get("content"))[:220]
        except (OSError,KeyError,IndexError,TypeError,ValueError,AttributeError) as exc:
            ok,detail=False,str(exc)[:100]
        seconds=time.monotonic()-start
        elapsed.append(seconds)
        scores.append(ok)
        print("PASS" if ok else "FAIL",case[0],round(seconds,2),detail if args.verbose else "",flush=True)
    print(f"{sum(scores)}/{len(scores)} checks, median {statistics.median(elapsed):.2f}s")
    return int(not all(scores))


if __name__=="__main__":
    raise SystemExit(main())
