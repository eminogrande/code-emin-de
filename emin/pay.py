"""HTTP transport and optional Base USDC x402 v2 exact payments. Never retry a signed request."""
import base64
import hashlib
import json
import os
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request

from .store import ident

USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
NETWORK = "eip155:8453"


class Direct(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def decode(value):
    return json.loads(base64.b64decode(value, validate=True))


def wallet(home, agent, create=False):
    """Keys are local dedicated spending keys, never included in the model's environment."""
    from eth_account import Account
    root = home / "wallets"
    root.mkdir(exist_ok=True, mode=0o700)
    file = root / ident(agent)
    if create and not file.exists():
        with open(file, "xb", opener=lambda p, f: os.open(p, f, 0o600)) as out:
            out.write(bytes(Account.create().key))
    if file.is_symlink() or file.stat().st_mode & 0o077:
        raise PermissionError("Wallet must be a private file")
    data = file.read_bytes()
    if len(data)==32:  # Existing test wallets retain their original account.
        return Account.from_key(data)
    from .safe import Safe
    return Safe(json.loads(data))


def balance(address):
    """Read Base USDC in atomic units. Never send a signing key to the RPC."""
    call = {"to": USDC, "data": "0x70a08231" + address[2:].lower().zfill(64)}
    body = {"jsonrpc":"2.0", "id":1, "method":"eth_call", "params":[call,"latest"]}
    req = urllib.request.Request("https://base-rpc.publicnode.com", json.dumps(body).encode(),
                                 {"Content-Type":"application/json"})
    with urllib.request.build_opener(Direct).open(req, timeout=15) as response:
        result = json.loads(response.read(4096))
    value = result.get("result") if isinstance(result,dict) else None
    if not isinstance(value,str) or not re.fullmatch("0x[0-9a-fA-F]{64}",value):
        raise ValueError("Balance unavailable")
    return int(value,16)


def quote(challenge, url):
    target = challenge["resource"]["url"]
    u = urllib.parse.urlsplit(url)
    if challenge.get("x402Version") != 2 or target not in (url, u.path + ("?" + u.query if u.query else "")):
        raise ValueError("Unexpected x402 version or resource")
    for q in challenge["accepts"]:
        extra = q.get("extra") or {}
        if (q.get("scheme") == "exact" and q.get("network") == NETWORK
                and q.get("asset", "").lower() == USDC.lower()
                and extra.get("assetTransferMethod", "eip3009") == "eip3009"
                and extra.get("name", "USD Coin") == "USD Coin" and extra.get("version", "2") == "2"
                and re.fullmatch(r"0x[0-9a-fA-F]{40}", q["payTo"]) and int(q["payTo"], 16)
                and re.fullmatch("[1-9][0-9]{0,17}", q["amount"])
                and type(q["maxTimeoutSeconds"]) is int and 0 < q["maxTimeoutSeconds"] <= 3600):
            return q
    raise ValueError("No supported Base USDC exact quote")


def typed(auth):
    fields = [("from", "address"), ("to", "address"), ("value", "uint256"),
              ("validAfter", "uint256"), ("validBefore", "uint256"), ("nonce", "bytes32")]
    domain = {"name": "USD Coin", "version": "2", "chainId": 8453, "verifyingContract": USDC}
    return dict(domain_data=domain,
                message_types={"TransferWithAuthorization": [{"name": n, "type": t} for n, t in fields]},
                message_data=auth)


def sign(account, challenge, q, nonce=None):
    now = int(time.time())
    auth = {"from": account.address, "to": q["payTo"], "value": q["amount"],
            "validAfter": str(now - 60), "validBefore": str(now + q["maxTimeoutSeconds"]),
            "nonce": nonce or "0x" + secrets.token_hex(32)}
    from .safe import Safe
    signature = (account.authorize(auth) if isinstance(account,Safe)
                 else "0x"+account.sign_typed_data(**typed(auth)).signature.hex())
    payload = {"signature":signature, "authorization": auth}
    return base64.b64encode(json.dumps(dict(x402Version=2, resource=challenge["resource"],
                                             accepted=q, payload=payload)).encode()).decode()


def read_response(resp, body):
    if "event-stream" in resp.headers.get("Content-Type", ""):
        for _ in range(128):
            line = resp.readline(262145)
            if not line:
                break
            if line.startswith(b"data:"):
                msg = json.loads(line[5:])
                if msg.get("id") == body.get("id") and "method" not in msg:
                    return msg
        raise ValueError("No MCP result")
    data = resp.read(2_000_001)
    if len(data) > 2_000_000:
        raise ValueError("Response too large")
    return json.loads(data) if data else {}


def post(store, job, agent, spec, body, headers=None, timeout=60):
    url = spec["url"]
    u = urllib.parse.urlsplit(url)
    if u.username or u.password or u.fragment or not u.hostname or not (
            u.scheme == "https" or u.scheme == "http" and u.hostname in {"127.0.0.1", "::1", "localhost"}):
        raise ValueError("HTTPS or loopback required")
    data = json.dumps(body).encode()
    h = {"Content-Type": "application/json", **(headers or {})}
    if spec.get("key_env"):
        h["Authorization"] = "Bearer " + os.environ[spec["key_env"]]
    if spec.get("loopback"):
        if u.hostname not in ("127.0.0.1","::1") or spec.get("x402") or spec.get("key_env"):
            raise ValueError("Local inference needs an uncredentialed loopback endpoint")
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}), Direct)
    else:
        client = urllib.request.build_opener(Direct)

    def send():
        with store.db(True) as db:
            store.check(db, job, count=True)
        return client.open(urllib.request.Request(url, data, h), timeout=timeout)

    try:
        resp = send()
    except urllib.error.HTTPError as exc:
        with exc:
            if exc.code != 402 or not spec.get("x402"):
                raise
            challenge = decode(exc.headers.get("Payment-Required", ""))
        target = url
        if url.startswith("https://mail.paymentrequired.com/v1/"):
            args = dict(body)
            op = u.path.split("/")[-1]
            if op=="read_inbox":
                args.setdefault("limit",20)
            if op=="send_email":
                args["text"],args["subject"] = args["text"].strip(),args["subject"].strip()
            doc = json.dumps({"args":args,"tool":op},sort_keys=True,separators=(",",":"),ensure_ascii=False)
            target += "?request=" + hashlib.sha256(doc.encode()).hexdigest()
        try:
            q = quote(challenge, target)
            bound_nonce = challenge.get("extensions", {}).get("pr-bound-nonce")
        except (KeyError, TypeError, AttributeError) as err:
            raise ValueError("Malformed payment challenge") from err
        if spec.get("external") and (q["amount"]!=spec["price"] or q["payTo"].lower()!=spec["payee"].lower()):
            raise ValueError("Directory price or payee changed. Rediscover before payment.")
        nonce = None
        if bound_nonce:
            h["X-PR-Salt"] = salt = secrets.token_hex(16)
            nonce = "0x" + hashlib.sha256(b"pr-v1\n" + url.encode() + b"\n" + data + b"\n" + salt.encode()).hexdigest()
        account = wallet(store.home, "cea")
        if spec.get("check_balance") and balance(account.address) < int(q["amount"]):
            raise ValueError("Insufficient Base USDC for Auto")
        key = secrets.token_hex(16)
        scope = "cea"
        store.reserve(job, agent, scope, key, int(q["amount"]), q["payTo"],
                      require_clear=spec.get("check_balance", False))
        try:
            h["Payment-Signature"] = sign(account, challenge, q, nonce)
        except Exception:
            store.settle(key)
            raise
        # Once a signature might have left this process, retain the reservation even on timeout.
        try:
            resp = send()
        except Exception as exc:
            raise RuntimeError(f"Check payment {key} before resuming") from exc
        with resp:
            try:
                result = decode(resp.headers.get("Payment-Response", ""))
            except ValueError as err:
                raise RuntimeError(f"Unconfirmed payment {key}") from err
            tx = result.get("transaction") if isinstance(result, dict) else None
            if (not isinstance(tx, str) or not re.fullmatch(r"0x[0-9a-fA-F]{64}", tx)
                    or not int(tx, 16) or result.get("success") is not True or result.get("network") != NETWORK
                    or str(result.get("payer", account.address)).lower() != account.address.lower()):
                raise RuntimeError(f"Unconfirmed payment {key}")
            store.settle(key, tx)
            return read_response(resp, body), resp.headers
    with resp:
        return read_response(resp, body), resp.headers
