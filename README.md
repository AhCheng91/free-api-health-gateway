# Free API Health Gateway | Keep a 429 from stalling your agent

> The core here is free (MIT). The $5 [packaged skill](https://www.agensi.io/skills/free-api-health-gateway-for-claude-code-and-openai) on Agensi adds a Claude Code / Anthropic Messages endpoint, tier routing and daily reports.

Point an OpenAI Chat Completions client at one local URL. The gateway probes your providers, picks a model that fits the request and tries another channel if the first one fails before sending a successful response. It remembers which channels need a break.

Node.js 20+ (tested on 22). MIT. No runtime dependencies.

## Why not just retry?

A retry against an exhausted quota spends time on the same provider. Another model on that account may share the limit. This gateway tries a failing channel once per request, records a cooldown and skips it on subsequent calls. In the offline demo, the first chat takes three attempts. The next takes one.

## 60-second quickstart

From this directory, run the demo. It binds two temporary loopback ports, uses mock keys and advances a test clock past the first cooldown. It removes its own files when done.

```sh
sh examples/run-demo.sh
```

The mock answers with HTTP 500, then 429, then 200. Look for these lines after the probe table and failover logs.

```text
Hello from the demo
x-fahg-channel: healthy
x-fahg-model: demo-good
x-fahg-attempts: 3
x-fahg-outcome: ok
3. Repeat during cooldown
Hello again
x-fahg-channel: healthy
x-fahg-model: demo-good
x-fahg-attempts: 1
x-fahg-outcome: ok
```

For real traffic, start with a fresh config and edit it to match your provider's current base URL, model IDs and tags. The sample includes Groq, OpenRouter and Cerebras. Supply at least one matching environment variable through your shell or secret manager. The value below is a placeholder.

```sh
cp config.example.json config.json
export GROQ_API_KEY=key-demo-replace-me
node bin/fahg.mjs probe
node bin/fahg.mjs serve --no-initial-probe
```

By itself, `serve` probes at startup. Here the separate `probe` already populated `.fahg-state.json`. A probe exits 1 if no channel is healthy.

## Client recipes

Leave the server running. These examples use the default port and a dummy local key.

**curl** shows the selected channel in the response headers. Add `"stream":true` to the JSON and `-N` to curl for SSE.

```sh
curl -i http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Give me a shell tip."}]}'
```

**Python** with the OpenAI SDK installed in your application

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="key-demo-local", max_retries=0)
answer = client.chat.completions.create(
    model="auto", messages=[{"role": "user", "content": "Explain HTTP 429."}]
)
print(answer.choices[0].message.content)
```

**Any OpenAI Chat Completions client** that reads the standard environment variables can use these settings. Select `auto` or a listed model in the client. Clients that only call the Responses API need a separate adapter.

```sh
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=key-demo-local
curl -sS "$OPENAI_BASE_URL/models"
```

**Claude Code** uses Anthropic Messages. The core has no `/v1/messages` endpoint. With the [Agensi edition ($5)](https://www.agensi.io/skills/free-api-health-gateway-for-claude-code-and-openai) serving on port 8787 and a tools-capable model configured, run this in a separate shell.

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 ANTHROPIC_AUTH_TOKEN=key-demo-local claude --model auto
```

## Routing and configuration

- `auto` or an omitted model considers all eligible channels. `auto:groq` prefers that channel. An exact ID restricts fallback to channels listing that ID.
- Tools, JSON response formats and image content require matching `tools`, `json` and `vision` tags. Add `"need":{"tier":"fast","min_context":32768}` for explicit requirements. A missing context size cannot satisfy a minimum.
- Rating defaults to 50. Subtract up to 10 points for latency (one per 500 ms) and up to 20 for consecutive and lifetime 429s. Ties favor the oldest success, then channel ID and model ID.
- `policy.max_attempts` defaults to 4. Each attempt has a 30-second deadline including streaming. HTTP 429 and 5xx use separate doubling delays starting at 20 seconds, with ±20% jitter and a hard 600-second cap. Timeouts, transport failures and 404s also back off. A 401 or 403 puts the channel in `dead` status with maximum cooldown. Other 4xx responses go back to the client without retry.
- Three consecutive channel failures open the breaker. After both the 120-second reset and cooldown, one half-open trial can run. Success clears the streak. Background checks respect cooldowns and run every 300 seconds by default. Set `probe.interval_s` to 0 to disable periodic checks.
- The default chat probe requests one output token on the first model. Use `probe.method` of `models` for a catalog check. That also serves as the fallback when the channel has no models.
- Put a variable name in `api_key_env`. Use an HTTP(S) base URL including the provider's API prefix, without credentials, query or fragment. Keep all secrets out of labels and custom headers.

