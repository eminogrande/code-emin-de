"""Discover just enough for one job. Only previously returned offers are callable."""
import ipaddress
import json
import socket
import urllib.parse
import urllib.request

from . import pay

CIRCLE = "https://api.circle.com/v2/x402/discovery/resources"
ROOT = "https://{}.paymentrequired.com"
# A first-party REST endpoint is preferable to downloading an entire MCP schema set.
DIRECT = {
    "browser.open": ("browser", "/v1/browser/open", "persistent chromium profile, request_id UUID"),
    "calls.place": ("calls", "/call", "phone number and goal. Calls a person."),
    **{"vault."+a: ("vault", "/vault/"+a, "encrypted records Nostr contacts") for a in ("put","get","list")},
    **{"mail."+a: ("mail", "/v1/"+a, "email inbox") for a in
        ("create_inbox","read_inbox","get_conversation","send_email")},
}
HUB = {
    "memory.note":"text", "memory.recall":"term", "memory.wake":"",
    "agents.create":"role pma or ewa, task, optional at Unix time. isolated Orb",
    "agents.steer":"id task", "tasks.create":"operation reminder or github.issues or github.repos or gmail.search, args, at Unix seconds, interval seconds, runs, optional until",
    "tasks.events":"after sequence", "tasks.list":"", "github.repos":"",
    "github.issues":"repo", "github.create_issue":"repo title body",
    "gmail.search":"query", "gmail.read":"id", "gmail.send":"to subject body",
    **{s+".connect":"return authorization URL" for s in ("github","gmail")},
    **{"tasks."+a:"id" for a in ("status","pause","resume","stop")},
}


def public(url):
    u = urllib.parse.urlsplit(url)
    if u.scheme!="https" or not u.hostname or u.username or u.password or u.port not in (443,None) or u.fragment:
        raise ValueError("Public HTTPS required")
    ips = socket.getaddrinfo(u.hostname,443,type=socket.SOCK_STREAM)
    if not ips or not all(ipaddress.ip_address(r[4][0]).is_global for r in ips):
        raise ValueError("External service needs public addresses")


def circle(query):
    url = CIRCLE + "?" + urllib.parse.urlencode({"query":query[:120],"limit":12,"siwx":"false"})
    req = urllib.request.Request(url,headers={"Accept":"application/json","User-Agent":"PaymentRequired/1"})
    with urllib.request.build_opener(pay.Direct).open(req,timeout=5) as r:
        data = json.loads(r.read(1000000))
    for item in data.get("items",[]):
        meta = item.get("metadata") or {}
        url = item.get("resource")
        if not isinstance(url,str) or not url.startswith("https://") or meta.get("method","GET").upper()!="POST":
            continue
        try:
            offer = pay.quote({"x402Version":2,"resource":{"url":url},"accepts":item.get("accepts",[])},url)
        except (ValueError,TypeError,KeyError):
            continue
        yield url, str(meta.get("description",""))[:180], offer["amount"], offer["payTo"]


class Catalog:
    def __init__(self, cfg):
        self.cfg, self.offers = cfg, {}
        self.local = {}
        if cfg.get("paymentrequired"):
            self.local.update({k:(ROOT.format(host)+path,desc) for k,(host,path,desc) in DIRECT.items()})
        if cfg.get("hub"):
            self.local.update({k:(cfg["hub"].rstrip("/")+"/v1/"+k,v) for k,v in HUB.items()
                               if not k.startswith("memory.") or cfg.get("memory")=="hosted"})

    def discover_local(self,op):
        if op not in self.local:
            raise ValueError("Unknown or disabled operation")
        self.offers[op] = {"url":self.local[op][0],"x402":True}

    def discover(self,query):
        terms = set(query.lower().replace("."," ").split())
        matches = []
        for key,(url,usage) in self.local.items():
            words = set((key+" "+usage).lower().replace("."," ").replace("_"," ").split())
            score = len(words & terms) + 5*(key==query.lower())
            if score:
                matches.append((-score,key,usage,url))
        result = []
        for _,key,usage,url in sorted(matches)[:3]:
            self.offers[key] = {"url":url,"x402":True}
            result.append({"id":key,"usage":usage})
        if self.cfg.get("circle") and len(result)<3:
            try:
                for url,desc,amount,to in circle(query):
                    if any(x["url"]==url for x in self.offers.values()):
                        continue
                    key = "circle-"+str(len(self.offers))
                    self.offers[key] = {"url":url,"x402":True,"external":True,"price":amount,"payee":to}
                    result.append({"id":key,"url":url,"description":desc,"micro_usdc":amount})
                    if len(result)==3:
                        break
            except (OSError,ValueError,KeyError,TypeError,AttributeError):
                if not result:
                    return "External directory unavailable"
        return json.dumps(result)

    def use(self,store,job,agent,offer,args):
        if not isinstance(args,dict) or offer not in self.offers:
            raise ValueError("Discover the operation first")
        spec = self.offers[offer]
        if spec.get("external"):
            public(spec["url"])
        if (offer=="browser.open" or offer.startswith("mail.")) and "request_id" not in args:
            import uuid
            args = dict(args,request_id=str(uuid.uuid4()))
        store.log(job,"tool",agent+" / "+offer)
        value = pay.post(store,job,agent,spec,args,timeout=35)[0]
        if isinstance(value,dict) and not spec.get("external"):
            link = value.get("approval_url") or (value.get("url") if value.get("state")=="needs_owner" else None)
            if isinstance(link,str) and link.startswith("https://"):
                store.log(job,"attention","Owner action required · "+link)
        return json.dumps(value,ensure_ascii=False)

