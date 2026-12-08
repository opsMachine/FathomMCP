/**
 * add-external — add a call that did not come through this vault's Fathom
 * account (another person's recorder, a pasted transcript, a recap email).
 *
 *   npm run add:external -- <spec.json> [--no-index] [--dry-run]
 *
 * The spec is a small JSON file written by whoever is doing the import:
 *
 *   {
 *     "title": "Call title",
 *     "start": "2026-12-08T17:15:00Z",
 *     "end": "2026-12-08T17:41:00Z",
 *     "invitees": [{ "name": "Jane Doe", "email": "jane@example.com" }],
 *     "recorded_by": { "name": "Jane Doe", "email": "jane@example.com" },
 *     "source": "fathom recap email, recorded in someone else's account",
 *     "source_url": "https://…",            // where the original lives
 *     "note": "summary only",               // optional
 *     "summary_file": "summary.md",         // or "summary_md": "…"
 *     "transcript_file": "transcript.txt"   // optional
 *   }
 *
 * Relative file paths resolve against the spec's directory.
 *
 * What it does:
 *   1. Assigns a synthetic id 99MMDDNNN (next free NNN for that date).
 *   2. Writes data/raw/<id>.json in the shape transform expects.
 *   3. Appends a recovery pointer to config/external-sources.yml.
 *   4. Runs transform, then embed (skip both with --no-index).
 *
 * Transcript text: each line is either
 *   "[00:01:23] Name: text", "00:01:23 Name: text", "Name: text"
 * or a header "0:00 - Name" followed by that speaker's lines.
 * Speakers are matched to invitees by full name, then first name.
 */
import "dotenv/config"; // must run before ./lib/paths.js reads FATHOM_DATA_ROOT
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { CONFIG_DIR, RAW_DIR } from "./lib/paths.js";

interface Person { name: string; email: string }
interface Spec {
  title: string;
  start: string;
  end: string;
  invitees: Person[];
  recorded_by: Person;
  source: string;
  source_url: string;
  note?: string;
  summary_md?: string;
  summary_file?: string;
  transcript_file?: string;
}

const EXTERNAL_SOURCES = join(CONFIG_DIR, "external-sources.yml");

function fail(msg: string): never {
  console.error(`add-external: ${msg}`);
  process.exit(1);
}

function validate(spec: Spec): void {
  for (const k of ["title", "start", "end", "source", "source_url"] as const) {
    if (!spec[k] || typeof spec[k] !== "string") fail(`spec.${k} is required`);
  }
  for (const k of ["start", "end"] as const) {
    if (Number.isNaN(Date.parse(spec[k]))) fail(`spec.${k} is not an ISO date: ${spec[k]}`);
  }
  if (!Array.isArray(spec.invitees) || spec.invitees.length === 0) fail("spec.invitees needs at least one person");
  for (const p of [...spec.invitees, spec.recorded_by]) {
    if (!p?.name || !p?.email || !p.email.includes("@")) {
      fail(`every invitee and recorded_by needs a name and an email (got ${JSON.stringify(p)})`);
    }
  }
  if (!spec.summary_md && !spec.summary_file && !spec.transcript_file) {
    fail("give at least one of summary_md, summary_file or transcript_file");
  }
}

function readRel(base: string, p: string): string {
  const full = isAbsolute(p) ? p : resolve(base, p);
  if (!existsSync(full)) fail(`file not found: ${full}`);
  return readFileSync(full, "utf-8");
}

/** 99MMDDNNN, next free NNN among existing raw files. */
export function nextId(startIso: string, existing: Set<number>): number {
  const d = new Date(startIso);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  for (let n = 1; n <= 999; n++) {
    const id = Number(`99${mm}${dd}${String(n).padStart(3, "0")}`);
    if (!existing.has(id)) return id;
  }
  fail(`no free id left for ${mm}-${dd}`);
}

function normTs(ts: string): string {
  const parts = ts.split(":").map((p) => p.padStart(2, "0"));
  while (parts.length < 3) parts.unshift("00");
  return parts.join(":");
}

export function matchSpeaker(name: string, invitees: Person[]): string | null {
  const n = name.trim().toLowerCase();
  const full = invitees.find((p) => p.name.toLowerCase() === n);
  if (full) return full.email;
  const first = n.split(/\s+/)[0];
  const byFirst = invitees.filter((p) => p.name.toLowerCase().split(/\s+/)[0] === first);
  return byFirst.length === 1 ? byFirst[0].email : null;
}

export function parseTranscript(text: string, invitees: Person[]) {
  const items: { speaker: { display_name: string; matched_calendar_invitee_email: string | null }; text: string; timestamp: string }[] = [];
  const inline = /^\s*\[?(\d{1,2}:\d{2}(?::\d{2})?)?\]?\s*([^:\[\]]{1,60}?):\s+(.+)$/;
  const header = /^\s*(\d{1,2}:\d{2}(?::\d{2})?)\s+-\s+(.{1,60}?)\s*$/;
  let current: { name: string; ts: string } | null = null;
  let lastTs = "00:00:00";

  const push = (name: string, body: string, ts: string) => {
    const prev = items[items.length - 1];
    if (prev && prev.speaker.display_name === name && prev.timestamp === ts) {
      prev.text += " " + body;
      return;
    }
    items.push({ speaker: { display_name: name, matched_calendar_invitee_email: matchSpeaker(name, invitees) }, text: body, timestamp: ts });
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const h = line.match(header);
    if (h) {
      lastTs = normTs(h[1]);
      current = { name: h[2].replace(/\s*\(.*\)$/, ""), ts: lastTs };
      continue;
    }
    const m = line.match(inline);
    if (m && (!current || matchSpeaker(m[2], invitees))) {
      if (m[1]) lastTs = normTs(m[1]);
      current = null;
      push(m[2].trim(), m[3].trim(), lastTs);
      continue;
    }
    if (current) push(current.name, line, current.ts);
    else if (items.length) items[items.length - 1].text += " " + line;
  }
  return items;
}

