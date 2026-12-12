"""Local terminal pairing. The device code must come from this terminal."""
import base64
import hashlib
import json
import os
import re
from getpass import getpass


def ephemeral():
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    private = ec.generate_private_key(ec.SECP256R1())
    pub = private.public_key().public_bytes(Encoding.X962,PublicFormat.UncompressedPoint)
    return private, base64.b64encode(pub).decode()


def unlock(private, reply, name=""):
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from eth_account import Account
    if len(reply)>1024 or not reply.startswith("pr2."):
        raise ValueError("Expected a PaymentRequired Safe v2 response")
    binding, payload = reply.rsplit(".",1)
    _, alias, safe, device, cosigner = binding.split(".")
    registration(alias)
    if (not alias or (name and alias!=name.strip().lower()) or len({safe,device,cosigner})!=3
            or not all(re.fullmatch(r"0x[0-9a-f]{40}",x) and int(x,16)>1 for x in (safe,device,cosigner))):
        raise ValueError("Incorrect name or Safe")
    raw = base64.b64decode(payload,validate=True)
    if len(raw)!=125:
        raise ValueError("Incorrect response length")
    pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(),raw[:65])
    salt = hashlib.sha256(b"paymentrequired.com|webauthn-prf|v1").digest()
    aes = HKDF(hashes.SHA256(),32,salt,b"paymentrequired.com/pi/v2").derive(private.exchange(ec.ECDH(),pub))
    key = AESGCM(aes).decrypt(raw[65:77],raw[77:],binding.encode())
    if Account.from_key(key).address.lower()!=device:
        raise ValueError("Wrong wallet")
    return json.dumps(dict(version=2,name=alias,address=safe,device=device,cosigner=cosigner,key=key.hex())).encode()


def registration(name=""):
    url = "https://wallet.paymentrequired.com/register"
    name = name.strip().lower()
    if not name:
        return url
    if not re.fullmatch("[a-z][a-z0-9-]{1,29}[a-z0-9]",name) or "--" in name:
        raise ValueError("Use 3–31 letters, digits or internal hyphens. Start with a letter.")
    return url + "?name=" + name


def pair(home, name=""):
    root = home / "wallets"
    root.mkdir(exist_ok=True,mode=0o700)
    path = root / "cea"
    if path.exists():
        raise ValueError("Existing wallet. Choose a fresh EMIN_HOME to pair another.")
    private, code = ephemeral()
    print("Open", registration(name), "→ Connect my own Pi")
    print("Paste this device code there, then choose Enable Pi co-signing.",code,sep="\n")
    reply = getpass("Encrypted response: ").strip()
    key = unlock(private,reply,name)
    with open(path,"xb",opener=lambda p,f:os.open(p,f,0o600)) as out:
        out.write(key)
    print("Paired Base Safe. Verify activation before funding.",json.loads(key)["address"])
