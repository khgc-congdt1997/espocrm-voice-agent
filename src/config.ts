import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Tiny .env loader (no dependency). Existing environment variables win. */
function loadDotEnv(path = resolve(process.cwd(), '.env')) {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    else val = val.replace(/(^|\s+)#.*$/, '').trim(); // inline comment
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv();

const env = (k: string, d = '') => (process.env[k] ?? d).trim();

export type LlmProvider = 'openai' | 'anthropic' | 'gemini' | 'groq';
export type SttProvider = 'openai' | 'groq' | 'webspeech';
export type TtsProvider = 'openai' | 'browser';

const strip = (u: string) => u.replace(/\/+$/, '');
const openaiKey = env('OPENAI_API_KEY');
const anthropicKey = env('ANTHROPIC_API_KEY');
const geminiKey = env('GEMINI_API_KEY');
const groqKey = env('GROQ_API_KEY');
const openaiBase = strip(env('OPENAI_BASE_URL', 'https://api.openai.com/v1'));
const groqBase = strip(env('GROQ_BASE_URL', 'https://api.groq.com/openai/v1'));
const geminiBase = strip(env('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta/openai'));

// Defaults follow whichever keys are present. OpenAI first (best quality), then the free tiers.
const llmProvider = (env('LLM_PROVIDER') ||
  (openaiKey ? 'openai' : anthropicKey ? 'anthropic' : geminiKey ? 'gemini' : groqKey ? 'groq' : 'openai')) as LlmProvider;
const sttProvider = (env('STT_PROVIDER') || (openaiKey ? 'openai' : groqKey ? 'groq' : 'webspeech')) as SttProvider;
const ttsProvider = (env('TTS_PROVIDER') || (openaiKey ? 'openai' : 'browser')) as TtsProvider;

/** Settings for providers that speak the OpenAI chat-completions protocol (OpenAI, Gemini, Groq). */
function compatFor(p: LlmProvider) {
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  if (p === 'gemini')
    return {
      baseUrl: geminiBase,
      key: geminiKey,
      // Aliases that Google keeps pointed at the current Flash models (exact model IDs change often).
      model: env('GEMINI_MODEL', 'gemini-flash-latest'),
      fallbackModels: list(env('GEMINI_FALLBACK_MODELS', 'gemini-flash-lite-latest')),
      reasoningEffort: env('GEMINI_REASONING_EFFORT', 'low'),
      parallelToolCalls: false as boolean | null, // null = don't send the parameter
    };
  if (p === 'groq')
    return {
      baseUrl: groqBase,
      key: groqKey,
      model: env('GROQ_MODEL', 'openai/gpt-oss-120b'),
      fallbackModels: list(env('GROQ_FALLBACK_MODELS', 'openai/gpt-oss-20b')),
      reasoningEffort: env('GROQ_REASONING_EFFORT', 'low'),
      parallelToolCalls: false as boolean | null,
    };
  return {
    baseUrl: openaiBase,
    key: openaiKey,
    model: env('OPENAI_MODEL', 'gpt-5.4-mini'),
    fallbackModels: list(env('OPENAI_FALLBACK_MODELS', '')),
    // Low reasoning keeps turn latency acceptable for voice. Set to '' to omit the parameter.
    reasoningEffort: env('OPENAI_REASONING_EFFORT', 'low'),
    parallelToolCalls: false as boolean | null,
  };
}
const compat = compatFor(llmProvider);
// Gemini's OpenAI layer is not guaranteed to accept parallel_tool_calls; leave it out there.
if (llmProvider === 'gemini') compat.parallelToolCalls = null;

export const config = {
  espo: {
    url: env('ESPO_URL', 'https://demo.us.espocrm.com/').replace(/\/?$/, '/'),
    username: env('ESPO_USERNAME', 'admin'),
    password: env('ESPO_PASSWORD', '1'),
  },
  llm: {
    provider: llmProvider,
    compat,
    anthropicKey,
    anthropicBaseUrl: strip(env('ANTHROPIC_BASE_URL', 'https://api.anthropic.com')),
    anthropicModel: env('ANTHROPIC_MODEL', 'claude-haiku-4-5'),
    // Rough cap on what one model request may carry (prompt + tools + history). Groq's free tier
    // rejects any single request above 8k tokens per minute, so keep well under that there.
    maxContextTokens: Number(env('LLM_MAX_CONTEXT_TOKENS', llmProvider === 'groq' ? '4500' : '30000')),
  },
  stt: {
    provider: sttProvider,
    baseUrl: sttProvider === 'groq' ? groqBase : openaiBase,
    key: sttProvider === 'groq' ? groqKey : openaiKey,
    model: env('STT_MODEL', sttProvider === 'groq' ? 'whisper-large-v3-turbo' : 'gpt-4o-mini-transcribe'),
    language: env('STT_LANGUAGE', 'en'),
  },
  tts: {
    provider: ttsProvider,
    baseUrl: openaiBase,
    key: openaiKey,
    model: env('TTS_MODEL', 'gpt-4o-mini-tts'),
    voice: env('TTS_VOICE', 'coral'),
    instructions: env(
      'TTS_INSTRUCTIONS',
      'You are a friendly, calm product guide sitting next to the user. Speak clearly at a brisk, natural pace. Do not sound like an announcer.',
    ),
  },
  browser: {
    // 'chrome' uses the installed Google Chrome (needed for STT_PROVIDER=webspeech). Empty = Playwright's bundled Chromium.
    channel: env('BROWSER_CHANNEL', 'chrome'),
    headless: env('HEADLESS', '') === '1',
    windowWidth: Number(env('WINDOW_WIDTH', '1480')),
    windowHeight: Number(env('WINDOW_HEIGHT', '940')),
    // Extra Chromium args, comma separated (tests use this to feed a fake microphone).
    extraArgs: env('BROWSER_ARGS', '').split(',').map((s) => s.trim()).filter(Boolean),
    // Optional proxy for the automated browser. Chromium otherwise uses the OS proxy, and a headless
    // browser cannot show the username/password prompt an authenticated proxy needs.
    proxy: env('BROWSER_PROXY_SERVER', '')
      ? {
          server: env('BROWSER_PROXY_SERVER', ''),
          username: env('BROWSER_PROXY_USERNAME', '') || undefined,
          password: env('BROWSER_PROXY_PASSWORD', '') || undefined,
          bypass: env('BROWSER_PROXY_BYPASS', '') || undefined,
        }
      : undefined,
  },
  agent: {
    // Pause between the end of narration and a click, giving the user a moment to barge in.
    preActionGraceMs: Number(env('PRE_ACTION_GRACE_MS', '250')),
    typingDelayMs: Number(env('TYPING_DELAY_MS', '35')),
    maxStepsPerTurn: Number(env('MAX_STEPS_PER_TURN', '12')),
  },
  runsDir: env('RUNS_DIR', resolve(process.cwd(), 'runs')),
};

export function assertConfig() {
  const problems: string[] = [];
  const keyName = { openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };
  const p = config.llm.provider;
  if (p === 'anthropic' ? !config.llm.anthropicKey : !config.llm.compat.key) problems.push(`${keyName[p]} is not set (LLM_PROVIDER=${p}).`);
  if (config.stt.provider !== 'webspeech' && !config.stt.key)
    problems.push(`STT_PROVIDER=${config.stt.provider} needs ${keyName[config.stt.provider]} (or use STT_PROVIDER=webspeech).`);
  if (config.tts.provider === 'openai' && !config.tts.key) problems.push('TTS_PROVIDER=openai needs OPENAI_API_KEY (or use TTS_PROVIDER=browser).');
  if (config.stt.provider === 'webspeech' && config.browser.channel !== 'chrome')
    problems.push('STT_PROVIDER=webspeech only works in Google Chrome: set BROWSER_CHANNEL=chrome.');
  return problems;
}
