import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startUnixSocketServer, unixRpc } from "../src/cli.mjs";

test("slim daemon keeps CLI routes and rejects removed web, wallet, and image APIs", async () => {
  const root = await mkdtemp(join(tmpdir(), "swarm-slim-"));
  const sockPath = join(root, "swarm.sock");
  const { daemon, server } = await startUnixSocketServer({
    sockPath,
    dataDir: join(root, "data"),
    workspaceDir: join(root, "workspace"),
  });
  try {
    assert.equal((await unixRpc(sockPath, "GET", "/healthz")).ok, true);
    assert.equal(daemon.x402, undefined);
    assert.equal(daemon.getWalletStatus, undefined);
    assert.equal(daemon.listHooks().some((hook) => hook.id === "x402-spend-guard"), false);

    for (const [method, path] of [
      ["GET", "/wallet"],
      ["POST", "/wallet-connect"],
      ["GET", "/x402-tools"],
      ["POST", "/x402-tools"],
      ["POST", "/x402-tool-toggle"],
      ["POST", "/x402-tool-delete"],
    ]) {
      assert.deepEqual(await unixRpc(sockPath, method, path, {}), { error: "not_found" });
    }

    const image = await unixRpc(sockPath, "POST", "/chat", {
      text: "look at this",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    });
    assert.deepEqual(image, { error: "images are not supported" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
});
