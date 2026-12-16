/**
 * dsh-xfyun-voice — append-only usage ledger for Gemini Live sessions.
 *
 * There is no public Google balance/spend API, so the host — which already
 * relays every microphone and model audio frame for a call — counts the call
 * itself. One JSONL event per line:
 *
 *   start      session opened (setupComplete)
 *   heartbeat  every 30 s, so a killed host keeps at most the last heartbeat's total
 *   end        session closed
 *
 * Only timing/byte counters and provider-reported token metadata are stored.
 * Transcripts, audio content, keys and spoken words never reach this file.
 * Every write failure is swallowed into a warning: accounting must never break
 * the voice path.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Default ledger location, matching the usage plugin's path logic. */
export function defaultUsageFile(env = process.env) {
  const override = typeof env?.DSH_GEMINI_USAGE_FILE === "string" ? env.DSH_GEMINI_USAGE_FILE.trim() : "";
  if (override !== "") return override;
  const home = env?.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "bot", "usage", "gemini-live.jsonl");
}

/** Live usageMetadata fields copied verbatim when the server reported them. */
const TOKEN_FIELDS = ["promptTokenCount", "candidatesTokenCount", "totalTokenCount"];

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Build one allowed ledger row from a caller record. Unknown keys are dropped
 * on purpose: the file format is a fixed allowlist, not a general dump.
 * @param type - event type.
 * @param record - caller fields.
 * @returns the sanitized event.
 */
function buildEvent(type, record) {
  const event = { type, ts: new Date().toISOString() };
  if (typeof record.engine === "string") event.engine = record.engine;
  if (typeof record.cid === "string") event.cid = record.cid;
  event.elapsedSec = finiteNumber(record.elapsedSec) ?? 0;
  event.micBytes = finiteNumber(record.micBytes) ?? 0;
  event.audioBytes = finiteNumber(record.audioBytes) ?? 0;
  const metadata =
    record.usageMetadata !== null && typeof record.usageMetadata === "object" ? record.usageMetadata : undefined;
  for (const key of TOKEN_FIELDS) {
    const value = finiteNumber(metadata?.[key] ?? record[key]);
    if (value !== undefined) event[key] = value;
  }
  return event;
}

/**
 * Create a JSONL usage ledger writer.
 * @param options.file - ledger path; defaults to {@link defaultUsageFile}.
 * @param options.logger - optional host logger for write warnings.
 * @returns `{ start, heartbeat, end, close }`.
 */
export function createUsageLedger({ file, logger } = {}) {
  const target = typeof file === "string" && file.trim() !== "" ? file : defaultUsageFile();
  let closed = false;

  const append = (type, record) => {
    if (closed) return;
    try {
      const event = buildEvent(type, record && typeof record === "object" ? record : {});
      mkdirSync(dirname(target), { recursive: true });
      appendFileSync(target, `${JSON.stringify(event)}\n`, "utf8");
    } catch (error) {
      try {
        logger?.warn?.(`xfyun-voice: usage.ledger-write-failed type=${type} message=${messageOf(error)}`);
      } catch {
        /* logging must never break the voice path either */
      }
    }
  };

  return {
    start(record) {
      append("start", record);
    },
    heartbeat(record) {
      append("heartbeat", record);
    },
    end(record) {
      append("end", record);
    },
    close() {
      closed = true;
    },
  };
}
