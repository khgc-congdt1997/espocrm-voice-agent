# Putting the demo online for free

The demo needs four things. Each has a free option:

| Piece | Free service | Card needed? | What to know |
|---|---|---|---|
| The CRM | EspoCRM public demo (`demo.us.espocrm.com`) | - | Shared with the public; may reset. |
| AI model (decides what to do) | **Groq** free tier, `openai/gpt-oss-120b` (or Google Gemini where it's available) | No | Groq caps tokens per minute, so the app keeps each request small (see below). Gemini's free API is not offered in every country; it answers "User location is not supported" there. |
| Speech-to-text | **Groq** free tier, Whisper Large v3 Turbo | No | Fast. The daily limits are far more than a demo needs. |
| The agent's voice | The visitor's **browser** (built-in speech) | - | No key, no limits. Sounds more robotic than OpenAI's voices; Chrome's "Google" voices are the best. |
| Hosting + public HTTPS link | **Your computer + a Cloudflare Quick Tunnel** | No (no account either) | The link works only while your computer is on and the window is open. |

> **Hugging Face Spaces is no longer an option:** Docker Spaces have needed a paid plan since July 2026. The free container hosts that need no card (Render, Koyeb and similar) give 512 MB of RAM and a fraction of a CPU. That is too little for the headless Chrome this demo runs on the server, which needs about 1 GB.

---

## Option 1: Free link from your own computer (about 10 minutes)

1. **Get a free Groq key** (no card): https://console.groq.com/keys, then *Create API key*. One key covers both the model and speech-to-text.
2. **Configure:**
   ```bash
   npm install
   cp .env.example .env     # put the key in GROQ_API_KEY and set LLM_PROVIDER=groq
   ```
   To use Gemini as the model instead, also set `GEMINI_API_KEY` (from https://aistudio.google.com/apikey) and `LLM_PROVIDER=gemini`.
3. **Install cloudflared** (free, no account needed):
   - macOS: `brew install cloudflared`
   - Windows: `winget install --id Cloudflare.cloudflared`
   - Linux: download it from Cloudflare's *Downloads* page
4. **Start the demo with a public link:**
   ```bash
   npm run share
   ```
   It starts the demo server, opens the tunnel and prints the link to send, for example:
   `https://random-words.trycloudflare.com/?key=Xy12…`. The `?key=` part is a generated password; without it the link shows "needs a valid access key".
5. **Keep it running** while reviewers might use it:
   - macOS: run `caffeinate -dimsu npm run share` instead, so the Mac doesn't sleep.
   - Windows: in *Settings -> System -> Power*, set sleep to *Never* while plugged in.
   - Every new run gets a **new link**. If you restart, send the new one.

**Test it yourself first.** Open the link on your phone using mobile data (not your Wi-Fi), tap **Start the demo**, allow the microphone, and go through the scenarios in the README.

## Option 2: Always-on and free (Oracle Cloud "Always Free" VM)

Use this if reviewers may open the link days later and you can't keep your computer on. Oracle's Always Free tier includes an Arm VM with plenty of RAM. **Sign-up requires a card for identity verification**, but Always Free resources are not charged.

1. Create an *Always Free* **Ampere (Arm) VM** with Ubuntu 24.04, 2 OCPU and 8 to 12 GB RAM. If a region reports "out of capacity", try another availability domain.
2. SSH in and run:
   ```bash
   sudo apt-get update && sudo apt-get install -y git curl tmux
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
   curl -L -o cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64.deb && sudo dpkg -i cloudflared.deb
   # copy the project over (scp the zip, or git clone your repo), then:
   cd espocrm-voice-agent && npm ci && npx playwright install --with-deps chromium
   cp .env.example .env && nano .env      # GROQ_API_KEY, LLM_PROVIDER=groq, and add BROWSER_CHANNEL= (empty)
   tmux new -s demo 'npm run share'       # detach with Ctrl-b d; the printed link stays up
   ```
   No firewall ports need opening, because the tunnel connects outwards.

---

## Free-tier notes

- **Rate limits.** Groq's free tier allows 8,000 tokens per minute for `gpt-oss-120b`, and one spoken request can take 3 to 6 model calls (one per step). Early versions sent the whole conversation every time, with a full screen description in each old message, so a session grew past 8,000 tokens in about six minutes and every request after that was rejected (HTTP 413). Now only the latest screen description is sent in full, old tool results are shortened, and the oldest exchanges are dropped once a request would pass `LLM_MAX_CONTEXT_TOKENS` (4,500 on Groq). A typical request is 2,000 to 3,500 tokens. `npm run share` allows **2 visitors at once** (`MAX_SESSIONS`). If you see "LLM 429" in the panel, the app has already waited and retried, then tried `GROQ_FALLBACK_MODELS`.
- **Voice quality.** The free voice comes from the visitor's browser. If you can spend a few dollars later, set `OPENAI_API_KEY`: model, transcription and voice then all switch to OpenAI automatically. In the meantime, ask reviewers to use headphones, because browser speech is harder to filter out of the microphone.
- **Model names** change often. If you get "LLM 404", set `GROQ_MODEL` (or `GEMINI_MODEL`) to a model listed in that provider's console.

## If you can spend a few dollars

The same project deploys as a Docker container (`Dockerfile`, `fly.toml` included) to any host with about 2 GB RAM, HTTPS and WebSockets:
- **Railway:** run `railway up`, then add the variables and run `railway domain`.
- **Fly.io:** run `fly launch --copy-config`, then `fly secrets set …` and `fly deploy`.

Set `DEMO_ACCESS_KEY` and the API keys as secrets.
