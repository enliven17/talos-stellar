# Circuit-breaker provider routing

HTTP retry helpers infer a circuit-breaker provider from the URL only when the caller does not pass an explicit provider. Resolution uses the parsed URL hostname; URL paths, query strings, fragments, credentials, and port numbers are ignored.

Recognized hosts are matched on DNS-label boundaries. The exact provider domain and its subdomains are accepted:

| Provider | Recognized domain |
| --- | --- |
| `groq` | `groq.com` |
| `openai` | `openai.com` |
| `discord` | `discord.com` |
| `telegram` | `telegram.org` |
| `x` | `x.com`, `twitter.com` |
| `stellar_horizon` | `horizon.stellar.org` |

For example, `api.groq.com` and `v2.api.groq.com` select `groq`, while `groq.com.attacker.test`, `box.com/groq.com`, and `box.com?next=x.com` do not. Unknown, empty, or malformed URLs retain the `talos_web_api` fallback.

Callers that need a non-standard host mapping should pass the provider explicitly to the shared HTTP helper rather than relying on URL substring matching.

Run the focused regression tests with:

```bash
cd packages/prime-agent
uv run pytest tests/test_circuit_breaker.py -q
```