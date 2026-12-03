#!/usr/bin/env node
// RaC -> OSCAL catalog export. Zero deps (node: built-ins only), zero network.
//   node tools/oscal.mjs           write exports/oscal/<profile>.catalog.json
//   node tools/oscal.mjs --check   regenerate in memory; exit 1 if a committed
//                                  export differs (or is missing / stray)
//
// STRUCTURAL export only. It re-shapes content already in the public profile
// files (profiles/<id>/v1.md section 2.2 manifest + profiles/citations.json)
// into an OSCAL catalog. It invents no control text and makes no conformance
// claim; semantic conformance needs the private oracle (conformance/assertions.md).
//
// Deterministic: UUIDv5 from obligation/citation ids, fixed key order, and
// metadata.last-modified derived from profile data, never the wall clock.
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = "exports/oscal";

export const OSCAL_VERSION = "1.1.3";
const NS = "https://github.com/dekimuhq/regulation-as-code/ns/oscal";
const REPO = "https://github.com/dekimuhq/regulation-as-code";
const LICENSE_URL = "https://creativecommons.org/publicdomain/zero/1.0/";
// Fixed namespace for every UUIDv5 this tool mints: the RFC 4122 v5 of the DNS
// namespace over the repo URL. Hardcoded so it can never drift.
const UUID_NS = "c120ee55-98df-5140-b539-cf95423da834";