## Inspect the pool

All commands accept `--config FILE` and `--state FILE`. Use a separate state file for each pool.

```sh
node bin/fahg.mjs probe --json --out probe.json
node bin/fahg.mjs probe --stream --json
node bin/fahg.mjs heatmap
node bin/fahg.mjs heatmap --json
node bin/fahg.mjs alerts --dry-run --json
node bin/fahg.mjs models --json
node bin/fahg.mjs report --format md --out health.md
node bin/fahg.mjs report --format json
node bin/fahg.mjs report --format html --out health.html
node bin/fahg.mjs report --format text
node bin/fahg.mjs serve --port 8787
```

`GET /healthz` returns HTTP 200 with an `ok` flag. `GET /stats` includes saved counters for probes and live traffic. `GET /v1/models` lists configured models with their health, including cooling channels. Run `npm test` for the local test suite.

## v0.3.0

### Check streaming responses

Run `fahg probe --stream --json` for a single check, or set `probe.stream` to `true` for manual and scheduled chat probes. Streaming defaults to `false`. The first configured model receives the probe prompt with `stream: true` and a `probe.stream_max_tokens` budget of 8 by default (1–4096). Catalog probes and channels without models still use `GET /models`. The probe timeout covers the entire stream.

Each streaming result in the probe JSON has a `stream` object. Compare these measurements to locate delays.

| Field | What it measures |
| --- | --- |
| `ttft_ms` | Time to the first body byte, including a possible SSE comment or role announcement. |
| `first_token_ms` | Time to the first nonempty delta beyond the role, including reasoning or tool calls. |
| `total_ms` | Elapsed time through completion or failure. This is the stream probe's latency. |
| `chunks`, `bytes`, `tokens_per_second` | Delta count, body bytes read and delta chunks per second over the full probe. A chunk can contain several tokens. |
| `saw_done`, `finish_reason`, `clean_end` | Whether the stream sent `[DONE]`, its last finish marker and whether a successful HTTP response reached either marker. |

An unmeasurable time or rate is `null`. An EOF without either marker produces `stream_truncated`. Invalid JSON, non-object payloads and SSE events over 65,536 characters count as malformed. A malformed payload produces `stream_malformed` even if the stream later ends cleanly. This outcome takes precedence over truncation. Both failures trigger cooldown. The parser stops at `[DONE]` or an oversized event. Unrecognized finish reasons appear as `other`. The gateway discards probe text and saves only metrics and generated descriptions.

### Read the latency heatmap

`fahg heatmap` and `fahg report --format text` print the same grid and statistics. Each column represents a probe cycle, oldest first. Digits 0 through 6 follow the legend from under 100 ms to at least 5 seconds. A dot marks a missing measurement. Use `fahg heatmap --json` for per-cycle timestamps, HTTP status, success, latency and TTFT.

- P50/P95/P99 use nearest rank. Sort the finite samples and take the value at position `ceil(percentile × sample_count / 100)`, starting at position 1. TTFT uses its own sample set. The text view shows TTFT P95.
- The success rate counts only executed probes for that channel. Failed probes with measured latency contribute to the latency distribution. The error distribution groups all responses by HTTP code, including 200, and uses the outcome name when no status arrived.
- Manual and scheduled cycles share a rolling history in the state file. `probe.history_cycles` defaults to 24 and accepts 1–500. Channels skipped during cooldown leave gaps. Live requests update counters and failure streaks without adding a cycle.
- The state file stays at version 1. Optional `history` and `alerts` fields accompany the channel map. v0.2 state files load transparently with empty history and alert state. The gateway still writes atomically with mode `0600`.

`GET /stats` and JSON reports include the heatmap. Markdown adds the grid once history exists. Use `fahg report --format html --out health.html` for a self-contained snapshot. While serving, open `http://127.0.0.1:8787/dashboard` to see the channel table, colored grid and active alert count when alerts are enabled. `GET /dashboard` refreshes every 15 seconds. Hover over a cell for its time and latency.

