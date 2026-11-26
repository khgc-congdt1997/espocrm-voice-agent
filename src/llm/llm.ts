import { config } from '../config.js';

/** Provider-neutral chat format (OpenAI-shaped; converted for Anthropic). */
export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
  /** The provider's original tool-call object, echoed back verbatim (Gemini 3 needs its thought signature returned). */
  raw?: any;
}
export interface ToolSpec { name: string; description: string; parameters: Record<string, any> }
export interface LlmReply { text: string; toolCalls: ToolCall[]; raw?: unknown; usage?: unknown; model?: string }

export interface Llm {
  name: string;
  complete(system: string, messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<LlmReply>;
}

function safeJson(s: string): Record<string, any> {
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return { _unparsed: s };
  }
}

/** model -> time it may be used again after a rate limit. Shared by all sessions, like the API key. */
const cooldownUntil = new Map<string, number>();

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))), { once: true });
  });

/**
 * Any provider that speaks OpenAI chat completions: OpenAI itself, Google Gemini (OpenAI compatibility
 * layer) and Groq. Free tiers rate-limit hard, so 429/5xx are retried briefly and then the next model
 * in the fallback list is tried.
 */
export class OpenAiLlm implements Llm {
  private c = config.llm.compat;
  name = `${config.llm.provider}:${this.c.model}`;
  private toOpenAi(system: string, messages: ChatMessage[]) {
    return [
      { role: 'system', content: system },
      ...messages.map((m) =>
        m.role === 'assistant'
          ? {
              role: 'assistant',
              content: m.content,
              ...(m.tool_calls?.length
                ? {
                    tool_calls: m.tool_calls.map((t) =>
                      t.raw ? { ...t.raw, type: 'function' } : { id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments) } },
                    ),
                  }
                : {}),
            }
          : m,
      ),
    ];
  }

  async complete(system: string, messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<LlmReply> {
    const models = [this.c.model, ...this.c.fallbackModels];
    const unusable = new Set<string>();
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      // Free tiers limit tokens per minute per model. When one model is rate-limited, switching to the
      // next one right away is much faster than waiting it out (that wait was 15-20 s on Groq).
      const usable = models.filter((m) => !unusable.has(m));
      if (!usable.length) break;
      const now = Date.now();
      let model = usable.find((m) => (cooldownUntil.get(m) ?? 0) <= now);
      if (!model) {
        model = usable.reduce((a, b) => ((cooldownUntil.get(a) ?? 0) <= (cooldownUntil.get(b) ?? 0) ? a : b));
        await sleep(Math.min(8000, (cooldownUntil.get(model) ?? now) - now), signal);
      }
      const body: Record<string, any> = {
        model,
        messages: this.toOpenAi(system, messages),
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: 'auto',
      };
      // One step at a time: every action's result (and the screen after it) is seen before the next decision.
      if (this.c.parallelToolCalls !== null) body.parallel_tool_calls = this.c.parallelToolCalls;
      if (this.c.reasoningEffort) body.reasoning_effort = this.c.reasoningEffort;
      const res = await fetch(`${this.c.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.c.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      if (res.ok) {
        const json: any = await res.json();
        const msg = json.choices?.[0]?.message ?? {};
        return {
          text: (typeof msg.content === 'string' ? msg.content : '').trim(),
          toolCalls: (msg.tool_calls ?? []).map((t: any) => ({ id: t.id, name: t.function.name, arguments: safeJson(t.function.arguments), raw: t })),
          usage: json.usage,
          model,
        };
      }
      const text = (await res.text()).slice(0, 500);
      lastErr = new Error(`LLM ${res.status} (${model}): ${text}`);
      if (res.status === 429 || res.status >= 500) {
        // Daily quota used up: rest this model for a while instead of hammering it.
        const daily = res.status === 429 && /per.?day|daily|RPD|quota exceeded/i.test(text);
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        cooldownUntil.set(model, Date.now() + (daily ? 10 * 60_000 : retryAfter ? retryAfter * 1000 : 1500 * (attempt + 1)));
        continue;
      }
      if (res.status === 404) {
        unusable.add(model); // unknown model name: try the fallback
        continue;
      }
      throw lastErr; // 400/401/403/413: a real problem, surface it
    }
    throw lastErr ?? new Error('LLM request failed');
  }
}

export class AnthropicLlm implements Llm {
  name = `anthropic:${config.llm.anthropicModel}`;
  async complete(system: string, messages: ChatMessage[], tools: ToolSpec[], signal?: AbortSignal): Promise<LlmReply> {
    // Convert to Anthropic blocks, merging consecutive same-role turns (tool results become user turns).
    const out: { role: 'user' | 'assistant'; content: any[] }[] = [];
    const push = (role: 'user' | 'assistant', block: any) => {
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(block);
      else out.push({ role, content: [block] });
    };
    for (const m of messages) {
      if (m.role === 'user') push('user', { type: 'text', text: m.content });
      else if (m.role === 'tool') push('user', { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content });
      else {
        if (m.content) push('assistant', { type: 'text', text: m.content });
        for (const t of m.tool_calls ?? []) push('assistant', { type: 'tool_use', id: t.id, name: t.name, input: t.arguments });
        if (!m.content && !m.tool_calls?.length) push('assistant', { type: 'text', text: '(no reply)' });
      }
    }
    if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: [{ type: 'text', text: '(The session has started.)' }] });
    const res = await fetch(`${config.llm.anthropicBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': config.llm.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.llm.anthropicModel,
        max_tokens: 1024,
        system,
        messages: out,
        tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      }),
      signal,
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 500)}`);
    const json: any = await res.json();
    const blocks: any[] = json.content ?? [];
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim(),
      toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, arguments: b.input ?? {} })),
      usage: json.usage,
    };
  }
}

export function createLlm(): Llm {
  return config.llm.provider === 'anthropic' ? new AnthropicLlm() : new OpenAiLlm();
}
