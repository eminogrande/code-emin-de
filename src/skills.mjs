/**
 * skills.mjs — tiny, dependency-free markdown "playbook" store (<dataDir>/skills/<slug>.md).
 *
 * Zero-bloat: agents only see a 1-line-per-skill pointer index (or nothing at all when no
 * skills exist) and pull a body on demand via the `load_skill` tool. Sessions/workers can pin
 * skills explicitly; only pinned bodies are injected.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_SKILL_NAME = 80;
export const MAX_SKILL_DESCRIPTION = 180;
export const MAX_SKILL_BODY = 12_000;
export const MAX_SKILL_IDS = 10;

export function skillSlugify(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

/** Normalize/dedupe an explicit skill id list (max 10, invalid entries dropped). */
export function normalizeSkillIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const slug = v.trim().toLowerCase();
    if (!SKILL_SLUG_RE.test(slug) || out.includes(slug)) continue;
    out.push(slug);
    if (out.length >= MAX_SKILL_IDS) break;
  }
  return out;
}

/** Validate/normalize raw skill input. Throws with a user-facing message on violation. */
export function validateSkillInput(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new Error("name is required");
  if (name.length > MAX_SKILL_NAME) throw new Error(`name must be at most ${MAX_SKILL_NAME} characters`);
  const description = typeof input.description === "string" ? input.description.replace(/\s+/g, " ").trim() : "";
  if (description.length > MAX_SKILL_DESCRIPTION) {
    throw new Error(`description must be at most ${MAX_SKILL_DESCRIPTION} characters`);
  }
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!body) throw new Error("body is required");
  if (body.length > MAX_SKILL_BODY) throw new Error(`body must be at most ${MAX_SKILL_BODY} characters`);
  let slug;
  if (input.slug === undefined || input.slug === null || input.slug === "") {
    slug = skillSlugify(name);
    if (!SKILL_SLUG_RE.test(slug)) throw new Error("could not derive a valid slug from name");
  } else {
    slug = String(input.slug).trim().toLowerCase();
    if (!SKILL_SLUG_RE.test(slug)) throw new Error(`invalid slug: ${slug}`);
  }
  return { slug, name, description, body };
}

function quote(v) {
  return JSON.stringify(String(v ?? ""));
}

function unquote(v) {
  const s = v.trim();
  if (s.startsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

export function serializeSkill(skill) {
  return [
    "---",
    `name: ${quote(skill.name)}`,
    `description: ${quote(skill.description || "")}`,
    `updatedAt: ${quote(skill.updatedAt)}`,
    "---",
    "",
    skill.body,
    "",
  ].join("\n");
}

export function parseSkill(raw, fallbackSlug = "") {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  const meta = { name: "", description: "", updatedAt: "" };
  let body = text;
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (m) {
    body = m[2] || "";
    for (const line of m[1].split("\n")) {
      const kv = line.match(/^([A-Za-z]+):\s*(.*)$/);
      if (!kv) continue;
      if (kv[1] in meta) meta[kv[1]] = unquote(kv[2]);
    }
  }
  return {
    slug: fallbackSlug,
    name: meta.name || fallbackSlug,
    description: meta.description || "",
    body: body.trim(),
    updatedAt: meta.updatedAt || "",
  };
}

/** 1-line-per-skill pointer index; `""` when there are no skills (zero prompt bytes). */
export function formatSkillIndex(skills, { maxSkills = 20, maxChars = 1200 } = {}) {
  const list = (Array.isArray(skills) ? skills : []).filter((s) => s && SKILL_SLUG_RE.test(String(s.slug || "")));
  if (!list.length) return "";
  const header = "\n\n--- AVAILABLE SKILLS (call `load_skill(slug)` only when needed; never load unrelated skills) ---";
  const lines = [];
  for (const s of list.slice(0, Math.max(1, maxSkills))) {
    const desc = String(s.description || "").replace(/\s+/g, " ").trim();
    lines.push(desc ? `- ${s.slug}: ${desc}` : `- ${s.slug}`);
  }
  let block = `${header}\n${lines.join("\n")}`;
  if (block.length > maxChars) block = `${block.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  return block;
}

/** Full markdown bodies of ONLY the pinned skills. `""` when nothing is pinned/resolvable. */
export function formatPinnedSkills(skills, skillIds, { maxChars = 16_000 } = {}) {
  const ids = normalizeSkillIds(skillIds);
  if (!ids.length) return "";
  const bySlug = new Map((Array.isArray(skills) ? skills : []).map((s) => [String(s?.slug || ""), s]));
  const parts = [];
  for (const id of ids) {
    const s = bySlug.get(id);
    if (!s) continue;
    parts.push(`### ${String(s.name || id).trim()} (${id})\n${String(s.body || "").trim()}`);
  }
  if (!parts.length) return "";
  let block = `\n\n--- PINNED SKILLS ---\n${parts.join("\n\n")}`;
  if (block.length > maxChars) block = `${block.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  return block;
}

function sortSkills(list) {
  return list.sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug) || a.slug.localeCompare(b.slug));
}

export function createSkillStore({ skillsDir }) {
  if (!skillsDir) throw new Error("createSkillStore requires skillsDir");
  const pathFor = (slug) => {
    if (!SKILL_SLUG_RE.test(String(slug || ""))) throw new Error(`invalid slug: ${slug}`);
    return join(skillsDir, `${slug}.md`);
  };

  async function readOne(slug) {
    try {
      const raw = await readFile(pathFor(slug), "utf8");
      return parseSkill(raw, slug);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }

  return {
    async list() {
      let names = [];
      try {
        names = await readdir(skillsDir);
      } catch (err) {
        if (err?.code === "ENOENT") return [];
        throw err;
      }
      const out = [];
      for (const file of names) {
        if (!file.endsWith(".md")) continue;
        const slug = file.slice(0, -3);
        if (!SKILL_SLUG_RE.test(slug)) continue;
        const skill = await readOne(slug);
        if (skill) out.push(skill);
      }
      return sortSkills(out);
    },

    get(slug) {
      if (!SKILL_SLUG_RE.test(String(slug || ""))) return Promise.resolve(null);
      return readOne(String(slug));
    },

    async save(raw) {
      const input = validateSkillInput(raw);
      await mkdir(skillsDir, { recursive: true });
      const skill = { ...input, updatedAt: new Date().toISOString() };
      const target = pathFor(input.slug);
      const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      await writeFile(tmp, serializeSkill(skill), "utf8");
      await rename(tmp, target);
      return skill;
    },

    async remove(slug) {
      const clean = String(slug || "").trim().toLowerCase();
      const target = pathFor(clean);
      const existing = await readOne(clean);
      if (!existing) throw new Error(`Unknown skill: ${clean}`);
      await rm(target, { force: true });
      return { ok: true, slug: clean };
    },
  };
}
