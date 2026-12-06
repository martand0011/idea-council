# Idea Council — Setup

Facts checked **6 Dec 2026**. No key = mock mode (canned replies, full UI works).

## How provider selection works

The server reads API keys from environment variables and uses the **first provider
in the priority order below that has a key set**. Force one with `PROVIDER=<id>`.
If the forced provider has no key, the server falls back to mock mode and logs a
warning — it never silently uses a different provider.

| Priority | Provider | Why here |
|---|---|---|
| 1 | Groq | Free, no card, very fast, clear limits (30 RPM, 1,000 req/day) |
| 2 | Gemini (AI Studio) | Free, no card, most generous quota (~1,000–1,500 req/day), 1M-token context |
| 3 | OpenRouter | Huge model variety via `:free` models, but only 50 req/day unfunded |
| 4 | Mistral | ~1B tokens/month free, but throttled to ~1 request/sec |
| 5 | GitHub Models | Free with a GitHub token, but lowest caps and an 8,000-input-token limit |
| 6 | Cerebras | No permanent free tier anymore — paid, so last; still fully supported |

## Providers

### Groq — `GROQ_API_KEY`
- Signup / key: https://console.groq.com — **no card needed**
- Free limits: 30 RPM, 1,000 requests/day, 8K TPM, 200K tokens/day
- Default model: `openai/gpt-oss-120b` (override with `GROQ_MODEL`)
- Run: `GROQ_API_KEY=... node server.js`

### Google Gemini (AI Studio) — `GEMINI_API_KEY` (or `GOOGLE_API_KEY`)
- Signup / key: https://aistudio.google.com/apikey — **no card needed**, key never expires
- Free limits: Flash models ~15 RPM, 1M TPM, ~1,000–1,500 requests/day, 1M-token context
- Default model: first listed model whose id includes "flash", else `gemini-2.5-flash` (override with `GEMINI_MODEL`)
- Note: on the free tier, Google may use your data to improve its models.
- Run: `GEMINI_API_KEY=... node server.js`

### OpenRouter — `OPENROUTER_API_KEY`
- Signup / key: https://openrouter.ai/keys — **no card needed**
- Free limits: models ending in `:free` cost $0; 20 RPM, 50 requests/day (1,000/day after $10 lifetime credit purchase)
- Default model: `openrouter/free` (auto-router over free models; override with `OPENROUTER_MODEL`)
- Run: `OPENROUTER_API_KEY=... node server.js`

### Mistral — `MISTRAL_API_KEY`
- Signup / key: https://console.mistral.ai — **no card needed**, free "Experiment" plan, **phone verification required**
- Free limits: ~1 request/sec (the server throttles to 1 request per 1.1s), 500K TPM, ~1B tokens/month
- Default model: `mistral-small-latest` (override with `MISTRAL_MODEL`)
- Note: Mistral may use free-tier data for training unless you opt out in the console.
- Run: `PROVIDER=mistral MISTRAL_API_KEY=... node server.js`

### GitHub Models — `GITHUB_TOKEN`
- Signup / key: https://github.com/settings/tokens — **no card needed**; create a personal access token with the models permission. Catalog: https://github.com/marketplace/models
- Free limits: Low tier 15 RPM / 150 requests/day, High tier 10 RPM / 50 requests/day; **max 8,000 input tokens per request** (the server trims oversized prompts automatically)
- Default model: `openai/gpt-4o-mini` (override with `GITHUB_MODEL`)
- Run: `GITHUB_TOKEN=... node server.js`

### Cerebras — `CEREBRAS_API_KEY`
- Signup / key: https://cloud.cerebras.ai — **payment method required**: the free tier ended; new accounts get a one-time $5 credit, then pay-as-you-go
- Default model: `gpt-oss-120b` (override with `CEREBRAS_MODEL`)
- Run: `CEREBRAS_API_KEY=... node server.js`

## Mock mode (no key)

```bash
node server.js
```

Replies are canned so you can test the full UI. Re-running the same idea with a
real key is served from an in-memory cache (watch for the "cached" tag on cards),
so repeat runs cost nothing.
