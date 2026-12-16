/**
 * dsh-gemini-usage — browser half.
 *
 * Registers the "Gemini usage" section into Web Settings. The component polls
 * the host's same-origin `dsh-gemini-usage/summary` route every 5 s while
 * mounted, clears its timers on unmount, and renders only with host theme
 * tokens (`--dsw-alias-*`). Formatting of seconds happens here; the host only
 * returns numbers.
 */
window.__ModuleLoader__.load({
  id: "dsh-gemini-usage",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useEffect, useState } = React;

    const NS = "geminiUsage";
    const SUMMARY_ROUTE = "dsh-gemini-usage/summary";
    const POLL_MS = 5000;
    const TICK_MS = 1000;

    const EN = {
      nav: "Gemini usage",
      monthTitle: "Call time this month",
      callsLabel: "Calls this month",
      todayLabel: "Today",
      activeLabel: "Active call",
      seconds: "s",
      none: "None",
      dailyTitle: "Daily call time (last 31 days)",
      recentTitle: "Recent calls",
      noRecords: "No records",
      loading: "Loading…",
      loadFailed: "Could not load usage data",
      monthlyLimit: "Monthly limit",
      sourceNote: "Source: local host ledger, not official Google billing.",
    };

    const ZH_TW = {
      nav: "Gemini 用量",
      monthTitle: "本月通話時數",
      callsLabel: "本月通話次數",
      todayLabel: "今日",
      activeLabel: "進行中通話",
      seconds: "秒",
      none: "無",
      dailyTitle: "近 31 天每日通話時數",
      recentTitle: "最近紀錄",
      noRecords: "無紀錄",
      loading: "載入中…",
      loadFailed: "無法讀取用量資料",
      monthlyLimit: "本月上限",
      sourceNote: "資料來源：本機 host 記帳（ledger 檔），非 Google 官方帳單。",
    };

    const CSS = `
.gemini-usage-root {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 760px;
  padding: 8px 0;
  font-size: 13px;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}
.gemini-usage-card {
  padding: 16px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
}
.gemini-usage-main-label {
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}
.gemini-usage-main-value {
  margin-top: 4px;
  font-size: 32px;
  line-height: 40px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.gemini-usage-main-sub {
  font-size: 14px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.gemini-usage-limit {
  margin-top: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}
.gemini-usage-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.gemini-usage-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 12px 14px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.gemini-usage-stat-label {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}
.gemini-usage-stat-value {
  font-size: 14px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.gemini-usage-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.gemini-usage-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.gemini-usage-chart {
  display: flex;
  align-items: stretch;
  gap: 2px;
  height: 72px;
  padding: 8px 10px 6px;
  box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-bottom-color: var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.gemini-usage-bar-track {
  display: flex;
  flex: 1;
  align-items: flex-end;
  min-width: 0;
  height: 100%;
}
.gemini-usage-bar {
  width: 100%;
  min-height: 0;
  border-radius: 2px 2px 0 0;
  background: var(--dsw-alias-state-business-primary);
}
.gemini-usage-recent {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.gemini-usage-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 2px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.gemini-usage-row-time {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.gemini-usage-row-duration {
  font-variant-numeric: tabular-nums;
}
.gemini-usage-empty,
.gemini-usage-error {
  margin: 0;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary);
}
.gemini-usage-error {
  font-size: 12px;
}
.gemini-usage-note {
  margin: 0;
  padding-top: 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
@media (max-width: 480px) {
  .gemini-usage-stats {
    grid-template-columns: 1fr;
  }
}
`;

    function finiteOrZero(value) {
      return typeof value === "number" && Number.isFinite(value) ? value : 0;
    }

    function formatHMS(seconds) {
      const total = Math.max(0, Math.floor(finiteOrZero(seconds)));
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const secs = total % 60;
      return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }

    function formatHoursMinutes(seconds) {
      const total = Math.max(0, Math.floor(finiteOrZero(seconds)));
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      return `${hours}h ${minutes}m`;
    }

    function formatTime(iso) {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return typeof iso === "string" ? iso : "";
      const pad = (value) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function GeminiUsageSection(props) {
      const tr = typeof props?.t === "function" ? props.t : (key) => ZH_TW[key] ?? key;
      const [state, setState] = useState({ status: "loading", data: null, error: null, fetchedAt: 0 });
      const [nowMs, setNowMs] = useState(() => Date.now());

      useEffect(() => {
        let disposed = false;
        let controller;
        const load = async () => {
          controller?.abort();
          const current = new AbortController();
          controller = current;
          try {
            const response = await fetch(SUMMARY_ROUTE, {
              headers: { accept: "application/json" },
              cache: "no-store",
              signal: current.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (data === null || typeof data !== "object") throw new Error("invalid payload");
            if (disposed) return;
            const fetchedAt = Date.now();
            setState({ status: "ready", data, error: null, fetchedAt });
            setNowMs(fetchedAt);
          } catch (error) {
            if (disposed || current.signal.aborted) return;
            setState((previous) => ({
              ...previous,
              status: previous.data === null ? "error" : "ready",
              error: error instanceof Error ? error.message : String(error),
            }));
          }
        };
        void load();
        const pollTimer = setInterval(() => {
          void load();
        }, POLL_MS);
        const tickTimer = setInterval(() => {
          setNowMs(Date.now());
        }, TICK_MS);
        return () => {
          disposed = true;
          clearInterval(pollTimer);
          clearInterval(tickTimer);
          controller?.abort();
        };
      }, []);

      const data = state.data;
      const active = data?.active ?? null;
      const driftSeconds =
        active !== null && state.fetchedAt > 0 && nowMs >= state.fetchedAt && nowMs - state.fetchedAt < POLL_MS * 3
          ? (nowMs - state.fetchedAt) / 1000
          : 0;
      const liveActiveSeconds =
        active !== null ? Math.max(0, Math.floor(finiteOrZero(active.elapsedSec) + driftSeconds)) : 0;

      const daily =
        Array.isArray(data?.daily) && data.daily.length === 31
          ? data.daily
          : Array.from({ length: 31 }, () => 0);
      const maxDaily = daily.reduce((max, value) => Math.max(max, finiteOrZero(value)), 0);
      const recent = Array.isArray(data?.recent) ? data.recent.slice(0, 10) : [];

      const stat = (label, value) =>
        h(
          "div",
          { className: "gemini-usage-stat" },
          h("span", { className: "gemini-usage-stat-label" }, label),
          h("span", { className: "gemini-usage-stat-value" }, value),
        );

      return h(
        "div",
        { className: "gemini-usage-root" },
        h("style", null, CSS),
        h(
          "div",
          { className: "gemini-usage-card" },
          h("div", { className: "gemini-usage-main-label" }, tr("monthTitle")),
          h("div", { className: "gemini-usage-main-value" }, data ? formatHMS(data.monthCallSeconds) : "—"),
          h("div", { className: "gemini-usage-main-sub" }, data ? formatHoursMinutes(data.monthCallSeconds) : ""),
          data && finiteOrZero(data.monthlyLimitSeconds) > 0
            ? h(
                "div",
                { className: "gemini-usage-limit" },
                `${tr("monthlyLimit")}: ${formatHoursMinutes(data.monthlyLimitSeconds)}`,
              )
            : null,
        ),
        h(
          "div",
          { className: "gemini-usage-stats" },
          stat(tr("callsLabel"), data ? String(data.monthCallCount ?? 0) : "—"),
          stat(
            tr("todayLabel"),
            data ? `${formatHMS(data.todayCallSeconds)} (${formatHoursMinutes(data.todayCallSeconds)})` : "—",
          ),
          stat(
            tr("activeLabel"),
            active !== null
              ? `${liveActiveSeconds} ${tr("seconds")}`
              : data
                ? tr("none")
                : "—",
          ),
        ),
        h(
          "div",
          { className: "gemini-usage-section" },
          h("h3", { className: "gemini-usage-section-title" }, tr("dailyTitle")),
          h(
            "div",
            { className: "gemini-usage-chart", role: "img", "aria-label": tr("dailyTitle") },
            daily.map((value, index) => {
              const safe = Math.max(0, finiteOrZero(value));
              const height = maxDaily > 0 && safe > 0 ? Math.max(4, Math.round((safe / maxDaily) * 100)) : 0;
              return h(
                "div",
                {
                  key: index,
                  className: "gemini-usage-bar-track",
                  title: `${safe} ${tr("seconds")}`,
                },
                h("div", { className: "gemini-usage-bar", style: { height: `${height}%` } }),
              );
            }),
          ),
        ),
        h(
          "div",
          { className: "gemini-usage-section" },
          h("h3", { className: "gemini-usage-section-title" }, tr("recentTitle")),
          recent.length === 0
            ? h(
                "p",
                { className: "gemini-usage-empty" },
                data ? tr("noRecords") : state.status === "error" ? tr("loadFailed") : tr("loading"),
              )
            : h(
                "ul",
                { className: "gemini-usage-recent" },
                recent.map((row, index) =>
                  h(
                    "li",
                    { key: `${row?.cid ?? "c"}-${row?.ts ?? index}-${index}`, className: "gemini-usage-row" },
                    h("span", { className: "gemini-usage-row-time" }, formatTime(row?.ts)),
                    h(
                      "span",
                      { className: "gemini-usage-row-duration" },
                      `${formatHMS(row?.elapsedSec)} · ${formatHoursMinutes(row?.elapsedSec)}`,
                    ),
                  ),
                ),
              ),
        ),
        state.error !== null && data !== null
          ? h("p", { className: "gemini-usage-error" }, `${tr("loadFailed")} (${state.error})`)
          : null,
        h("p", { className: "gemini-usage-note" }, tr("sourceNote")),
      );
    }

    return {
      inject: ["slots", "locale"],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { zh: ZH_TW, en: EN }),
          "gemini-usage: dictionaries",
        );
        const t = ctx.locale.bind(NS);
        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            {
              name: "settings.section",
              id: "gemini-usage",
              order: 90,
              label: () => t("nav"),
              locale: NS,
            },
            GeminiUsageSection,
          ),
        );
      },
    };
  },
});
