/**
 * A scripted stand-in for the OpenAI API (chat completions, transcription, speech) so the whole
 * pipeline (overlay, session, LLM tool loop, browser) can be tested without keys or network.
 * Tests queue the transcripts the "user" will say and the replies the "model" will give, then
 * inspect the requests the agent actually sent.
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockReply {
  text?: string;
  tool?: { name: string; args: Record<string, unknown> };
}

export class MockOpenAI {
  transcripts: string[] = [];
  replies: MockReply[] = [];
  chatRequests: any[] = [];
  errors: string[] = [];
  /** Behave like Gemini 3: attach a thought signature to each tool call and reject requests that don't echo it back. */
  thoughtSignatures = false;
  /** HTTP statuses to fail the next chat requests with (e.g. [429] to simulate a free-tier rate limit). */
  failNextChat: number[] = [];
  private signatures = new Map<string, string>();
  ttsRequests: string[] = [];
  /** ms of fake audio per character of TTS input (keeps narration realistically long for barge-in tests). */
  msPerChar = 25;
  private server = createServer((req, res) => this.handle(req, res));
  private seq = 0;
  url = '';

  async listen() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
    return this;
  }
  close() {
    this.server.close();
  }

  private async handle(req: IncomingMessage, res: any) {
    const body = await new Promise<Buffer>((r) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => r(Buffer.concat(chunks)));
    });
    if (req.url?.endsWith('/audio/transcriptions')) {
      const text = this.transcripts.shift() ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ text }));
    }
    if (req.url?.endsWith('/audio/speech')) {
      const { input } = JSON.parse(body.toString());
      this.ttsRequests.push(input);
      await new Promise((r) => setTimeout(r, 60)); // network-ish latency
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return res.end(toneWav(Math.min(4000, Math.max(300, input.length * this.msPerChar))));
    }
    if (req.url?.endsWith('/v1/messages')) return this.anthropic(JSON.parse(body.toString()), res);
    if (req.url?.endsWith('/chat/completions')) {
      const json = JSON.parse(body.toString());
      this.chatRequests.push(json);
      // Be as strict as the real API about tool-call bookkeeping.
      const fail = this.failNextChat.shift();
      if (fail) {
        res.writeHead(fail, { 'content-type': 'application/json', 'retry-after': '1' });
        return res.end(JSON.stringify({ error: { message: 'Resource has been exhausted (e.g. check quota).' } }));
      }
      let problem = validateOpenAi(json.messages);
      if (!problem && this.thoughtSignatures)
        for (const m of json.messages)
          for (const t of m.tool_calls ?? [])
            if (this.signatures.has(t.id) && t.extra_content?.google?.thought_signature !== this.signatures.get(t.id))
              problem = `Function call ${t.id} is missing a thought_signature`;
      if (problem) {
        this.errors.push(problem);
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: problem } }));
      }
      const r = this.replies.shift();
      await new Promise((r) => setTimeout(r, 80));
      if (!r) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '(mock: no scripted reply)' } }] }));
      }
      const message: any = { role: 'assistant', content: r.text ?? null };
      if (r.tool) {
        const id = `call_${++this.seq}`;
        const call: any = { id, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } };
        if (this.thoughtSignatures) {
          const sig = `sig-${id}-${Math.random().toString(36).slice(2, 8)}`;
          this.signatures.set(id, sig);
          call.extra_content = { google: { thought_signature: sig } };
        }
        message.tool_calls = [call];
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 0, completion_tokens: 0 } }));
    }
    res.writeHead(404);
    res.end();
  }

  /** Anthropic Messages API flavour. Requests are normalised into chatRequests (OpenAI shape) for the assertions. */
  private async anthropic(json: any, res: any) {
    const problem = validateAnthropic(json.messages);
    const flat: any[] = [];
    for (const m of json.messages) {
      const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      const texts = blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text);
      for (const b of blocks) if (b.type === 'tool_result') flat.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.content });
      if (texts.length) flat.push({ role: m.role, content: texts.join('\n') });
    }
    this.chatRequests.push({ ...json, messages: flat });
    if (problem) {
      this.errors.push(problem);
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { message: problem } }));
    }
    const r = this.replies.shift();
    await new Promise((x) => setTimeout(x, 80));
    const content: any[] = [];
    if (r?.text || !r) content.push({ type: 'text', text: r?.text ?? '(mock: no scripted reply)' });
    if (r?.tool) content.push({ type: 'tool_use', id: `toolu_${++this.seq}`, name: r.tool.name, input: r.tool.args });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content, stop_reason: r?.tool ? 'tool_use' : 'end_turn', usage: {} }));
  }

  /** The user-role content of the most recent chat request. */
  lastUserContent(): string {
    const msgs = this.chatRequests.at(-1)?.messages ?? [];
    return [...msgs].reverse().find((m: any) => m.role === 'user')?.content ?? '';
  }
  lastToolResults(): string[] {
    const msgs = this.chatRequests.at(-1)?.messages ?? [];
    const out: string[] = [];
    for (let i = msgs.length - 1; i >= 0 && msgs[i].role === 'tool'; i--) out.unshift(msgs[i].content);
    return out;
  }
}

/** A quiet 440 Hz tone as 16-bit mono WAV (decodable by decodeAudioData). */
export function toneWav(ms: number, rate = 16000, amp = 0.05, freq = 440): Buffer {
  const n = Math.floor((rate * ms) / 1000);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * amp * 32767), 44 + i * 2);
  return buf;
}

function validateOpenAi(messages: any[]): string | null {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && m.content == null && !m.tool_calls?.length) return `messages[${i}]: assistant message needs content or tool_calls`;
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const ids = new Set(m.tool_calls.map((t: any) => t.id));
      let j = i + 1;
      for (; j < messages.length && messages[j].role === 'tool'; j++) ids.delete(messages[j].tool_call_id);
      if (ids.size) return `messages[${i}]: tool_calls without results: ${[...ids].join(',')}`;
    }
    if (m.role === 'tool' && !(messages[i - 1]?.role === 'tool' || messages[i - 1]?.tool_calls)) return `messages[${i}]: tool message without a preceding tool call`;
  }
  return null;
}

function validateAnthropic(messages: any[]): string | null {
  if (messages[0]?.role !== 'user') return 'first message must be from the user';
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (i > 0 && messages[i - 1].role === m.role) return `messages[${i}]: roles must alternate`;
    if (m.role === 'assistant') {
      const uses = m.content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.id);
      if (uses.length) {
        const next = messages[i + 1];
        const results = new Set((next?.content ?? []).filter((b: any) => b.type === 'tool_result').map((b: any) => b.tool_use_id));
        const missing = uses.filter((id: string) => !results.has(id));
        if (next && missing.length) return `messages[${i}]: tool_use without tool_result: ${missing.join(',')}`;
      }
    }
  }
  return null;
}
