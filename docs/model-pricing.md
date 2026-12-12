# AI Model Pricing Reference

Pricing for the AI models Listener.AI uses (or could switch to) for transcription, live captions, summarization, and the chat agent. Verified June 2026.

When prices drift, update the date in the cell and re-cite from the provider's own pricing page (not blogs).

## Models currently in production

| Use case | Provider config | Model | Pricing | Notes |
|---|---|---|---|---|
| Transcription (Gemini) | `geminiFlashModel` | gemini-3.5-flash-lite | $0.30/M input (audio and text), $2.50/M output | Default since 2026-12; replaces gemini-2.5-flash, which Google shut down 2026-12-01 and routes here. Speaker diarization works via prompt instructions. The quality judge uses the same model. |
| Summary (Gemini) | `geminiModel` | gemini-4-hydrogen | $1.50/M input, $7.50/M output | Default since 2026-12, replacing gemini-3.8-flash after a blind comparison on 11 real Korean meetings (won 10, about half the factual errors), at about 1.6x the output tokens. Native thinking on (`thinking_level` configurable via `geminiThinkingLevel`: low/medium/high, default medium). Output billing includes thought tokens. |
| Transcription (OpenAI API, explicit) | `transcriptionProvider=openai`, `openaiApiKey`, `openaiTranscriptionModel` | gpt-4o-transcribe-diarize (default) | $0.006/min, billed to the user's OpenAI API account | Native speaker labels; rejects `prompt`, so `knownWords` is dropped. Switch to `gpt-4o-transcribe` for glossary support without speaker labels; `gpt-transcribe` also takes a glossary but is Custom-only and unpriced (usage records $0, unknown model). |
| Summary + agent (ChatGPT plan) | `aiProvider=chatgpt`, `chatgptModel` | account-specific list from `GET /v1/models` | Counted against the user's ChatGPT Plus/Pro plan usage limits; no per-token charge to an API account | Sign in with ChatGPT. No `temperature`, `max_output_tokens`, or other unsupported Responses fields. Cannot process audio. |
| Live transcription (streaming) | `liveSttProvider`, `openaiLiveTranscriptionModel` | gpt-realtime-whisper or gemini-4-live | OpenAI: $0.017/min. Gemini: ~$0.005/min input audio | Auto mode tries OpenAI Realtime with a direct OpenAI API key, then Gemini Live, then chunked fallback. |
| Live translation (streaming captions) | `liveSttProvider`, `openaiLiveTranslationModel`, `liveTranslationLanguage` | gpt-realtime-translate or gemini-4-live-translate | OpenAI: $0.034/min. Gemini: $0.0053/min input audio + $0.0315/min output audio | OpenAI Realtime live translation requires a standard OpenAI API key; ChatGPT sign-in does not cover it. |
| Transcription (Soniox, opt-in) | `transcriptionProvider=soniox`, `sonioxApiKey` | stt-async-v6 | $0.10/hr ($0.00167/min) | Diarization, language identification, formatting and translation bundled at that price. Whole file in one job up to 300 min, so speaker ids stay consistent. |
| Live transcription (Soniox, opt-in) | `liveSttProvider=soniox`, `sonioxApiKey` | stt-rt-v6 | $0.12/hr ($0.002/min) | Explicit opt-in only, never chosen by `auto`. Diarization off in realtime by decision D5. |

## Provider notes

**Google Gemini** — API key via Google AI Studio or Vertex AI. Free tier exists for AI Studio but is rate-limited and not for production. No announced end-of-life for 2.5 Flash or 2.5 Pro as of May 2026.

