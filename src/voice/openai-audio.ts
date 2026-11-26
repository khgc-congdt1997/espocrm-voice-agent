import { config } from '../config.js';


/**
 * Speech-to-text for one finished utterance (OpenAI or Groq: same API) (16 kHz mono WAV, base64).
 * `prompt` biases recognition towards words that are on screen (field names, account names, the
 * name being typed), which matters a lot for spelling people's names correctly.
 */
export async function transcribe(wavBase64: string, prompt: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(wavBase64, 'base64')], { type: 'audio/wav' }), 'utterance.wav');
  form.append('model', config.stt.model);
  if (config.stt.language) form.append('language', config.stt.language);
  if (prompt) form.append('prompt', prompt.slice(0, 600));
  form.append('response_format', 'json');
  const res = await fetch(`${config.stt.baseUrl}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${config.stt.key}` }, body: form, signal });
  if (!res.ok) throw new Error(`STT ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = (await res.json()) as { text?: string };
  return (json.text ?? '').trim();
}

/** Text-to-speech. Returns base64 MP3. Results are cached so repeated phrases cost nothing. */
const cache = new Map<string, Promise<string>>();
export function synthesize(text: string): Promise<string> {
  const k = text.trim();
  let p = cache.get(k);
  if (!p) {
    p = (async () => {
      const res = await fetch(`${config.tts.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.tts.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.tts.model, voice: config.tts.voice, input: k, response_format: 'mp3', instructions: config.tts.instructions }),
      });
      if (!res.ok) throw new Error(`TTS ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return Buffer.from(await res.arrayBuffer()).toString('base64');
    })();
    p.catch(() => cache.delete(k));
    cache.set(k, p);
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
  }
  return p;
}