// ── UUIDv5 (RFC 4122 §4.3) over node:crypto SHA-1 ───────────────────────────
// SHA-1 is not a security choice here: UUIDv5 is defined over SHA-1 (RFC 9562
// §5.5), and OSCAL's uuid datatype accepts only v4 or v5, so a SHA-256 v8 UUID
// would fail validation. These are stable identifiers, not integrity checks.
export function uuidv5(name, ns = UUID_NS) {
  const nsBytes = Buffer.from(ns.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(nsBytes).update(Buffer.from(name, "utf8")).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// ── Manifest extraction from profiles/<id>/v1.md section 2.2 ────────────────
// The manifest is a plain object literal inside a ```ts fence, evaluated in a
// fresh vm context after the TS type annotation is stripped. node:vm is NOT a
// security boundary: run this only on repo-controlled profiles (the same trust
// as running this script). The literal is serialised to a JSON string inside
// the context, under the timeout, so no context object, getter or method ever
// reaches host code. Not exported on purpose: never point it at untrusted input.
function extractManifest(profileMd) {
  const m = profileMd.match(/const\s+\w+\s*:\s*SourceManifest\s*=\s*(\{[\s\S]*?\n\});/);
  if (!m) return null;
  const json = runInNewContext(`JSON.stringify((${m[1]}))`, Object.create(null), { timeout: 1000 });
  if (typeof json !== "string") throw new Error("SourceManifest literal did not serialise to JSON");
  return JSON.parse(json);
}

// ── Human-readable rendering of predicates (a rendering of profile content) ─
const OPS = { eq: "=", ne: "!=", lt: "<", lte: "<=", gt: ">", gte: ">=", in: "in" };
const fmtVal = (v) => (Array.isArray(v) ? `[${v.join(", ")}]` : String(v));

export function renderCondition(c) {
  switch (c.kind) {
    case "always": return "always";
    case "fact": return `${c.fact} is true`;
    case "compare": return `${c.fact} ${OPS[c.op] ?? c.op} ${fmtVal(c.value)}`;
    case "all": return c.of.map(renderCondition).join(" and ");
    case "any": return `(${c.of.map(renderCondition).join(" or ")})`;
    case "not": return `not (${renderCondition(c.cond)})`;
    default: throw new Error(`unknown condition kind "${c.kind}"`);
  }
}

const renderWhere = (w) => {
  if (!w) return "";
  const parts = [];
  if (w.activeOnly) parts.push("activeOnly");
  if (w.eventType) parts.push(`eventType in [${w.eventType.join(", ")}]`);
  return parts.length ? ` where ${parts.join(", ")}` : "";
};

export function renderRequirement(r) {
  switch (r.kind) {
    case "exists": return `at least one ${r.family} receipt${renderWhere(r.where)}`;
    case "fresh": return `at least one ${r.family} receipt no older than ${r.maxAgeDays} days${renderWhere(r.where)}`;
    case "count": return `${r.family} receipt count ${OPS[r.op] ?? r.op} ${r.n}${renderWhere(r.where)}`;
    case "all": return r.of.map(renderRequirement).join(" and ");
    case "any": return `(${r.of.map(renderRequirement).join(" or ")})`;
    case "dependsOn": return `obligation ${r.obligationId} is satisfied`;
    default: throw new Error(`unknown requirement kind "${r.kind}"`);
  }
}

// Evidence leaves, in first-seen order, for props.
function leaves(r, acc = []) {
  if (r.of) r.of.forEach((x) => leaves(x, acc));
  else if (r.family) acc.push(r);
  return acc;
}
const uniq = (a) => [...new Set(a)];

// ── Grouping: one group per instrument, one sub-group per article ───────────
// Derived from the obligation's own `regulation` string, e.g.
//   "GDPR Art. 5(1)(b) — purpose limitation" -> instrument "GDPR", article "Art. 5"
//   "GDPR Arts. 15–22 — data subject rights" -> instrument "GDPR", article "Arts. 15–22"
export function splitRegulation(regulation) {
  const m = regulation.match(/^(.+?)\s+(Arts?\.\s*\d+(?:[–-]\d+)?)/);
  if (!m) return { instrument: regulation.split(/\s+—\s+/)[0], article: null };
  return { instrument: m[1], article: m[2] };
}
const slug = (s) => s.toLowerCase().replace(/[–-]/g, "-").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// ── Catalog builder ──────────────────────────────────────────────────────────
export function buildCatalog({ manifest, citations, doc, sourcePath }) {
  const profile = manifest.id;
  const cites = new Map();
  for (const e of citations.entries) if (e.doc === doc && e.pool === "PROFILE") cites.set(e.clauseId, e);

  // last-modified: the profile carries no timestamp, so take the latest
  // retrievedAt in its own citation rows (data in the repo, not the clock).
  const dates = [...cites.values()].map((e) => e.retrievedAt).filter(Boolean).sort();
  if (dates.length === 0) throw new Error(`${profile}: no citation retrievedAt to derive metadata.last-modified from`);
  const lastModified = `${dates[dates.length - 1]}T00:00:00Z`;

  const resources = [];
  const resourceFor = new Map();
  const control = (o) => {
    const fam = uniq(leaves(o.requires).map((l) => l.family));
    const props = [{ name: "obligation-id", ns: NS, value: o.id }];
    for (const f of fam) props.push({ name: "evidence-family", ns: NS, value: f });
    for (const l of leaves(o.requires)) {
      if (l.kind === "fresh") props.push({ name: "max-age-days", ns: NS, value: String(l.maxAgeDays), class: l.family });
      for (const et of l.where?.eventType ?? []) props.push({ name: "event-type", ns: NS, value: et, class: l.family });
    }
    const ctl = { id: o.id, title: o.regulation, props };
    const c = cites.get(o.id);
    if (c) {
      if (!resourceFor.has(c.clauseId)) {
        const rid = uuidv5(`citation:${doc}:${c.clauseId}`);
        resourceFor.set(c.clauseId, rid);
        const res = { uuid: rid, title: c.citation, description: c.materiality };
        res.props = [
          { name: "authority", ns: NS, value: c.authority },
          { name: "retrieved-at", ns: NS, value: c.retrievedAt },
        ];
        res.rlinks = [{ href: c.url }];
        resources.push(res);
      }
      ctl.links = [{ href: `#${resourceFor.get(c.clauseId)}`, rel: "reference" }];
    }
    ctl.parts = [
      {
        id: `${o.id}_smt`,
        name: "statement",
        prose: `Applies when: ${renderCondition(o.appliesWhen)}. Satisfied when: ${renderRequirement(o.requires)}.`,
      },
    ];
    if (o.remediation) ctl.parts.push({ id: `${o.id}_gdn`, name: "guidance", prose: o.remediation });
    return ctl;
  };

  // Group in profile author order.
  const instruments = new Map();
  for (const o of manifest.obligations) {
    const { instrument, article } = splitRegulation(o.regulation);
    if (!instruments.has(instrument)) instruments.set(instrument, new Map());
    const arts = instruments.get(instrument);
    const key = article ?? "";
    if (!arts.has(key)) arts.set(key, []);
    arts.get(key).push(control(o));
  }
  const groups = [];
  for (const [instrument, arts] of instruments) {
    const g = { id: slug(instrument), title: instrument };
    const subs = [];
    const loose = [];
    for (const [article, ctls] of arts) {
      if (article === "") loose.push(...ctls);
      else subs.push({ id: `${g.id}-${slug(article)}`, title: `${instrument} ${article}`, controls: ctls });
    }
    if (loose.length) g.controls = loose;
    if (subs.length) g.groups = subs;
    groups.push(g);
  }

  const catalog = {
    uuid: "", // per-instance, set below from the content
    metadata: {
      title: `Regulation-as-Code profile "${profile}" — obligations`,
      "last-modified": lastModified,
      version: manifest.version,
      "oscal-version": OSCAL_VERSION,
      // Stable identity across revisions; the root uuid identifies this instance.
      "document-ids": [{ scheme: `${NS}/profile`, identifier: profile }],
      props: [
        { name: "profile-id", ns: NS, value: profile },
        { name: "profile-version", ns: NS, value: manifest.version },
        { name: "at-risk-window-days", ns: NS, value: String(manifest.atRiskWindowDays) },
      ],
      links: [
        { href: `${REPO}/blob/main/${sourcePath}`, rel: "source" },
        { href: LICENSE_URL, rel: "license" },
      ],
      remarks:
        "Structural export of a Regulation-as-Code profile; it is not a conformance claim of any kind. " +
        "One control per obligation. The statement part renders the obligation's applicability and requirement predicates; " +
        "the guidance part is the profile's remediation text, verbatim. Generated by tools/oscal.mjs from the public profile files only. " +
        "Licence: inherits the profile's licence, CC0 1.0 (public domain dedication), " + LICENSE_URL + ".",
    },
    groups,
  };
  if (resources.length) catalog["back-matter"] = { resources };
  // Root uuid = this instance: UUIDv5 over the profile id + SHA-256 of the
  // content (uuid blank), so it changes exactly when the content changes and
  // stays reproducible. Stable identity is metadata.document-ids.
  const digest = createHash("sha256").update(JSON.stringify({ catalog })).digest("hex");
  catalog.uuid = uuidv5(`catalog:${profile}:${digest}`);
  return { catalog };
}

export const serialize = (obj) => JSON.stringify(obj, null, 2) + "\n";

// ── Driver ───────────────────────────────────────────────────────────────────
async function generate() {
  const citations = JSON.parse(await readFile(join(ROOT, "profiles/citations.json"), "utf8"));
  const out = new Map();
  const dirs = (await readdir(join(ROOT, "profiles"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const d of dirs) {
    const sourcePath = `profiles/${d}/v1.md`;
    let md;
    try { md = await readFile(join(ROOT, sourcePath), "utf8"); } catch { continue; }
    const manifest = extractManifest(md);
    if (!manifest) throw new Error(`${sourcePath}: no "const X: SourceManifest = {...};" literal found`);
    if (manifest.id !== d) throw new Error(`${sourcePath}: manifest id "${manifest.id}" must equal its directory name "${d}"`);
    const cat = buildCatalog({ manifest, citations, doc: `${manifest.id}-v1`, sourcePath });
    out.set(`${OUT_DIR}/${manifest.id}.catalog.json`, serialize(cat));
  }
  return out;
}

async function main() {
  const check = process.argv.includes("--check");
  const out = await generate();
  if (!check) {
    await mkdir(join(ROOT, OUT_DIR), { recursive: true });
    for (const [path, text] of out) { await writeFile(join(ROOT, path), text); console.log(`[rac-oscal] wrote ${path} (${text.length} bytes)`); }
    return;
  }
  const bad = [];
  for (const [path, text] of out) {
    let cur = null;
    try { cur = await readFile(join(ROOT, path), "utf8"); } catch { /* missing */ }
    if (cur === null) bad.push(`${path}: missing — run node tools/oscal.mjs`);
    else if (cur !== text) bad.push(`${path}: differs from the profile — run node tools/oscal.mjs and commit`);
  }
  let existing = [];
  try { existing = (await readdir(join(ROOT, OUT_DIR))).filter((f) => f.endsWith(".json")); } catch { /* none */ }
  for (const f of existing) if (!out.has(`${OUT_DIR}/${f}`)) bad.push(`${OUT_DIR}/${f}: no profile generates this file`);
  console.log(`[rac-oscal] --check ${out.size} export(s), ${bad.length} drifted`);
  for (const b of bad) console.error(`  ✗ ${b}`);
  if (bad.length) { console.error("\nFAIL"); process.exit(1); }
  console.log("PASS");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