function yamlStr(s: string): string {
  return /^[\w .,:/()'-]+$/.test(s) && !s.includes(": ") ? s : JSON.stringify(s);
}

function main(): void {
  const args = process.argv.slice(2);
  const specPath = args.find((a) => !a.startsWith("--"));
  const noIndex = args.includes("--no-index");
  const dryRun = args.includes("--dry-run");
  if (!process.env.FATHOM_DATA_ROOT?.trim()) {
    fail("FATHOM_DATA_ROOT is not set; refusing to write call data into the code repo");
  }
  if (!specPath) fail("usage: npm run add:external -- <spec.json> [--no-index] [--dry-run]");

  const base = dirname(resolve(specPath));
  const spec: Spec = JSON.parse(readRel(process.cwd(), specPath));
  validate(spec);

  const rawFiles = existsSync(RAW_DIR) ? readdirSync(RAW_DIR).filter((f) => f.endsWith(".json")) : [];
  const existingIds = new Set(rawFiles.map((f) => Number(f.replace(".json", ""))));

  // Refuse a second import of the same original.
  for (const f of rawFiles.filter((f) => f.startsWith("99"))) {
    const m = JSON.parse(readFileSync(join(RAW_DIR, f), "utf-8"));
    if (m._source_url === spec.source_url) fail(`already imported as ${f.replace(".json", "")} (same source_url)`);
  }

  const id = nextId(spec.start, existingIds);
  const summary = spec.summary_md ?? (spec.summary_file ? readRel(base, spec.summary_file) : null);
  const transcript = spec.transcript_file ? parseTranscript(readRel(base, spec.transcript_file), spec.invitees) : [];
  if (spec.transcript_file && transcript.length === 0) fail("transcript_file parsed to zero segments; check its format");

  const unmatched = [...new Set(transcript.filter((t) => !t.speaker.matched_calendar_invitee_email).map((t) => t.speaker.display_name))];
  const domains = new Set(spec.invitees.map((p) => p.email.split("@")[1].toLowerCase()));
  const rbDomain = spec.recorded_by.email.split("@")[1].toLowerCase();

  const meeting = {
    title: spec.title,
    meeting_title: spec.title,
    url: `local://manual-import/${id}`,
    created_at: spec.start,
    scheduled_start_time: spec.start,
    scheduled_end_time: spec.end,
    recording_id: id,
    recording_start_time: spec.start,
    recording_end_time: spec.end,
    calendar_invitees_domains_type: domains.size > 1 ? "one_or_more_external" : "only_internal",
    transcript_language: "en",
    transcript,
    default_summary: summary
      ? { template_name: transcript.length ? "Manual import" : "Manual import (summary only, no transcript)", markdown_formatted: summary }
      : null,
    action_items: null,
    calendar_invitees: spec.invitees.map((p) => {
      const domain = p.email.split("@")[1].toLowerCase();
      return { name: p.name, email: p.email, email_domain: domain, is_external: domain !== rbDomain, is_organizer: false, matched_speaker_display_name: p.name };
    }),
    recorded_by: { name: spec.recorded_by.name, email: spec.recorded_by.email, email_domain: rbDomain, team: null },
    share_url: null,
    crm_matches: null,
    _source: `manual-import: ${spec.source}`,
    _source_url: spec.source_url,
  };

  const entry = [
    `  - recording_id: ${id}`,
    `    date: ${spec.start.slice(0, 10)}`,
    `    source: ${yamlStr(spec.source)}`,
    `    source_url: ${spec.source_url}`,
    ...(spec.note ? [`    note: ${yamlStr(spec.note)}`] : []),
  ].join("\n");

  console.log(`id ${id} · ${transcript.length} transcript segments · summary ${summary ? "yes" : "no"}`);
  if (unmatched.length) console.warn(`unmatched speakers (no invitee email): ${unmatched.join(", ")}`);
  if (dryRun) {
    console.log("--dry-run: nothing written\n" + entry);
    return;
  }

  writeFileSync(join(RAW_DIR, `${id}.json`), JSON.stringify(meeting, null, 2) + "\n");
  const yml = existsSync(EXTERNAL_SOURCES) ? readFileSync(EXTERNAL_SOURCES, "utf-8") : "meetings:\n";
  if (!existsSync(EXTERNAL_SOURCES)) writeFileSync(EXTERNAL_SOURCES, yml);
  appendFileSync(EXTERNAL_SOURCES, (yml.endsWith("\n") ? "" : "\n") + entry + "\n");
  console.log(`wrote data/raw/${id}.json and appended config/external-sources.yml`);

  if (noIndex) return;
  for (const step of ["transform", "embed"]) {
    const r = spawnSync("npm", ["run", "--silent", step], { stdio: "inherit", env: process.env });
    if (r.status !== 0) fail(`${step} failed (exit ${r.status}); the raw file is written, rerun npm run ${step}`);
  }
}

if (process.argv[1]?.endsWith("add-external.ts")) main();
