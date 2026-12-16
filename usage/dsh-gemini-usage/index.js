/**
 * dsh-gemini-usage — host half.
 *
 * Serves the aggregated Gemini Live usage summary to the browser over the
 * composition's own web server (`GET /dsh-gemini-usage/summary`). The data
 * comes from the append-only ledger written by dsh-xfyun-voice's Gemini
 * engine, never from Google billing APIs.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readLedger, summarize } from "./lib/aggregate.js";

export const name = "dsh-gemini-usage";
export const inject = ["webServer"];

/** Exact host route path. */
export const SUMMARY_PATH = "/dsh-gemini-usage/summary";
/** Document-relative form the browser fetches (see web app-route convention). */
export const SUMMARY_ROUTE = SUMMARY_PATH.slice(1);

/**
 * Default ledger path. Must stay identical to the realtime plugin's logic:
 * `$DSH_GEMINI_USAGE_FILE` wins, else `$DSH_HOME/bot/usage/gemini-live.jsonl`
 * with `$DSH_HOME` defaulting to `~/.dsh`.
 * @param env - environment map (defaults to `process.env`).
 * @returns the resolved ledger path.
 */
export function defaultUsageFile(env = process.env) {
  const override = typeof env?.DSH_GEMINI_USAGE_FILE === "string" ? env.DSH_GEMINI_USAGE_FILE.trim() : "";
  if (override !== "") return override;
  const home = env?.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "bot", "usage", "gemini-live.jsonl");
}

/**
 * Standard-Schema config validator (`usageFile`, `monthlyLimitSeconds`).
 * Every field has a default so an omitted row config still activates.
 */
export const Config = {
  "~standard": {
    version: 1,
    vendor: "dsh-gemini-usage",
    validate(input) {
      const source = input === undefined || input === null ? {} : input;
      if (typeof source !== "object" || Array.isArray(source)) {
        return { issues: [{ message: "config must be an object", path: [] }] };
      }
      const issues = [];
      let usageFile = "";
      if (source.usageFile !== undefined) {
        if (typeof source.usageFile !== "string") {
          issues.push({ message: "usageFile must be a string", path: ["usageFile"] });
        } else {
          usageFile = source.usageFile.trim();
        }
      }
      let monthlyLimitSeconds = 0;
      if (source.monthlyLimitSeconds !== undefined) {
        if (
          typeof source.monthlyLimitSeconds !== "number" ||
          !Number.isFinite(source.monthlyLimitSeconds) ||
          source.monthlyLimitSeconds < 0
        ) {
          issues.push({
            message: "monthlyLimitSeconds must be a finite number greater than or equal to 0",
            path: ["monthlyLimitSeconds"],
          });
        } else {
          monthlyLimitSeconds = source.monthlyLimitSeconds;
        }
      }
      if (issues.length > 0) return { issues };
      return { value: { usageFile, monthlyLimitSeconds } };
    },
  },
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

/**
 * Register the summary route on the host web server.
 * @param ctx - host Cordis context (`webServer` required).
 * @param config - validated `{ usageFile, monthlyLimitSeconds }`.
 */
export function apply(ctx, config = {}) {
  const usageFile =
    typeof config?.usageFile === "string" && config.usageFile.trim() !== ""
      ? config.usageFile.trim()
      : defaultUsageFile();
  const monthlyLimitSeconds =
    typeof config?.monthlyLimitSeconds === "number" &&
    Number.isFinite(config.monthlyLimitSeconds) &&
    config.monthlyLimitSeconds >= 0
      ? config.monthlyLimitSeconds
      : 0;
  const server = ctx.webServer ?? ctx.server;
  if (server === undefined || typeof server.register !== "function") {
    try {
      ctx.logger?.warn?.("dsh-gemini-usage: webServer service unavailable; summary route not registered");
    } catch {
      /* logging must not break activation */
    }
    return;
  }

  const handler = (req, res) => {
    const connection = typeof ctx.get === "function" ? ctx.get("connection") : ctx.connection;
    let rejection;
    try {
      rejection = connection?.requestRejection?.(req);
    } catch {
      rejection = undefined;
    }
    if (rejection !== undefined) {
      res.statusCode = rejection;
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.end();
      return;
    }
    try {
      const records = readLedger(usageFile, ctx.logger);
      const summary = summarize(records, Date.now());
      const payload = { ...summary, monthlyLimitSeconds };
      if (req.method === "HEAD") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.end();
        return;
      }
      sendJson(res, 200, payload);
    } catch (error) {
      try {
        ctx.logger?.warn?.(`dsh-gemini-usage: summary failed message=${error?.message ?? error}`);
      } catch {
        /* ignore */
      }
      sendJson(res, 500, { error: "summary-failed" });
    }
  };

  ctx.effect(
    () => server.register({ kind: "exact", path: SUMMARY_PATH, handler }),
    `dsh-gemini-usage: GET ${SUMMARY_PATH}`,
  );
}
