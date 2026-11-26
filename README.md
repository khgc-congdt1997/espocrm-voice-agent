# EspoCRM voice guide

A voice agent that sits next to a first-time EspoCRM user and **creates a Contact with them, out loud, in the real EspoCRM UI**. You talk; it answers, moves a visible cursor to each control, says what it is about to do, does it, and checks the screen to confirm it worked. You can interrupt at any point: correct a name before it clicks Save, ask what a field is for, or change your mind.

- **Workflow:** create a Contact (name, email, phone, company, address) and save it. The same tools also handle editing an existing record, such as moving an opportunity to another stage, but Contact creation is the polished path.
- **Target:** the public demo at `https://demo.us.espocrm.com/`, or any recent EspoCRM instance (developed and tested against 10.1.4, the current release).
- **Stack:** TypeScript, Playwright (real Chrome), speech-to-text, text-to-speech and an LLM with tool calling. It runs on free tiers (Groq for the model and for Whisper speech-to-text, the browser's built-in voice) or on OpenAI for the best voice quality. Gemini and Claude also work as the model.

---

## Try it

```bash
npm install            # also downloads Playwright's Chromium
cp .env.example .env   # free: GROQ_API_KEY + LLM_PROVIDER=groq, or paid: OPENAI_API_KEY
npm start              # local: opens Chrome on your machine
npm run share          # public link: hosted mode + free Cloudflare tunnel (see DEPLOY.md)
```

A Chrome window opens on EspoCRM, signs in to the demo, and shows a voice panel in the bottom-right corner. The microphone turns on automatically. **Use headphones.** The agent has echo protection, but headphones make interrupting it much more reliable.

You can also type in the panel, which helps in a noisy room. The ■ button stops the agent.

### What to try (the three things you'll check)

| You say | What should happen |
|---|---|
| "Can you show me how to add a contact?" | It explains, opens **Contacts** from the left menu and clicks **Create Contact**, pointing at each before clicking, then asks who to add. |
| "Jane Cooper, jane at stratabiz dot com, she works at Stratabiz." | It types the name and email (you can watch the typing) and links the existing **Stratabiz** account through the autocomplete. Each value is read back from the page to confirm it. |
| Just before it saves: **"wait, it's Jayne with a y"** | It stops talking at once, the Save click is cancelled, and it changes *only* the first name, reads the form back again and asks before saving. |
| Halfway through: "what's the Accounts field for?" | It points at the field, answers in a sentence, and offers to carry on from where it was. |
| "Yes, save it." | It clicks Save, waits for the outcome, and describes what the saved record page shows. The record stays open on screen. |
| Name someone who already exists (e.g. "John Smith") | EspoCRM's "might already exist" warning appears. The agent tells you, says nothing has been saved yet, and asks what to do. |
| "Link her to Wayne Enterprises" (no such account) | It says that account doesn't exist in the CRM and that it can't create companies in this demo, then offers alternatives. |
| "Send her a welcome email." | It says this is outside what it can do here instead of pretending. |

Every session writes a trace to `runs/<timestamp>/` (see [Debugging a failed interaction](#debugging-a-failed-interaction)).

### Hosted mode (a link you can share)

`npm run serve` starts the same agent as a web app. The CRM browser runs on the server and is streamed live to the visitor's page (Chrome DevTools screencast, JPEG frames over a WebSocket). The voice panel, microphone, voice detection and audio playback run in the visitor's browser. Visitors can also click, scroll and type in the streamed CRM to check the result themselves, and the agent sees what they changed on its next turn.

Each visitor gets their own browser context and conversation. The server enforces a seat limit (`MAX_SESSIONS`, default 3), an idle timeout (6 min) and a maximum session length (20 min). If `DEMO_ACCESS_KEY` is set, the link only works with `?key=<that value>`, so a leaked URL can't spend your API credit. Deployment steps are in [DEPLOY.md](DEPLOY.md).

---

## How it works

```
Chrome (Playwright), on the EspoCRM page
  overlay.js        injected panel: mic -> VAD -> 16 kHz WAV, audio playback (stops on barge-in),
                    cursor + highlight ring, transcript
  page-scripts.js   reads fields, buttons, dialogs and errors from the DOM
        |
        |  exposeBinding / page.evaluate
        |
Node
  Session           turn controller: interruption ledger, save gate, trace.jsonl
  STT               Whisper (Groq) or gpt-4o-mini-transcribe, prompted with the words on screen
  LLM tool loop     tools -> EspoDriver (Playwright actions, each one checked on the page)
  TTS               browser voice, or gpt-4o-mini-tts (prefetched)
```

**One turn:**

1. The overlay's voice activity detector (VAD) notices speech and immediately tells Node. If the agent is talking, playback stops locally right away, without waiting for a round-trip, and the running turn is cancelled.
2. When the user stops talking (750 ms of silence), the audio is transcribed. The transcription prompt includes the labels and values on screen, which helps it spell names like "Nguyen" or "Acme Corporation" correctly.
3. The model receives what the user said, a short text description of the current screen, a list of actions completed so far, and, if it was just interrupted, a factual note about what happened.
4. It answers by calling tools, one at a time (parallel tool calls are disabled):
   `navigate`, `click`, `fill_fields`, `point_at`, `read_screen`, `review_form`, `save_record`.
5. Each UI tool **points first, speaks second, acts third, then checks.** The cursor moves to the target and the narration is spoken. Only then is the action performed, and the result is read back from the page (the value in the field, the new URL, the dialog that opened).

### Design choices, and why

**Separate speech-to-text, model and text-to-speech instead of one speech-to-speech model.** The hard part here isn't conversation; it's keeping speech and screen in sync and knowing exactly what was said and done when someone interrupts. With separate stages I control when each sentence starts and when the action after it runs. I also get exact text for what the agent said and what it heard, which the trace depends on. The cost is latency. Expect a second or two from the end of your sentence to the agent's first word; the panel shows the exact breakdown after every turn. Narration audio is fetched ahead of time while the previous sentence plays, which hides part of that delay between steps.

**Narrate, then act.** The `say` text for an action is spoken *before* the click. That's how a person teaches, and it gives you a window to object. If you start talking during the narration, or in the short pause after it (250 ms, or 400 ms before Save), the action is cancelled, never half-done. An action that has already started (typing a field) is allowed to finish, so the form is never left with half-typed text.

**The screen is the source of truth, not the model's memory.** Tools return what the page shows *after* the action. `fill_fields` types like a person (click, select all, type) and then reads the value back. `save_record` waits for one of four definite outcomes: the record page opened, a dialog appeared, a validation error, or a server error from the network log. It never reports success just because the click went through. The prompt tells the model to report only what tool results confirm.

**Save is gated in code, not just in the prompt.** `save_record` is refused unless:
1. `review_form` has read the form from the page,
2. nothing on the form changed since that review, and
3. the user has spoken since the review, meaning they had a chance to object.

A correction after the review therefore forces a fresh review and confirmation. Buttons in a dialog that EspoCRM raised during Save (such as **Create** on the duplicate warning) can't be clicked until the user has answered. The one exception is an explicit "just save it, don't ask" (`preauthorized`), which is logged.

**Interruptions are written down, not guessed.** Each turn records what was spoken (and whether it was cut off) and which actions finished, failed or were cancelled. The next model call starts with a note such as:
`[You were interrupted (user started speaking). What you said before that: "Great, I'm clicking Save…" (cut off part-way). No actions happened in that turn. Cancelled before running (NOT done): click Save.]`
This is what lets the agent say accurately what it did, and what it didn't.

**Noise and echo don't derail it.** A cough or a too-short sound that stopped the agent makes it *resume* with what it was saying instead of waiting in silence. If the transcript closely matches the agent's own recent sentence and started while the agent was speaking (its voice leaking from the speakers into the mic), it is treated as echo rather than an instruction. This check uses ordered word triples, because real answers often reuse the agent's words ("yes, create it anyway").

**The page is read from the HTML (DOM), not from screenshots.** `page-scripts.js` turns the form into a compact list: field id, label, current value, whether it's required, its options, and whether it links to another record. Composite fields like name and address are split into parts. Fields are discovered rather than hard-coded, so a different layout on the demo instance, extra custom fields, or another record type such as Opportunity works without code changes. This is fast (no vision model call on every step) and exact about values. The trade-off is in the limitations below.

**A guide, not just an autopilot.** A visible cursor and highlight ring show where things are. "Show me" leads to more explanation, while "just do it" leads to faster, quieter steps (both through the prompt).

---

## Testing

The tests run against a local EspoCRM (10.1.4, the latest release) rather than the shared public demo. `docs/local-espocrm/setup.sh` installs one with PHP's built-in server and PostgreSQL, and seeds three accounts plus an existing "John Smith" for the duplicate case.

```bash
ESPO_URL=http://127.0.0.1:8080/ npm test
```

| Suite | What it proves |
|---|---|
| `test:driver` | Browser layer only. Signs in, navigates, opens the form, fills every field type (text, the salutation dropdown, email, phone, account autocomplete, address), rejects an empty save, surfaces the duplicate warning, reports an account that doesn't exist and leaves the input clean, saves, and checks the record page. |
| `test:vad` | Real microphone path. Chrome's fake capture device plays a generated WAV (silence, then a speech-like signal, then silence); the test checks the VAD sends a correctly sized utterance and the transcript reaches the model. |
| `test:web` | Hosted mode. A second browser opens the link: a wrong key is rejected, the session starts, live frames are drawn, the greeting audio arrives, the seat limit holds, a typed request creates a real contact, and a click by the visitor inside the streamed CRM works and is seen by the agent. |
| `test:e2e:free` | The same conversation on the free setup: Gemini-style API (rejects requests that drop a thought signature), a rate-limit error on the first call that must be retried, Groq for speech-to-text, and browser speech. |
| `test:e2e` / `:anthropic` | Full pipeline with a **scripted model** (a mock of the OpenAI and Anthropic APIs that rejects malformed tool-call histories, as the real APIs do). Covers: guided creation; save refused without a review; **barge-in during the Save narration cancels the click** and the model is told so; a correction changes only the right field; save refused after an edit; the agent can't click through the duplicate warning until the user answers; the record is really in the database; a noise interruption resumes; the agent's own voice isn't taken as an instruction. |

The scripted model tests the *plumbing and guardrails* deterministically. Whether a real model makes good decisions is checked by running the scenarios in the table above against the live demo.

## Debugging a failed interaction

```bash
npm run trace                 # latest run
npm run trace -- runs/<id>    # a specific run
```

Each turn prints what was **heard** (with STT time), what the **model** decided, each **action** with its verified result, interruptions with what was cancelled, and latency. Screenshots are saved at each save attempt and on errors. Reading a failed turn from top to bottom usually shows which stage went wrong:

- **Misheard:** the `HEARD` line is wrong, even though the model acted sensibly on it.
- **Misunderstood:** `HEARD` is right, but the model's tool choice or arguments are wrong.
- **Wrong action:** the arguments are right, but the action result shows `NOT DONE` or `ERROR`, or the wrong element got the cursor.
- **Misread the screen:** the screen description in the action result disagrees with the screenshot.
- **Too slow:** the `latency:` line splits the delay into STT, model, and time to the first word.

### What real conversations turned up

The scripted tests pass, so these all came from talking to the live demo on the free stack (Groq `gpt-oss-120b`, Groq Whisper, browser voice), then reading the traces.

| What happened | Stage | Cause | Change |
|---|---|---|---|
| After about six minutes every reply failed with `LLM 413 ... Requested 8526`. | Model request | Each old message kept its full screen description, so the request grew by 200 to 400 tokens a turn and passed Groq's 8,000 tokens-per-minute cap. Once over, no request could ever succeed. | Only the newest screen description is sent in full, old tool results are cut short, and the oldest exchanges are dropped past a budget. Requests now stay around 1,700 to 2,600 tokens. |
| It read `**Mr. John Doe**` and a bulleted list out loud. | Speech output | The model ignored "no markdown" in the prompt. | Text is cleaned before it is spoken or shown, and broad questions get two or three examples in one sentence. |
| It said "Click Create Contact at the top right" and stopped. Another time: "First, I'll open Contacts", then nothing. | Wrong action | The model described the step instead of calling the tool. | Prompt rule: never announce a step without calling its tool in the same reply. Re-run: it navigated and clicked on its own. |
| Silence and room noise came back from Whisper as "Thank you." several times. | Misheard | A known Whisper habit on near-silent audio. | Already filtered as noise; the trace shows each one as `ignored non-speech`. |
| "She works at Acme" linked nothing. | Screen/data | The public demo has no Acme account (the local test database did). | The agent said so and asked what to do instead of claiming it linked. The suggested script now uses Stratabiz, which exists. |
| Some replies took 10 to 20 s. | Too slow | Free-tier rate limit: the app waited out the cap twice before trying the other model. | On a rate limit it now switches models immediately. Still slow when both are capped (see below). |

---

## Where it falls short

- **Latency.** Separate stages with a model that isn't streamed means a noticeable pause before the first word, and each narrated step takes a few seconds because the narration finishes before the click. Next steps: stream model tokens into TTS sentence by sentence, use streaming STT (OpenAI Realtime transcription or Deepgram) so the transcript is ready when you stop talking, and make end-of-turn detection adaptive: 750 ms of silence is slow for "yes", but needed for someone spelling an email.
- **Free-tier limits.** On Groq's free tier each model allows 8,000 tokens per minute, and one request is about 2,000 to 2,600 tokens. A quick run of steps (open, click, fill, review) can hit the cap on both models, and that reply then waits up to 8 s. A paid tier, or OpenAI, removes this.
- **VAD is energy-based.** It's simple and has no dependencies, but loud background noise can trigger it. Silero VAD in the browser would be the upgrade. Echo cancellation relies on Chrome's built-in processing plus the echo check above. Headphones are still the reliable setup.
- **Reading the HTML misses visual problems.** If something looks wrong but the HTML is correct (overlapping popups, a CSS-hidden error), the agent won't notice. A screenshot check on failures only would catch most of these without slowing every step.
- **Spelling over voice.** Names and emails are where STT fails most. The agent shows values on screen and asks when unsure, but there is no "spell it letter by letter" mode yet.
- **One workflow, done properly.** Other record types work through the same generic tools (an opportunity stage change was verified against EspoCRM 10), but the prompt's step-by-step knowledge only covers Contacts. A new workflow would need a short description in the prompt and a scenario in the tests.
- **The public demo is shared.** Other people's test records can trigger the duplicate warning, which the agent handles. The demo may also reset or be slow. Timeouts are generous, and a failed login falls back to "please sign in in this window".

## Configuration

See `.env.example`. With only `GROQ_API_KEY` set, the app uses the free setup: Groq for the model and Whisper speech-to-text, and the browser's voice. Groq's free tier caps tokens per minute, so the conversation sent to the model is compacted (only the latest screen description in full, older tool results shortened, oldest exchanges dropped past `LLM_MAX_CONTEXT_TOKENS`). Gemini works too (`GEMINI_API_KEY`, `LLM_PROVIDER=gemini`) where Google offers its free API. Common options:

- **Use Claude as the model:** set `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`. Speech still uses `OPENAI_API_KEY`.
- **No keys for speech:** set `STT_PROVIDER=webspeech` and `TTS_PROVIDER=browser` to use Chrome's built-in recogniser and voices. These are lower quality; use Google Chrome with `BROWSER_CHANNEL=chrome`.
- **Model names:** `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT`, `ANTHROPIC_MODEL`, `STT_MODEL`, `TTS_MODEL`, `TTS_VOICE`.
- **Pacing:** `TYPING_DELAY_MS` and `PRE_ACTION_GRACE_MS`.

## Layout

```
src/index.ts              local mode: launch Chrome, sign in, inject overlay, wire the bridge
src/server.ts             hosted mode: HTTP + WebSocket server, per-visitor browser context, live screencast, input forwarding
public/                   hosted viewer page (live CRM canvas + docked voice panel)
src/agent/session.ts      turn controller: tool loop, narrate then act, barge-in, save gate, ledger
src/agent/prompt.ts       system prompt + tool schemas
src/browser/espo.ts       EspoDriver: read screen, navigate, click, fill (per field type), save (outcome detection)
src/browser/page-scripts.js   in-page reader for EspoCRM's DOM
src/overlay/overlay.js    voice panel, mic + VAD, playback, cursor/highlight
src/voice/openai-audio.ts STT + TTS
src/llm/llm.ts            OpenAI / Anthropic adapters (one internal format)
src/tools/trace-view.ts   trace pretty-printer
src/tools/share.ts        npm run share: hosted mode + Cloudflare Quick Tunnel, prints the public link
test/                     driver, VAD and end-to-end tests + API mock
docs/local-espocrm/       local EspoCRM for tests
```
