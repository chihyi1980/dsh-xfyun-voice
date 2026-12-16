# dsh-gemini-usage

Web Settings section showing Gemini Live call usage recorded locally by the DSH host. This bundle is a host + client bundle; installing it also requires `dsh-xfyun-voice` running with `engine: gemini` so the ledger has data.

## What it shows

Settings → **Gemini usage** (`gemini-usage` section, order 90):

- Call time this month (big `H:MM:SS` plus `Xh Ym`)
- Month call count, today's call time, and the active call's live-ticking seconds (`None` when idle)
- A simple 31-day daily bar chart
- The 10 most recent finished calls (time and duration)
- Source note: local host ledger, not official Google billing

The section polls the same-origin host route `GET /dsh-gemini-usage/summary` every 5 seconds while mounted and clears its timers on unmount.

## Data source and ledger path

There is no Google billing API behind this page. `dsh-xfyun-voice` writes an append-only JSONL ledger for Gemini Live sessions:

- Default: `$DSH_HOME/bot/usage/gemini-live.jsonl` (when `DSH_HOME` is unset, `~/.dsh/bot/usage/gemini-live.jsonl`)
- Environment override: `DSH_GEMINI_USAGE_FILE`
- The plugin config field `usageFile` overrides only the reader; leave it empty (`""`) to read the same default/override path the ledger writes.

Ledger records contain only `type` (`start` / `heartbeat` / `end`), `ts`, `engine`, `cid`, `elapsedSec`, `micBytes`, `audioBytes`, and token counts (`promptTokenCount`, `candidatesTokenCount`, `totalTokenCount`) only when Gemini actually returned `usageMetadata`. No transcripts, audio content, keys, or spoken text are stored. Timestamps are bucketed into Asia/Taipei (UTC+8, no DST) days and months by each session's `end` time; an active session's current elapsed time counts toward the current month, today, and today's bar.

## Configuration

`cordis.patch.yml` in this bundle inserts:

```yaml
- insert:
    - id: gemini-usage
      name: "dsh-gemini-usage"
      config: { usageFile: "", monthlyLimitSeconds: 0 }
```

- `usageFile` (string): ledger path; empty string means the default path above.
- `monthlyLimitSeconds` (number): 0 means unlimited. In this first phase it is displayed only; the host does **not** disconnect calls when the limit is reached.

## Known limitations

- If the host is killed mid-call, only the last heartbeat's cumulative total survives (there is no `end` record for that session); it appears as still active until the ledger is cleaned up.
- The numbers are local accounting, not Google's official billing; there is no reconciliation with provider-side token or billing data.
- `monthlyLimitSeconds` is display-only; enforcement/disconnect is deferred to a later phase.
- The route is same-origin and passes the connection trust fence (`requestRejection`) when available; it does not expose the ledger file itself, only the summarized JSON.
