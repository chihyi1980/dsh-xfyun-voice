/**
 * Offline self-test for the Gemini Live usage ledger and aggregation.
 * Run from the usage/ directory:
 *
 *   node selftest-usage.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createUsageLedger, defaultUsageFile } from "../realtime/dsh-xfyun-voice/lib/usage-ledger.js";
import { readLedger, summarize } from "./dsh-gemini-usage/lib/aggregate.js";

let passed = 0;
let failed = 0;

function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail === "" ? "" : ` — ${detail}`}`);
  }
}

function same(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

const tmp = mkdtempSync(join(tmpdir(), "dsh-gemini-usage-selftest-"));
try {
  /* ---------------- ledger writer ---------------- */
  const ledgerFile = join(tmp, "nested", "usage", "gemini-live.jsonl");
  const warnings = [];
  const logger = { warn: (message) => warnings.push(String(message)) };
  const ledger = createUsageLedger({ file: ledgerFile, logger });
  ledger.start({
    engine: "gemini",
    cid: "c1",
    elapsedSec: 0,
    micBytes: 0,
    audioBytes: 0,
    text: "SECRET_TRANSCRIPT",
    apiKey: "SECRET_KEY",
  });
  ledger.heartbeat({
    engine: "gemini",
    cid: "c1",
    elapsedSec: 30,
    micBytes: 96000,
    audioBytes: 48000,
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 22, totalTokenCount: 33, extra: "no" },
  });
  ledger.end({ engine: "gemini", cid: "c1", elapsedSec: 60, micBytes: 192000, audioBytes: 96000 });
  ledger.close();
  const raw = readFileSync(ledgerFile, "utf8");
  const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
  check("ledger writes start/heartbeat/end lines", same(lines.map((line) => line.type), ["start", "heartbeat", "end"]));
  const ALLOWED = new Set([
    "type",
    "ts",
    "engine",
    "cid",
    "elapsedSec",
    "micBytes",
    "audioBytes",
    "promptTokenCount",
    "candidatesTokenCount",
    "totalTokenCount",
  ]);
  check(
    "ledger rows only contain allowed fields",
    lines.every((line) => Object.keys(line).every((key) => ALLOWED.has(key))),
    JSON.stringify(lines.map((line) => Object.keys(line))),
  );
  check(
    "ledger never stores transcript/key extras",
    !raw.includes("SECRET_TRANSCRIPT") && !raw.includes("SECRET_KEY") && !raw.includes("\"text\"") && !raw.includes("\"extra\""),
  );
  check("ledger timestamps are valid ISO strings", lines.every((line) => Number.isFinite(Date.parse(line.ts))));
  check(
    "heartbeat carries provider token counts only when present",
    lines[1].promptTokenCount === 11 &&
      lines[1].candidatesTokenCount === 22 &&
      lines[1].totalTokenCount === 33 &&
      !("promptTokenCount" in lines[0]) &&
      !("promptTokenCount" in lines[2]),
  );
  check(
    "ledger counters match calls",
    lines[0].elapsedSec === 0 &&
      lines[1].elapsedSec === 30 &&
      lines[1].micBytes === 96000 &&
      lines[2].elapsedSec === 60 &&
      lines[2].audioBytes === 96000,
  );
  check("ledger writer emitted no warnings", warnings.length === 0, JSON.stringify(warnings));

  // Write failures are logged, never thrown.
  const blockingFile = join(tmp, "not-a-directory");
  writeFileSync(blockingFile, "x", "utf8");
  const failWarnings = [];
  const failingLedger = createUsageLedger({
    file: join(blockingFile, "child.jsonl"),
    logger: { warn: (message) => failWarnings.push(String(message)) },
  });
  let threw = false;
  try {
    failingLedger.start({ engine: "gemini", cid: "bad", elapsedSec: 0 });
  } catch {
    threw = true;
  }
  check("ledger write error is swallowed into a warning", !threw && failWarnings.length === 1, JSON.stringify(failWarnings));

  /* ---------------- default path logic ---------------- */
  check(
    "default path uses DSH_HOME/bot/usage/gemini-live.jsonl",
    defaultUsageFile({ DSH_HOME: "/tmp/dsh-home" }) === "/tmp/dsh-home/bot/usage/gemini-live.jsonl",
    defaultUsageFile({ DSH_HOME: "/tmp/dsh-home" }),
  );
  check(
    "DSH_GEMINI_USAGE_FILE overrides default path",
    defaultUsageFile({ DSH_HOME: "/tmp/dsh-home", DSH_GEMINI_USAGE_FILE: "/tmp/custom.jsonl" }) === "/tmp/custom.jsonl",
  );

  /* ---------------- nonexistent ledger ---------------- */
  const missing = join(tmp, "does-not-exist", "gemini-live.jsonl");
  const missingRecords = readLedger(missing, logger);
  const missingSummary = summarize(missingRecords, new Date("2026-02-15T12:00:00+08:00"));
  check("missing file reads as empty records", Array.isArray(missingRecords) && missingRecords.length === 0);
  check(
    "empty summary is all zeros with active null",
    missingSummary.monthCallSeconds === 0 &&
      missingSummary.monthCallCount === 0 &&
      missingSummary.todayCallSeconds === 0 &&
      missingSummary.active === null &&
      same(missingSummary.daily, Array(31).fill(0)) &&
      same(missingSummary.recent, []),
    JSON.stringify(missingSummary),
  );

  /* ---------------- cross-month / heartbeat / active fixture ---------------- */
  const fixtureRecords = [
    // Previous month session (stays out of February month total, inside 31-day window).
    { type: "start", ts: "2026-01-20T10:00:00+08:00", engine: "gemini", cid: "jan1", elapsedSec: 0, micBytes: 0, audioBytes: 0 },
    { type: "end", ts: "2026-01-20T10:01:40+08:00", engine: "gemini", cid: "jan1", elapsedSec: 100, micBytes: 1, audioBytes: 1 },
    // Crosses Jan 31 23:59:50 -> Feb 1 00:00:20; attributed by end timestamp to Feb 1.
    { type: "start", ts: "2026-01-31T23:59:50+08:00", engine: "gemini", cid: "cm1", elapsedSec: 0, micBytes: 0, audioBytes: 0 },
    { type: "heartbeat", ts: "2026-02-01T00:00:05+08:00", engine: "gemini", cid: "cm1", elapsedSec: 20, micBytes: 10, audioBytes: 10 },
    { type: "end", ts: "2026-02-01T00:00:20+08:00", engine: "gemini", cid: "cm1", elapsedSec: 30, micBytes: 20, audioBytes: 20 },
    // Multiple heartbeats must not be summed: only the final elapsed 30 counts.
    { type: "start", ts: "2026-02-15T10:00:00+08:00", engine: "gemini", cid: "hb1", elapsedSec: 0, micBytes: 0, audioBytes: 0 },
    { type: "heartbeat", ts: "2026-02-15T10:00:10+08:00", engine: "gemini", cid: "hb1", elapsedSec: 10, micBytes: 1, audioBytes: 1 },
    { type: "heartbeat", ts: "2026-02-15T10:00:20+08:00", engine: "gemini", cid: "hb1", elapsedSec: 20, micBytes: 2, audioBytes: 2 },
    { type: "heartbeat", ts: "2026-02-15T10:00:25+08:00", engine: "gemini", cid: "hb1", elapsedSec: 25, micBytes: 3, audioBytes: 3 },
    { type: "end", ts: "2026-02-15T10:00:30+08:00", engine: "gemini", cid: "hb1", elapsedSec: 30, micBytes: 4, audioBytes: 4 },
    // Same-day finished session.
    { type: "start", ts: "2026-02-15T09:00:00+08:00", engine: "gemini", cid: "today1", elapsedSec: 0, micBytes: 0, audioBytes: 0 },
    { type: "heartbeat", ts: "2026-02-15T09:00:05+08:00", engine: "gemini", cid: "today1", elapsedSec: 5, micBytes: 1, audioBytes: 1 },
    { type: "end", ts: "2026-02-15T09:00:12+08:00", engine: "gemini", cid: "today1", elapsedSec: 12, micBytes: 2, audioBytes: 2 },
    // Still running at `now`: latest heartbeat 45 s, no end.
    { type: "start", ts: "2026-02-15T11:59:00+08:00", engine: "gemini", cid: "act1", elapsedSec: 0, micBytes: 0, audioBytes: 0 },
    { type: "heartbeat", ts: "2026-02-15T11:59:30+08:00", engine: "gemini", cid: "act1", elapsedSec: 30, micBytes: 1, audioBytes: 1 },
    { type: "heartbeat", ts: "2026-02-15T12:00:00+08:00", engine: "gemini", cid: "act1", elapsedSec: 45, micBytes: 2, audioBytes: 2 },
  ];
  const fixtureFile = join(tmp, "fixture.jsonl");
  writeFileSync(fixtureFile, `${fixtureRecords.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  const parsed = readLedger(fixtureFile, logger);
  const now = new Date("2026-02-15T12:00:00+08:00");
  const summary = summarize(parsed, now);

  check("fixture parses every event", parsed.length === fixtureRecords.length, `${parsed.length}/${fixtureRecords.length}`);
  check("monthCallSeconds includes ended month sessions + active", summary.monthCallSeconds === 117, String(summary.monthCallSeconds));
  check("monthCallCount includes active call", summary.monthCallCount === 4, String(summary.monthCallCount));
  check("todayCallSeconds includes active call", summary.todayCallSeconds === 87, String(summary.todayCallSeconds));
  check("active picks latest unended heartbeat", same(summary.active, { cid: "act1", elapsedSec: 45 }), JSON.stringify(summary.active));
  check("daily has 31 buckets", summary.daily.length === 31);
  check(
    "daily places cross-month session on its end day + today active",
    summary.daily[30] === 87 && summary.daily[16] === 30 && summary.daily[4] === 100,
    JSON.stringify({ today: summary.daily[30], feb1: summary.daily[16], jan20: summary.daily[4] }),
  );
  check(
    "recent has only finished sessions newest-first",
    same(
      summary.recent.map((row) => [row.cid, row.elapsedSec]),
      [
        ["hb1", 30],
        ["today1", 12],
        ["cm1", 30],
        ["jan1", 100],
      ],
    ),
    JSON.stringify(summary.recent),
  );
  check(
    "heartbeats are not double counted",
    summary.monthCallSeconds === 30 + 30 + 12 + 45 && summary.todayCallSeconds === 30 + 12 + 45,
  );

  // Ledger written in this run summarizes cleanly too.
  const writtenSummary = summarize(lines, new Date(lines[2].ts));
  check(
    "ledger writer output summarizes as one finished session",
    writtenSummary.monthCallSeconds === 60 && writtenSummary.monthCallCount === 1 && writtenSummary.active === null,
    JSON.stringify(writtenSummary),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} PASS, ${failed} FAIL`);
process.exit(failed === 0 ? 0 : 1);