### Evaluate alerts

Alerts default to disabled, with `dry_run` set to `true`, a 300-second cooldown, no webhook and no rules. Merge this example into the top level of your config to evaluate rules locally.

```json
{
  "alerts": {
    "enabled": true,
    "dry_run": true,
    "cooldown_s": 300,
    "webhook_url": "http://127.0.0.1:9109/alerts",
    "rules": [
      { "id": "down", "type": "consecutive_failures", "channel": "groq", "threshold": 3, "severity": "critical", "cooldown_s": 600 },
      { "id": "slow", "type": "p95_latency_ms", "channel": "*", "threshold": 1500 },
      { "id": "slow-start", "type": "ttft_ms", "channel": "*", "threshold": 800 },
      { "id": "quota", "type": "429_spike", "channel": "*", "threshold": 3, "window_cycles": 5, "severity": "critical" }
    ]
  }
}
```

Use unique lowercase rule IDs and either an existing channel ID or `*` for every channel. Severity defaults to `warning` and also accepts `info` and `critical`. A rule can override `cooldown_s` and narrow `window_cycles` to any integer from 1 through `probe.history_cycles`. The default window covers the full history.

| Rule | Fires when |
| --- | --- |
| `consecutive_failures` | The current channel failure streak reaches the threshold. |
| `p95_latency_ms` | P95 probe latency exceeds the threshold in milliseconds. |
| `ttft_ms` | P95 time to the first body byte exceeds the threshold in milliseconds. |
| `429_spike` | The number of HTTP 429 or `rate_limited` samples reaches the threshold. Each sample counts once. |

Each rule and channel pair fires independently. While the condition persists, the first evaluation at or after the cooldown sends a reminder and restarts the cooldown. Recovery resolves immediately. A relapse during cooldown stays inactive until the deadline. A percentile rule with no samples clears.

Run `fahg alerts` against saved state with the server stopped. Add `--json` for event and delivery details or `--dry-run` to force local evaluation. Dry runs and failed deliveries still advance saved cooldowns. Disabled alerts exit 0 with a note. A delivery failure exits 1. The server evaluates rules after every probe cycle and rechecks failure streaks on live updates.

To send notifications, set `dry_run` to `false` and provide a loopback HTTP webhook. Only `127.0.0.1`, `localhost` (pinned to IPv4 loopback) and `[::1]` are accepted. Embedded credentials and redirects are refused. Each POST batches firing and resolved events in a JSON object with `source`, `version` and `events`. Delivery has a five-second deadline. Without a webhook, delivery is skipped.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `unconfigured` | Missing or blank environment variable | Export the named variable in the server shell and restart. |
| `dead` with 401 | Rejected provider key | Replace the key, run `probe` and restart the server. |
| 503 before a call | No eligible model | Read `error.reasons`. Check tags, exact ID, cooldown and local rate limit. |
| 502 | Attempt budget or pool exhausted | Inspect `attempts` and test the failing channels with `probe`. |
| 400 or 413 | Invalid JSON or body over 10 MiB | Check the request and reduce large image inputs. |
| 404 on Messages or Responses | Unsupported API path | Use Chat Completions or an appropriate adapter. |
| Stream cuts off | Deadline or upstream disconnect | Check the server log and tune `policy.request_timeout_s`. |

## FAQ

**Does it issue keys or find free models?** You supply accounts and a model catalog. Providers control prices and availability.

**Can I force a health check?** Yes. The explicit `probe` command checks every configured channel even during cooldown. Run it with the server stopped to avoid competing state writes.

**What survives a restart?** Channel counters, breaker state and cooldowns are saved by atomic rename. The optional `policy.rate_limit_per_min` bucket is per process and starts full. Zero disables it.

## Honest limits

Keep the unauthenticated listener on loopback. Anyone who can reach it can use your quota. Fallback can send the same prompt to several providers and incur multiple charges. Probes consume requests too. A 2xx probe checks reachability, not model quality or future availability.

The gateway streams successful bodies as they arrive and stops at a complete SSE `[DONE]` event. It cannot replay a partial response. It does not enforce daily quotas, coordinate multiple processes or audit provider output for sensitive content. Upstream 4xx errors larger than 64 KiB are replaced with a short status message.
