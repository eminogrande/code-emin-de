"""Pi diagnostics. Never sign, send history, or query a remote model catalog."""
import fcntl
import importlib.util
import json
import urllib.error
import urllib.parse
import urllib.request

from . import pay


def running(home):
    try:
        with (home/"runner.lock").open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except FileNotFoundError:
        pass
    return False


def endpoint(url):
    u = urllib.parse.urlsplit(url)
    if (u.scheme not in ("http","https") or u.hostname not in ("127.0.0.1","::1","localhost")
            or u.username is not None or u.password is not None or u.query or u.fragment):
        raise ValueError("Local inference requires an uncredentialed loopback URL")
    if u.hostname=="localhost":
        u = u._replace(netloc="127.0.0.1" + (f":{u.port}" if u.port else ""))
    return u.geturl()


def models(url):
    url = endpoint(url)
    if not url.endswith("/chat/completions"):
        return []
    target = url.removesuffix("/chat/completions")+"/models"
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), pay.Direct)
    with client.open(target,timeout=2) as reply:
        data = json.loads(reply.read(262144))
    return [x["id"] for x in data["data"] if isinstance(x,dict) and
            isinstance(x.get("id"),str) and x["id"]]


def report(s, cfg):
    result = {"runner":"running" if running(s.home) else "stopped. Start python3 -m emin serve",
              "wallet":"paired" if (s.home/"wallets"/"cea").is_file() else "unpaired",
              "signer":"installed" if importlib.util.find_spec("eth_account") else "optional dependency missing",
              "queued":s.rows("SELECT count(*) AS n FROM jobs WHERE state='queued'")[0]["n"],
              "held_payments":s.rows("SELECT count(*) AS n FROM charges WHERE state='held'")[0]["n"]}
    try:
        ids = models(cfg["local"]["url"])
        configured = cfg["local"]["model"]
        if configured in ids:
            result["local"] = "model listed"
        elif configured=="local" and len(ids)==1:
            result["local"] = "one served model, automatically selected"
        else:
            result["local"] = "check local.model against the server's /v1/models"
    except urllib.error.HTTPError as e:
        result["local"] = f"model list HTTP {e.code}. Test /local directly."
    except (OSError,ValueError,TypeError,KeyError):
        result["local"] = "check local.url and whether the model server is running"
    return result
