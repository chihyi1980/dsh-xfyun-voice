/**
 * dsh-gemini-usage — host-side aggregation of the Gemini Live usage ledger.
 *
 * Pure functions shared by the host route and the offline selftest. Calendar
 * boundaries use Asia/Taipei (UTC+8, no DST). Formatting seconds into `H:MM:SS`
 * or `Xh Ym` belongs to the Client; this layer returns numbers only.
 */
import { readFileSync } from "node:fs";

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_DAYS = 31;
const RECENT_LIMIT = 10;
const EVENT_TYPES = new Set(["start", "heartbeat", "end"]);
const TYPE_ORDER = { start: 0, heartbeat: 1, end: 2 };

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function nonNegative(value) {
  return isFiniteNumber(value) ? Math.max(0, value) : 0;
}

function roundSec(value) {
  return Math.round(value * 1000) / 1000;
}

function parseTimestamp(value) {
  if (typeof value !== "string") return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function taipeiDayStart(ms) {
  const shifted = new Date(ms + TAIPEI_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - TAIPEI_OFFSET_MS;
}

function taipeiMonthStart(ms) {
  const shifted = new Date(ms + TAIPEI_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - TAIPEI_OFFSET_MS;
}

function taipeiNextMonthStart(ms) {
  const shifted = new Date(ms + TAIPEI_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 1) - TAIPEI_OFFSET_MS;
}

function normalizeNow(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number") return now;
  if (typeof now === "string") {
    const ms = Date.parse(now);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

/**
 * Read ledger JSONL from disk. A missing file (or any unreadable file) yields
 * an empty list rather than throwing; malformed lines are skipped.
 * @param file - ledger path.
 * @param logger - optional logger for non-ENOENT read failures.
 * @returns parsed usage event records.
 */
export function readLedger(file, logger) {
  if (typeof file !== "string" || file === "") return [];
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      try {
        logger?.warn?.(`gemini-usage: ledger-read-failed file=${file} message=${error?.message ?? error}`);
      } catch {
        /* logging must not break the settings route */
      }
    }
    return [];
  }
  const records = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const value = JSON.parse(trimmed);
      if (value !== null && typeof value === "object" && !Array.isArray(value) && EVENT_TYPES.has(value.type)) {
        records.push(value);
      }
    } catch {
      /* skip malformed lines */
    }
  }
  return records;
}

/**
 * Fold ledger records into the Settings summary.
 *
 * Sessions are segmented per `cid` at each `start`; heartbeats update the open
 * segment and `end` settles it once using the end record's elapsed value, so
 * heartbeat snapshots are never double counted. Ended sessions are attributed
 * to the Asia/Taipei calendar day/month of their `end` timestamp. The latest
 * segment with no `end` is `active` and its current elapsed also counts toward
 * the current month, today and today's daily bar.
 *
 * @param records - ledger records (already parsed).
 * @param now - clock for the current month/day (Date, ms, ISO string, or omitted).
 * @returns numeric summary for the Client.
 */
export function summarize(records, now) {
  const nowMs = normalizeNow(now);
  const todayStart = taipeiDayStart(nowMs);
  const todayEnd = todayStart + DAY_MS;
  const monthStart = taipeiMonthStart(nowMs);
  const monthEnd = taipeiNextMonthStart(nowMs);
  const dayStarts = Array.from({ length: DAILY_DAYS }, (_, index) => todayStart - (DAILY_DAYS - 1 - index) * DAY_MS);
  const dayIndex = new Map(dayStarts.map((start, index) => [start, index]));
  const daily = new Array(DAILY_DAYS).fill(0);

  /** Group events by cid while retaining file order for stable ties. */
  const groups = new Map();
  if (Array.isArray(records)) {
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      if (record === null || typeof record !== "object" || !EVENT_TYPES.has(record.type)) continue;
      const ts = parseTimestamp(record.ts);
      if (!Number.isFinite(ts)) continue;
      const cid = typeof record.cid === "string" && record.cid !== "" ? record.cid : "(unknown)";
      const list = groups.get(cid);
      const event = { record, ts, type: record.type, index };
      if (list === undefined) groups.set(cid, [event]);
      else list.push(event);
    }
  }

  const finished = [];
  const openSegments = [];
  for (const [cid, events] of groups) {
    events.sort((left, right) => {
      if (left.ts !== right.ts) return left.ts - right.ts;
      const order = TYPE_ORDER[left.type] - TYPE_ORDER[right.type];
      return order !== 0 ? order : left.index - right.index;
    });
    let segment;
    const engineOf = (record) => (typeof record.engine === "string" ? record.engine : undefined);
    for (const event of events) {
      const elapsed = nonNegative(event.record.elapsedSec);
      if (event.type === "start") {
        if (segment !== undefined) openSegments.push(segment);
        segment = {
          cid,
          engine: engineOf(event.record),
          lastTs: event.ts,
          lastIndex: event.index,
          elapsedSec: elapsed,
        };
        continue;
      }
      if (event.type === "heartbeat") {
        if (segment === undefined) {
          segment = {
            cid,
            engine: engineOf(event.record),
            lastTs: event.ts,
            lastIndex: event.index,
            elapsedSec: elapsed,
          };
        } else {
          segment.lastTs = event.ts;
          segment.lastIndex = event.index;
          segment.elapsedSec = elapsed;
        }
        continue;
      }
      // event.type === "end"
      if (segment === undefined) {
        finished.push({
          cid,
          elapsedSec: elapsed,
          endTs: event.ts,
          endTsIso: typeof event.record.ts === "string" ? event.record.ts : new Date(event.ts).toISOString(),
          orderIndex: event.index,
        });
        continue;
      }
      const settled = isFiniteNumber(event.record.elapsedSec) ? nonNegative(event.record.elapsedSec) : segment.elapsedSec;
      finished.push({
        cid,
        elapsedSec: settled,
        endTs: event.ts,
        endTsIso: typeof event.record.ts === "string" ? event.record.ts : new Date(event.ts).toISOString(),
        orderIndex: event.index,
      });
      segment = undefined;
    }
    if (segment !== undefined) openSegments.push(segment);
  }

  finished.sort((left, right) => {
    if (left.endTs !== right.endTs) return right.endTs - left.endTs;
    return right.orderIndex - left.orderIndex;
  });

  let monthCallSeconds = 0;
  let monthCallCount = 0;
  let todayCallSeconds = 0;
  for (const session of finished) {
    if (session.endTs >= monthStart && session.endTs < monthEnd) {
      monthCallSeconds += session.elapsedSec;
      monthCallCount += 1;
    }
    if (session.endTs >= todayStart && session.endTs < todayEnd) {
      todayCallSeconds += session.elapsedSec;
    }
    const bucket = dayIndex.get(taipeiDayStart(session.endTs));
    if (bucket !== undefined) daily[bucket] += session.elapsedSec;
  }

  let activeSegment;
  for (const segment of openSegments) {
    if (
      activeSegment === undefined ||
      segment.lastTs > activeSegment.lastTs ||
      (segment.lastTs === activeSegment.lastTs && segment.lastIndex > activeSegment.lastIndex)
    ) {
      activeSegment = segment;
    }
  }
  let active = null;
  if (activeSegment !== undefined) {
    const elapsedSec = roundSec(activeSegment.elapsedSec);
    active = { cid: activeSegment.cid, elapsedSec };
    monthCallSeconds += elapsedSec;
    monthCallCount += 1;
    todayCallSeconds += elapsedSec;
    daily[DAILY_DAYS - 1] += elapsedSec;
  }

  return {
    monthCallSeconds: roundSec(monthCallSeconds),
    monthCallCount,
    todayCallSeconds: roundSec(todayCallSeconds),
    active,
    daily: daily.map(roundSec),
    recent: finished.slice(0, RECENT_LIMIT).map((session) => ({
      cid: session.cid,
      ts: session.endTsIso,
      elapsedSec: roundSec(session.elapsedSec),
    })),
  };
}
