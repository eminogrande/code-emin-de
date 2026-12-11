import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const init = readFileSync(new URL("../scripts/init.sh", import.meta.url), "utf8");
const smoke = readFileSync(new URL("../test/smoke.sh", import.meta.url), "utf8");
const provider = "/Users/eminmahrt/Developer/nuri-passkey-prf-smartcard/dist/nuri-pcsc-sk-provider.so";
const retired = /(?:yubikey5c|pi-durable-local-ed25519|hetzner_(?:key|rsa_key|short_key|ubuntu_ed25519|ubuntu_key)|github_signing_ed25519)/;

test("SSH setup and smoke stay Nuri-card-only with no file-key fallback", () => {
  assert.equal((init.match(/\.pub/g) || []).length, 3);
  assert.match(init, /id_nuri_card_57274221\.pub/);
  assert.match(init, /id_nuri_pcsc_sk_backup\.pub/);
  assert.match(init, /id_nuri_pcsc_sk_v2\.pub/);
  assert.match(smoke, /id_nuri_pcsc_sk_backup/);
  assert.match(smoke, /IdentityAgent=none/);
  assert.match(smoke, /IdentitiesOnly=yes/);
  assert.match(smoke, /NURI_PCSC_PROTOCOL=T0/);
  assert.match(smoke, /Caveman ADHD/);
  assert.ok(smoke.includes(provider));
  assert.doesNotMatch(`${init}\n${smoke}`, retired);
});