**ChatGPT plan (Sign in with ChatGPT)** — official OAuth sign-in for open-source and locally run apps (<https://developers.openai.com/siwc>). Plan usage is available to ChatGPT Plus and Pro; Plus has a five-hour usage limit shared across all apps, Pro does not. Text only: the SIWC preview limitations exclude audio input, the Files API, and the transcription API. The earlier Codex OAuth provider (Codex CLI client via pi-ai, `chatgpt.com/backend-api`) was removed; see `docs/chatgpt-integration.md`.

**OpenAI Transcription** — standard API key (`openaiApiKey`), metered separately from any ChatGPT plan. A ChatGPT sign-in token is never used for `/v1/audio/transcriptions`. End-of-life: OpenAI's deprecations page (2026-08-26 entry) schedules `whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, and `gpt-4o-transcribe-diarize` for removal on 2027-02-26, naming `gpt-transcribe` or `gpt-live-transcribe` as replacements.

**Soniox (opt-in)** — separate account and API key at <https://console.soniox.com>, funded by the user; no free credits since 2025-10-27. It is billed separately from any ChatGPT plan, which is why both the batch and live paths are explicit opt-in and never reached by `auto`. Billed by audio duration with diarization and language identification included; see `docs/soniox-adoption-plan.md` for the evaluation gate and risks.

## Full pricing tables

### Gemini (Google)

All prices per 1M tokens unless noted.

| Model | Input | Output | Notes |
|---|---|---|---|
| gemini-4-hydrogen | $1.50 | $7.50 | Default summary model since 2026-12. GA 2026-11-12. 1M ctx, 64k max output, thinking levels low/medium/high/xhigh. Implicit caching only (no explicit cache); cache writes cost 1.25x input from 2027-01-12. |
| gemini-3.8-flash | $1.50 | $7.50 | Previous default summary model (2026-12, before 4 Hydrogen; needs pi-ai 1.x). Introductory $0.75/$3.75 through 2026-12-31. 1M ctx, 64k max output, thinking levels low/medium/high (no minimal). |
| gemini-3.6-flash | $1.50 | $7.50 | Previous default summary model (2026-12, before 3.8). Introductory $0.75/$3.75 through 2026-12-31. Same 1M ctx, 65k max output and thinking levels as 3.5 Flash. |
| gemini-3.5-flash-lite | $0.30 | $2.50 | Transcription default and quality judge since 2026-12. Audio input is billed at the text rate. GA 2026-07-21. |
| gemini-3.5-flash | $1.50 | $9.00 | Previous default; removed from AI Studio, the API id now routes to 3.6 Flash. GA 2026-05-19. Native always-on thinking; output billing includes thought tokens. 1M ctx, 65k max output. |
| gemini-2.5-pro (≤200k ctx) | $1.25 | $10.00 | Shut down 2026-12-01; Google routes it to gemini-3.8-flash. Previous default summary model. Context cache: $0.125/M/hr storage |
| gemini-2.5-pro (>200k ctx) | $2.50 | $15.00 | Same model, higher-context tier |
| gemini-2.5-flash (text/image/video in) | $0.30 | $2.50 | Context cache: $0.03/M/hr |
| gemini-2.5-flash (audio in) | $1.00 | $2.50 | Shut down 2026-12-01; Google routes it to gemini-3.5-flash-lite. Previous transcription default |

Batch tier: 50% of standard. Priority tier: ~1.8× standard. Source: <https://ai.google.dev/pricing> (verified 2026-05-13).

### OpenAI Chat / Codex

All prices per 1M tokens.

| Model | Input | Output | Notes |
|---|---|---|---|
| gpt-5.5 | $5.00 | $30.00 | Current Codex flagship. Cached input $0.50/M. |
| gpt-5.4 | $2.50 | $15.00 | Cached input $0.25/M |
| gpt-5.4-mini | $0.75 | $4.50 | Cached input $0.075/M |
| gpt-5.4-nano | $0.20 | $1.25 | Cached input $0.02/M |
| gpt-5 | $1.25 | $10.00 | Previous-gen flagship; no caching listed |
| gpt-4o | $2.50 | $10.00 | Legacy; still accessible. 4.1 family is OpenAI's recommended replacement. |
| gpt-4o-mini | $0.15 | $0.60 | Legacy; still accessible |
| gpt-4o-audio-preview | unverified | — | Not on the public pricing page as of May 2026; superseded by the realtime API |

Sources: <https://developers.openai.com/api/docs/pricing>, <https://developers.openai.com/codex/pricing> (verified 2026-05-13).

### OpenAI Transcription

Prices per audio minute (primary). Token-based alternative shown for reference.

| Model | $/min | Token alt | Speaker diarization | Notes |
|---|---|---|---|---|
| gpt-4o-transcribe | $0.006 | $2.50/M audio in, $10.00/M text out | No | Current default in Listener.AI. `prompt` = vocabulary/style hint, not instruction. |
| gpt-4o-mini-transcribe | $0.003 | $1.25/M audio in, $5.00/M text out | No | Cheaper, lower accuracy. |
| gpt-4o-transcribe-diarize | $0.006 | Same as gpt-4o-transcribe | **Yes** (`response_format: 'diarized_json'`) | Released 2025-10-18. No `prompt` support. `chunking_strategy: 'auto'` required for >30s audio. Known quirks: word skipping, occasional hallucinated speaker counts. |
| whisper-1 | $0.006 | — | No | Same price as gpt-4o-transcribe. |

Source: <https://costgoat.com/pricing/openai-transcription> (verified 2026-05-13), <https://platform.openai.com/docs/models/gpt-4o-transcribe-diarize>.

### Third-party transcription (with diarization)

For comparison only — none of these are wired into Listener.AI today, except Soniox, which is wired behind an explicit opt-in.

| Service / Model | Price | Korean | Diarization | Free tier | Source |
|---|---|---|---|---|---|
| AssemblyAI Universal-2 | $0.15/hr (~$0.0025/min) | Yes | +$0.02/hr | 185 hrs pre-recorded | <https://www.assemblyai.com/pricing/> |
| AssemblyAI Universal-3 Pro | $0.21/hr (~$0.0035/min) | Not yet | +$0.02/hr | 185 hrs pre-recorded | <https://www.assemblyai.com/pricing/> |
| Deepgram Nova-3 Multilingual | $0.0092/min pre-rec, $0.0058/min stream | Yes | +$0.0020/min | $200 credit | <https://deepgram.com/pricing> |
| Deepgram Nova-3 Monolingual | $0.0077/min pre-rec, $0.0048/min stream | n/a | +$0.0020/min | $200 credit | <https://deepgram.com/pricing> |
| Rev.ai Reverb | $0.20/hr (~$0.0033/min) | Yes | unverified | 5 hr credit | <https://www.rev.ai/pricing> |
| Rev.ai Reverb Turbo | $0.10/hr (~$0.0017/min) | Yes | unverified | 5 hr credit | <https://www.rev.ai/pricing> |
| Speechmatics (Pro tier) | from $0.24/hr (~$0.004/min) | Yes | not publicly itemized | 480 min/month | <https://www.speechmatics.com/pricing> |
| Soniox stt-async-v6 (wired, opt-in; v5 removed 2026-12-15) | $0.10/hr (~$0.0017/min) | Yes (4.4% WER on Korean FLEURS) | included | none since 2025-10-27 | <https://soniox.com/pricing> |
| Soniox stt-rt-v6 (wired, opt-in; v5 removed 2026-12-15) | $0.12/hr (~$0.002/min) | Yes | included | none since 2025-10-27 | <https://soniox.com/pricing> |

All verified 2026-05-13.

## Speaker diarization options

The Gemini path natively returns "참가자1: ... / 참가자2: ..." because `gemini-3.5-flash-lite` is a multimodal LLM and follows the system prompt. The OpenAI path through `/v1/audio/transcriptions` does not — `prompt` is documented as a vocabulary/style hint only. Three viable paths if speaker labels are needed on the OpenAI side:

1. **`gpt-4o-transcribe-diarize`** (default since this PR) — same endpoint, same price, native diarization. Loses the `prompt` parameter, so user glossaries (`knownWords`) can't be passed. Output is `{segments: [{speaker, start, end, text}]}` which we remap onto our `참가자N` convention.
2. **Post-process via the chat provider** — transcribe with `gpt-4o-transcribe` as today, then send the plain transcript to `gpt-5.5` with a "label by speaker" instruction. Adds one round-trip; quality drops for 3+ speakers since the model can only infer from conversational cues, not voice.
3. **Third-party API** (AssemblyAI / Deepgram / Speechmatics) — requires a separate API key and is billed separately. Highest accuracy but adds another account to manage.

### Known limitations of the diarize default

- **Cross-segment speaker incoherence.** We intentionally split long audio into 5-minute chunks and upload them in parallel — this is much faster than a single long upload for both Gemini and OpenAI. The diarize model re-numbers speakers per request, so "참가자1" in segment 1 is not guaranteed to be the same physical person as "참가자1" in segment 2. Each chunk is internally consistent. To merge speakers across chunks you would need to seed `known_speaker_references` from the first chunk and re-upload — not implemented today.
- **`knownWords` glossary is dropped.** The diarize model rejects the `prompt` parameter. Users who depend on vocabulary biasing should run `listener config set openaiTranscriptionModel gpt-4o-transcribe` to go back to the pre-diarize path (no speaker labels).
- **Word skipping + speaker count hallucination.** Reported by the OpenAI community at launch (Oct 2025). Language-agnostic, no Korean-specific benchmark.
- **No forced `language` hint.** We let Whisper's auto-detection (first ~30s) decide. Forcing `language: 'ko'` slightly improves accuracy for purely Korean audio but degrades English/code-switched sections (acronyms transcribed phonetically, e.g. "API" → "에이피아이"). Most meetings here are bilingual, so auto-detect wins on average.

For Korean meetings the data points are thin. AssemblyAI Universal-2 has confirmed Korean diarization with consistent speaker IDs across the whole recording, which is the obvious fallback if cross-chunk incoherence becomes a real problem.

## Sources

- [Google AI Pricing](https://ai.google.dev/pricing)
- [OpenAI API Pricing](https://developers.openai.com/api/docs/pricing)
- [OpenAI Realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription)
- [OpenAI Realtime translation](https://developers.openai.com/api/docs/guides/realtime-translation)
- [Sign in with ChatGPT](https://developers.openai.com/siwc)
- [OpenAI speech-to-text guide](https://developers.openai.com/api/docs/guides/speech-to-text)
- [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations)
- [OpenAI Transcription pricing aggregator](https://costgoat.com/pricing/openai-transcription)
- [gpt-4o-transcribe-diarize model card](https://platform.openai.com/docs/models/gpt-4o-transcribe-diarize)
- [AssemblyAI Pricing](https://www.assemblyai.com/pricing/)
- [AssemblyAI supported languages](https://www.assemblyai.com/docs/pre-recorded-audio/supported-languages)
- [Deepgram Pricing](https://deepgram.com/pricing)
- [Rev.ai Pricing](https://www.rev.ai/pricing)
- [Speechmatics Pricing](https://www.speechmatics.com/pricing)
