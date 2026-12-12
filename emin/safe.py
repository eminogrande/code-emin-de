"""A single Safe signer. The counterparty only receives an off-chain proof and the authorization."""
import json
import urllib.request
from eth_account import Account
from eth_account.messages import encode_defunct, encode_typed_data
from eth_utils import keccak, to_checksum_address
from .pay import typed, Direct

COSIGN = "https://wallet.paymentrequired.com/passkey/cosign"


def request_signature(body):
    req = urllib.request.Request(COSIGN,json.dumps(body).encode(),{"Content-Type":"application/json"})
    with urllib.request.build_opener(Direct).open(req,timeout=8) as resp:
        return json.loads(resp.read(2048))["signature"]


class Safe:
    def __init__(self, record):
        self.device = Account.from_key(record["key"])
        self.address = to_checksum_address(record["address"])
        self.cosigner = to_checksum_address(record["cosigner"])
        if (record.get("version")!=2 or self.device.address.lower()!=record["device"]
                or len({self.cosigner,self.address,self.device.address})!=3):
            raise ValueError("Invalid device binding")

    def authorize(self, auth):
        if auth["from"]!=self.address:
            raise ValueError("Wrong payer")
        token = encode_typed_data(**typed(auth))
        inner = keccak(b"\x19"+token.version+token.header+token.body)
        message = encode_typed_data(domain_data={"chainId":8453,"verifyingContract":self.address},
            message_types={"SafeMessage":[{"name":"message","type":"bytes"}]},
            message_data={"message":inner})
        digest = keccak(b"\x19"+message.version+message.header+message.body)
        proof = self.device.sign_message(encode_defunct(text="wallet.paymentrequired.com/cosign/v2/"+digest.hex()))
        remote = request_signature({"authorization":auth,"proof":"0x"+proof.signature.hex()})
        if (not isinstance(remote,str) or not remote.startswith("0x") or len(remote)!=132
                or remote[-2:] not in ("1b","1c") or Account.recover_message(message,signature=remote)!=self.cosigner):
            raise ValueError("Incorrect Safe co-signature")
        signatures = {self.device.address.lower():self.device.sign_message(message).signature.hex(),
                      self.cosigner.lower():remote[2:]}
        return "0x"+"".join(signatures[k] for k in sorted(signatures))
