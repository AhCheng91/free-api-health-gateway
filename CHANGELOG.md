# Changelog

## 0.3.0

- Add optional SSE chat probes with first-byte and first-token timing, chunk throughput, completion markers and retryable truncation and malformed event failures.
- Store bounded probe history and alert transitions in the compatible version 1 state file. Add `fahg heatmap`, latency and TTFT percentiles, success rates and HTTP outcome counts.
- Add `fahg alerts` with four rule types, per-channel cooldowns, reminders, recovery events and dry-run or loopback-only webhook delivery.
- Serve a self-refreshing `/dashboard`, include the heatmap in `/stats` and Markdown reports, and support standalone HTML and text exports.
- Expand the CLI documentation, loopback examples, mock streams and integration tests.

## 0.2.0

- Cap jittered backoff, allow fractional per-minute limits and reserve a single half-open trial.
- Keep periodic probes from overlapping or replacing newer state. Startup checks now honor persisted cooldowns. Manual probes can still force a check.
- Reject unknown config fields, unsafe URLs, credential headers, invalid model header values and unsupported or malformed CLI flags. Refuse upstream redirects.
- Store generated error descriptions instead of provider text. Bound forwarded client errors and redact the channel key. Recover from malformed state fields.
- Return 405 for incorrect methods, 413 for oversized bodies and 400 for invalid model types. Strip local routing hints before forwarding.
- Stop at a complete SSE terminator. Count broken streams as failures and cancel disconnected clients without replaying a response.
- Include the mock server in the package and run the offline demo on temporary ports.

## 0.1.0

- Initial OpenAI Chat Completions gateway, health checks, selection, failover and reports.
