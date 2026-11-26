/**
 * Microphone -> VAD -> STT path, using Chrome's fake capture device fed from a generated WAV:
 * 2.5 s silence, 1.4 s of speech-like modulated noise, 3 s silence (looped by Chrome).
 *   ESPO_URL=http://127.0.0.1:8080/ npx tsx test/vad.test.ts
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { MockOpenAI } from './mock-openai.js';

const rate = 48000;
const seg = (ms: number, f: (i: number, n: number) => number) => {
  const n = Math.floor((rate * ms) / 1000);
  return Array.from({ length: n }, (_, i) => f(i, n));
};
let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const samples = [
  ...seg(2500, () => rnd() * 0.002),
  // syllable-like bursts: noise × 4 Hz envelope, plus a voiced 160 Hz component
  ...seg(1400, (i) => {
    const t = i / rate;
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    return env * (0.18 * Math.sin(2 * Math.PI * 160 * t) + 0.08 * rnd());
  }),
  ...seg(3000, () => rnd() * 0.002),
];
const wav = Buffer.alloc(44 + samples.length * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples.length * 2, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24);
wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples.length * 2, 40);
samples.forEach((v, i) => wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
mkdirSync('runs-test', { recursive: true });
const file = resolve('runs-test/fake-mic.wav');
writeFileSync(file, wav);

const mock = await new MockOpenAI().listen();
let sttCalls = 0;
mock.transcripts = ['hello there', 'hello there', 'hello there'];
Object.assign(process.env, {
  OPENAI_API_KEY: 'test-key',
  OPENAI_BASE_URL: mock.url,
  LLM_PROVIDER: 'openai',
  STT_PROVIDER: 'openai',
  TTS_PROVIDER: 'openai',
  HEADLESS: process.env.HEADLESS ?? '1',
  ESPO_URL: process.env.ESPO_URL ?? 'http://127.0.0.1:8080/',
  RUNS_DIR: 'runs-test',
  BROWSER_ARGS: `--use-fake-device-for-media-stream,--use-file-for-fake-audio-capture=${file}`,
});
mock.replies.push({ text: 'Hi! Who would you like to add?' });
const { start } = await import('../src/index.js');
const run = await start({ runId: `vad-${Date.now()}`, greet: false });
let failures = 0;
const check = (c: unknown, m: string) => (console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`), c || failures++);
try {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000 && mock.chatRequests.length === 0) await new Promise((r) => setTimeout(r, 200));
  sttCalls = 3 - mock.transcripts.length;
  check(sttCalls >= 1, `VAD detected the utterance and sent it to speech-to-text (${sttCalls} call(s))`);
  check(mock.chatRequests.length >= 1 && /hello there/.test(mock.lastUserContent()), 'transcript reached the model');
  const { readFileSync } = await import('node:fs');
  const events = readFileSync(`${run.trace.dir}/trace.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const stt = events.find((e) => e.type === 'stt.result');
  check(stt && stt.audioMs > 1200 && stt.audioMs < 3500, `utterance length is plausible (${stt?.audioMs} ms incl. pre-roll and end-pointing)`);
  check(events.some((e) => e.type === 'vad.speech_start'), 'speech start was signalled (barge-in hook)');
} finally {
  await run.close();
  mock.close();
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
