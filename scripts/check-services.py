"""Read-only rollout smoke test. Never load a wallet, follow redirects or pay a 402."""
import base64
import json
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

class Direct(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None


def check(name, url):
    body = None
    if name in ("starter","paid"):
        body = json.dumps({"model":"auto" if name=="paid" else "free",
            "messages":[{"role":"user","content":"Reply with OK."}],
            "max_tokens":32,"stream":False}).encode()
    request = urllib.request.Request(url,body,{"Content-Type":"application/json"})
    try:
        try:
            response = urllib.request.build_opener(Direct).open(request,timeout=12)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            status = response.status
            data = response.read(512000)
            if name=="paid":
                quote = json.loads(base64.b64decode(response.headers.get("Payment-Required","")))
                ok = status==402 and quote["x402Version"]==2 and any(
                    q["scheme"]=="exact" and q["network"]=="eip155:8453" and
                    q["asset"].lower()=="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" and int(q["amount"])>0
                    for q in quote["accepts"])
            elif name=="starter":
                ok = status==200 and bool(json.loads(data)["choices"][0]["message"]["content"].strip())
            elif name=="tools":
                ok = status==200 and any(x["name"]=="tasks.create" for x in json.loads(data))
            else:
                ok = status==200 and b'form id="wallet"' in data and b'/passkey.js' in data
        return name,ok,f"HTTP {status}"
    except Exception as exc:
        return name,False,type(exc).__name__


if __name__=="__main__":
    endpoints = {"wallet":"https://wallet.paymentrequired.com/register",
        "tools":"https://tools.paymentrequired.com/tools.json",
        "starter":"https://auto.paymentrequired.com/v1/free/chat/completions",
        "paid":"https://auto.paymentrequired.com/v1/chat/completions"}
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(check,endpoints,endpoints.values()))
    for name,ok,reason in results:
        print("PASS" if ok else "CHECK",name,reason)
    sys.exit(int(not all(ok for _,ok,_ in results)))
