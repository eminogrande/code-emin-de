// Regression: repeated image turns must not replay old base64 forever (upstream "413: Request too large").
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openSwarmDaemon } from "../src/daemon.mjs";
import { imageId } from "../src/image-util.mjs";

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
  "base64",
);
const DATA = PNG_1x1.toString("base64");
const img = { mimeType: "image/png", data: DATA };
const images = (message) =>
  (Array.isArray(message.content) ? message.content : []).filter((b) => b?.type === "image");
const countImages = (context) => context.messages.reduce((n, m) => n + images(m).length, 0);
const textOf = (context) =>
  context.messages
    .map((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : String(m.content)))
    .join("\n");

async function boot() {
  const root = await mkdtemp(join(tmpdir(), "swarm-img-prune-"));
  const contexts = [];
  const seen = (context) => {
    contexts.push(structuredClone({ messages: context.messages }));
    return fauxAssistantMessage([fauxText("ok")]);
  };
  const faux = fauxProvider({
    provider: "fauxvision",
    models: [{ id: "vision-1", input: ["text", "image"] }],
  });
  faux.appendResponses([seen, seen, seen, seen]);
  const models = createModels();
  models.setProvider(faux.provider);
  const ref = { provider: "fauxvision", modelId: "vision-1" };
  const daemon = await openSwarmDaemon({
    dataDir: join(root, "data"),
    workspaceDir: join(root, "workspace"),
    models,
    roleModels: Object.fromEntries(
      ["lead", "planner", "coder", "coderFast", "reviewer", "reviewerDeep", "support", "social", "watcher", "btw"].map((k) => [k, ref]),
    ),
  });
  return { root, daemon, contexts };
}

test("only the current turn's image bytes reach the provider", async () => {
  const { root, daemon, contexts } = await boot();
  try {
    const first = await daemon.chat("turn one", { images: [img, img, img] });
    assert.ok(!first.error, first.error);
    assert.equal(countImages(contexts[0]), 3, "first turn sends its images");

    const second = await daemon.chat("turn two", { images: [img] });
    assert.ok(!second.error, second.error);
    assert.equal(countImages(contexts[1]), 1, "only the new image is replayed");
    assert.match(textOf(contexts[1]), /turn one/, "old text history survives");

    const third = await daemon.chat("turn three");
    assert.ok(!third.error, third.error);
    assert.equal(countImages(contexts[2]), 0, "no stale base64 once the turn has none");
    const text = textOf(contexts[2]);
    assert.match(text, /turn one/);
    assert.match(text, /turn two/);
    assert.match(text, /omitted from history/, "pruned turn keeps a marker");

    // Replaying stays bounded: a 4th image turn is still exactly one image.
    const fourth = await daemon.chat("turn four", { images: [img] });
    assert.ok(!fourth.error, fourth.error);
    assert.equal(countImages(contexts[3]), 1);
  } finally {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("pruned history still shows image ids in the transcript and keeps UI text", async () => {
  const { root, daemon } = await boot();
  try {
    await daemon.chat("kept text", { images: [img] });
    await daemon.chat("later turn");
    const entries = await daemon.readTranscript(1, 20);
    const user = entries.find((e) => e.role === "user" && /kept text/.test(e.text || ""));
    assert.ok(user, "old user turn still listed");
    assert.deepEqual(user.images, [imageId(PNG_1x1)]);
    assert.match(user.text, /kept text/);
    const prunes = entries.filter((e) => e.kind === "swarm.image_prune");
    assert.ok(prunes.length >= 1, "prune edits are recorded");
  } finally {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
});
