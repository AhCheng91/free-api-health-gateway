# Free API Health Gateway

> The core here is free (MIT). The $5 [packaged skill](https://www.agensi.io/skills/free-api-health-gateway-for-claude-code-and-openai) on Agensi adds a Claude Code / Anthropic Messages endpoint, tier routing and daily reports.

**Free-tier LLM APIs are cheap and flaky. This is the 200-line layer that stops them from
breaking your agent: probe every channel, demote the ones answering 429, and fail over
in-flight so your client never sees an error.**

Zero dependencies. Node 20+. One JSON config. No keys in files, ever.

```sh
node bin/fahg.mjs probe   # who is alive right now, with latency and HTTP status
node bin/fahg.mjs serve   # OpenAI-compatible endpoint that always picks a live channel
```

---

## The problem

A free tier is a gift with a quota. You wire four of them into a project, and then:

- one answers `429` from 3 p.m. onward, and your agent dies mid-task;
- one retires a model id without notice and answers `404`;
- one accepts the key but returns `500` for a model the vendor is "upgrading";
- the only channel you can actually use is the slowest and lowest-rated one.

Retrying blindly makes it worse: a `429` means *stop asking*, and hammering a free endpoint
is how accounts get rate-limited harder.

## What this does

- **Probe the pool, not the prayer.** `fahg probe` hits every channel concurrently with the
  cheapest possible call (`max_tokens: 1`), classifies each answer, and prints one table:
  status, latency, HTTP code, last error.
- **429-aware cooldowns.** A rate-limited channel is benched with exponential backoff
  (20s → 40s → 80s … capped), jittered so your pool does not synchronise its retries.
  Success resets the counters.
- **Failover inside the request.** Your client sends one request to one local URL. If the
  chosen channel answers `429`, `5xx`, times out or drops the connection, the gateway cools
  it down and serves the same request from the next candidate. Streaming included.
- **A circuit breaker per channel.** Three consecutive failures open the breaker; after the
  reset window one half-open trial decides whether the channel is back. A permanently bad
  key stops costing you latency.
- **Score, don't round-robin.** Candidates are ranked by your rating minus latency minus
  recent-429 history, so a freshly rate-limited channel is demoted below a merely average
  one — the traffic goes where it will be answered.
- **Capability and tier routing.** Route only to models that can do what the request needs
  (`tools`, `json`, `vision`, context size) or to a tier you name (`auto`, `auto:<channel>`,
  or an exact model id).
- **State that survives restarts.** Cooldowns are written to `.fahg-state.json` (atomically,
  mode 0600, telemetry only), so a restart does not immediately re-hammer yesterday's dead
  channel.

## Quick start

```sh
git clone https://github.com/AhCheng91/free-api-health-gateway
cd free-api-health-gateway
cp config.example.json config.json     # list the free tiers you already have
export GROQ_API_KEY=... OPENROUTER_API_KEY=... CEREBRAS_API_KEY=...

node bin/fahg.mjs probe                # 1. check the pool
node bin/fahg.mjs serve                # 2. serve it on http://127.0.0.1:8787

# 3. point any OpenAI client at it
curl -s localhost:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="local-anything")
print(client.chat.completions.create(
    model="auto", messages=[{"role": "user", "content": "hi"}]
).choices[0].message.content)
```

Every answer tells you who served it:

```
x-fahg-channel: healthy
x-fahg-model: demo-good
x-fahg-attempts: 3
x-fahg-outcome: ok
```

## Architecture

```
   your app / agent
   (OpenAI client)
          │  POST /v1/chat/completions   {"model":"auto", ...}
          ▼
 ┌───────────────────────────────────────────────────────────────┐
 │  fahg  ·  127.0.0.1:8787                                      │
 │                                                               │
 │  candidates  =  score(channel, model)                         │
 │                 = rating − latency/500 − 429 history          │
 │                 filtered by: capability, tier, cooldown,      │
 │                 open breaker, local rate limit                │
 │          │                                                    │
 │          ├── attempt 1 ──► 429  ──► cooldown 20s  ─┐          │
 │          ├── attempt 2 ──► 500  ──► cooldown 40s  ─┤ breaker  │
 │          ├── attempt 3 ──► 200  ──► stream to client│ open at │
 │          └── attempts exhausted ──► 502 + reasons   │ 3 fails │
 └──────────┬─────────────────────┬────────────────────┬─────────┘
            │ Bearer <env key>    │                    │
            ▼                     ▼                    ▼
      free tier A           free tier B          free tier C
      (429 today)           (500s)               (healthy)
```

The client only ever sees `200` or a single `502` that lists what each channel said.

## A real run

The repo ships mock upstreams, so this is reproducible offline — no key, no network:

```sh
sh examples/run-demo.sh
```

```
### 1. probe every channel in parallel: who is alive right now?
CHANNEL     STATUS    LATENCY  HTTP  LAST ERROR
quota-gone  cooldown  21ms     429   free tier exhausted
flaky       cooldown  18ms     500   internal upstream failure
healthy     healthy   18ms     200   -

### 2. ...a request walks the two broken channels before it lands on the healthy one
{"id":"chatcmpl-ok-1", ..., "model":"demo-good",
 "choices":[{"message":{"role":"assistant","content":"Hello from the demo"}}]}
x-fahg-channel: healthy
x-fahg-attempts: 3

### 3. same request again: the bad channels are cooling down, not dialled at all
x-fahg-channel: healthy
x-fahg-attempts: 1

### 4. pool health and counters
{"totals":{"channels":3,"healthy":1,"cooldown":2,"total_ok":3,"total_failed":4,
           "total_429":2,"total_timeouts":0}, ...}
```

Note step 2: the 429 channel is rated **99** and the flaky one **90**, yet the flaky one is
tried first — a channel that just answered `429` carries a demotion, so the request is not
wasted on a quota that is already gone.

And the gateway log, which is all you need to debug a bad pool:

```
Failover from flaky (demo-flaky): outcome=server_error http=500 ms=43
Failover from quota-gone (demo-large): outcome=rate_limited http=429 ms=3
```

## How failover decides

| Upstream answer | What the gateway does |
| --- | --- |
| 2xx | served (JSON or SSE streamed straight through) |
| 429 | channel cooled down `base × 2^(n-1)`, ±20% jitter, capped; next candidate |
| 500–599 | same backoff on its own counter; next candidate |
| timeout / connection error | same; next candidate |
| 401 / 403 | cooled to the maximum — the key needs a human, not a retry |
| 404 | treated as a stale model id; cooled down; next candidate |
| other 4xx | **returned to your client as-is**, channel stays healthy (bad request ≠ bad channel) |
| every candidate failed | `502` whose `attempts[]` lists channel, HTTP status, outcome and ms |

A request that names an exact model only rides channels hosting that model. `"model":"auto"`
routes across everything; `"model":"auto:groq"` prefers `groq` but keeps the rest as fallback.

## Commands

| Command | What it does |
| --- | --- |
| `fahg probe [--json] [--out f]` | probe all channels concurrently; table or JSON; exit 1 if nothing is healthy (CI-friendly) |
| `fahg serve [--port n]` | start the gateway, background-probe every `probe.interval_s` |
| `fahg report [--format md\|json]` | health + counters from saved state, as a Markdown table |
| `fahg models` | the routable catalog: channel, model, tier, context, tags, status |
| `--config <f>` / `--state <f>` | config and state paths (defaults `config.json`, `.fahg-state.json`) |

Endpoints while serving: `POST /v1/chat/completions`, `GET /v1/models`,
`GET /healthz` (per-channel status, breaker, cooldown), `GET /stats` (counters + report).

## Config

`config.example.json` is a working three-provider starting point. The shape:

```json
{
  "port": 8787,
  "probe":  { "method": "chat", "timeout_ms": 8000, "interval_s": 300, "concurrency": 4 },
  "policy": { "cooldown_base_s": 20, "cooldown_max_s": 600,
              "breaker_threshold": 3, "breaker_reset_s": 120, "max_attempts": 4 },
  "channels": [
    {
      "id": "groq",
      "base_url": "https://api.groq.com/openai/v1",
      "api_key_env": "GROQ_API_KEY",
      "models": [{ "id": "llama-3.3-70b-versatile", "tier": "general",
                   "context": 131072, "tags": ["tools", "json"], "rating": 60 }]
    }
  ]
}
```

- `api_key_env` names the environment variable holding the key. Config files that try to put a
  credential in `headers` are **rejected** at load time.
- A channel whose env var is unset is reported `unconfigured` and gets no traffic — you can
  keep a config for a tier you have not signed up for yet.
- `rating` is yours: the gateway does not benchmark anything. Bad ratings give bad routing.

## Tests

```sh
npm test        # = node --test test/*.test.mjs   → 51 tests, 0 dependencies
```

The suite runs the real gateway against a mock upstream (`test/mock-upstreams.mjs`) that can
answer `200`, `429`, `500`, `401`, `400` or hang forever, and asserts the behaviour that
matters: a `429` channel is hit exactly once, a cooldown short-circuits the next request,
streams pass through as SSE, `max_attempts` is respected, a missing key never gets traffic,
and no key-shaped string ever reaches the state file or the logs.

## Honest limits

- **You supply the free tiers.** No key, no account, no scraping — the example config lists
  Groq, OpenRouter and Cerebras, and their model ids change, so verify them.
- **OpenAI-compatible wire only.** Anything speaking `/chat/completions` works (most free
  tiers do, including Gemini through its OpenAI-compatible base URL). Anthropic-native
  `/v1/messages` is not translated here.
- **Cooldowns are time-based, not quota-aware.** A channel whose daily quota is gone will be
  retried once per cooldown window and fail again. That is one wasted request; modelling each
  vendor's private quota rules is not worth it. Raise `cooldown_base_s` to waste fewer.
- **No auth on the local port.** It binds `127.0.0.1`. Any local process can use it, and
  therefore your quota. Do not expose it to a network without your own auth in front.
- **In-memory rate limiting.** `rate_limit_per_min` is a per-process token bucket; use one
  process, or accept drift.

## License

MIT.

---

### Want the production version?

This repo is the open-source core: probe, score, fail over, cool down.

The **full skill** adds what a daily driver needs — an **Anthropic `/v1/messages` front
door** so Claude Code can use your free tiers (plus the OpenAI `/v1/chat/completions` door
OpenCode, Magpie and every SDK already speak), automatic **tier routing** (reasoning /
coding / general, by header, model alias or inference), per-day metrics and a **daily health
report** with "what to do next" recommendations, tool-call translation both ways, and a
`doctor` command that says exactly which channel is misconfigured.

→ **[Free API Health Gateway — full skill ($5 on Agensi)](https://www.agensi.io/skills/free-api-health-gateway-for-claude-code-and-openai)**

The open-source core here stays free and MIT-licensed either way.
