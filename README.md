# Alexa OpenCode

Voice proxy between an Echo Show device (custom Alexa skill) and a local
[OpenCode](https://opencode.ai) server. Spoken questions are forwarded to OpenCode;
answers come back as speech + APL screen text, with multi-turn session continuity.
This instance is configured for French (fr-FR), but nothing hardcodes the language.

## Architecture

![AlexaOpenCode — diagramme de flux](docs/alexa-opencode-flow.png)

```
Echo Show → Alexa Cloud → Tailscale Funnel (HTTPS)
  → Bun proxy :8787 /alexa/webhook
    → OpenCode server (Basic auth from service.json)
```

- `server.js` — HTTP server + Alexa request handling (launch/intent/session-end),
  answer timeout with "still working" fallback + background polling.
- `lib/opencode-client.js` — OpenCode API client; credentials read **live** from
  `~/.local/state/opencode/service.json` (password regenerates on every server start).
- `lib/session-store.js` — maps Alexa sessionId → OpenCode session id (5-min idle expiry).
- `lib/alexa-signature.js` — verifies Alexa request signatures against Amazon root CAs.
- `config.json` — port, applicationId, timeouts (see `config.example.json`).

## Setup

### 1. Configure

Copy `config.example.json` to `config.json` and fill in:

| Key | What it is |
|---|---|
| `applicationId` | Your skill's Application ID (Developer Console → your skill → Settings) |
| `publicBaseUrl` | Your HTTPS endpoint, e.g. a Tailscale Funnel URL |
| `webhookSecret` | A long random string — becomes part of the webhook URL |
| `workspaceDir` | Directory OpenCode works in (used to resolve relative image paths) |

### 2. Run the proxy

```powershell
# Start the proxy (signature check on)
bun server.js

# Test mode (skip signature verification):
$env:SKIP_SIGNATURE_CHECK="1"; bun server.js
```

### 3. Expose via Tailscale Funnel

```powershell
tailscale funnel --bg --yes 8787
```

Endpoints: `POST /alexa/webhook/<secret>` (Alexa; also accepts `?s=<secret>`),
`GET /img/<secret>/<token>` (images for APL responses), `GET /health`.

### 4. Alexa Developer Console

1. Create a custom skill in the console (this setup uses fr-FR).
2. **Interfaces**: enable **Alexa Presentation Language** and set the viewport profile
   to match your device (e.g. "Hub Landscape, Extra Large" for Echo Show 15).
   Required — without it the device gets no APL and `RenderDocument` is dropped.
3. **Endpoint**: HTTPS → `https://YOUR-FUNNEL.ts.net/alexa/webhook/YOUR-SECRET`,
   SSL verification enabled. Alexa Hosting (ARL): **No**. The path segment is the
   shared webhook secret (`config.webhookSecret`); use the path form, not `?s=…` —
   query strings may be stripped by Amazon, path segments always survive.
4. Interaction model: intent `AskOpencodeIntent` with slot `Query` of type
   `AMAZON.SearchQuery`.
5. **Build → switch to Development**, then enable the skill on your Echo device
   (or just say its invocation name — the Echo must be registered to the same account).

### Direct questioning without magic words (dialog management)

`AMAZON.SearchQuery` is a *phrase* slot — Amazon requires a carrier phrase in sample
utterances, so `{Query}` alone is rejected. The fix is **slot elicitation**: the skill
asks « Posez-moi une question ? » and sends a `Dialog.ElicitSlot` directive; the user's
next utterance goes straight into the slot, no carrier phrase needed. The proxy already
sends this directive on launch and after every answer (gated by `config.elicitQuery`).

On the device side you must declare the dialog block (the console simulator doesn't
enforce this — real Echo devices reject `Dialog.ElicitSlot` without it):

1. Console → your skill → **Build → Models** → open the interaction model in
   the **JSON editor**.
2. Keep at least one carrier-phrase sample so the intent can still be invoked fresh,
   e.g. `"demande {Query}"` and `"dis-moi {Query}"`.
3. Add a top-level `"dialog"` key next to `"intents"`:

```json
"dialog": {
  "intents": [
    {
      "name": "AskOpencodeIntent",
      "delegationStrategy": "SKILL_RESPONSE",
      "confirmationRequired": false,
      "elicitationRequired": true,
      "prompts": {
        "elicitSlotPrompt": "Que veux-tu savoir ?"
      },
      "slots": [
        {
          "name": "Query",
          "type": "AMAZON.SearchQuery",
          "elicitationRequired": true,
          "confirmationRequired": false,
          "prompts": {
            "elicitSlotPrompt": "Que veux-tu savoir ?"
          }
        }
      ]
    }
  ]
}
```

4. **Save Model** → **Build Model**.

Resulting flow: « Alexa, ouvre code assistant » → *« Bonjour… posez-moi une question »*
(mic open) → you ask directly → answer (voice + screen) → mic re-opens → next question
directly. Multi-turn chat, no trigger words after launch.

## Images in answers

When an OpenCode answer references a local image (markdown `![alt](path)` or a bare
file path), the proxy:

1. extracts it (max 3 per answer, PNG/JPEG/GIF/WebP, ≤15 MB), registers it under a
   random token, and strips the reference from the spoken + on-screen text;
2. Alexa says *« Voici l'image affichée à l'écran »* instead of reading a path;
3. the APL document renders it via `GET /img/<secret>/<token>` — answer text above
   the image(s) in a single column. Remote URLs are ignored: have OpenCode save
   fetched images to disk first (it does by default).

> **Echo Show 15 APL constraint (hard-won, do not regress):** the device's APL
> renderer rejects layouts built on `ScrollView` and/or `calc()` heights — they
> render title-only (content area blank) or fully black, and for images it never
> even fetches the source URL. Only plain column `Container`s with `Text`/`Image`
> children and vw/vh sizing are used in `aplDocument()`. Long answers are
> truncated on screen (~700 chars); voice still speaks the full answer.

Relative paths resolve against `config.workspaceDir`. Tokens live 1h in memory; only
files resolved from answers are ever served — the route has no filesystem access of
its own.

## Test locally

```powershell
bun scripts/test-webhook.js
```

Simulates Launch → Intent → follow-up (context continuity) → SessionEnded.
Run it against a proxy started with `SKIP_SIGNATURE_CHECK=1`.

## Security posture

The Funnel endpoint is public, so it has three layers:

1. **Webhook secret** — requests to `/alexa/webhook/<secret>` (or `?s=<secret>`,
   fallback) without the matching secret get 403. Obfuscation, not crypto.
2. **Alexa signature verification (strict)** — every request must carry valid
   `signature` / `signature-256` headers over the raw body, signed by a cert that
   chains to an Amazon Root CA with CN `echo-api.amazon.com`. Failed verification →
   403 (`config.signatureStrict: true`; set to `false` for log-only fallback).
   Note: Amazon's docs say the signed payload is body + cert PEM, but live requests
   verify against the **raw body alone** — that's what we check. Set
   `PROBE_SIGNATURE_VARIANTS=1` to re-log all payload variants if this ever breaks.
3. **Application ID check** — requests whose `applicationId` isn't ours are rejected.

Plus rate limiting per IP, and a 429 on abuse. On any signature failure the full
request is captured to `debug-last-request.json` for offline analysis.

## Notes / limits

- Alexa expects a response in ~8s; the proxy waits up to `answerTimeoutMs` (default
  9s) then replies "On it…" and delivers the answer on your next utterance — even
  across session boundaries, via a short-lived bucket keyed by user ID.
- Manual start — no Windows service yet.

---
*This project was developed with AI assistance: OpenCode (Qwen4 35B A3B UD).*