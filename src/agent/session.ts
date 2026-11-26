import { config } from '../config.js';
import type { Trace } from '../trace.js';
import type { EspoDriver, Field, Screen } from '../browser/espo.js';
import type { ChatMessage, Llm, ToolCall } from '../llm/llm.js';
import { SYSTEM_PROMPT, TOOLS } from './prompt.js';
import * as openaiAudio from '../voice/openai-audio.js';

/** Messages to the in-page overlay. */
export interface Ui {
  send(msg: Record<string, unknown>): void;
}

type AgentState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'acting';

/** Everything that happened in one agent turn, so an interruption can be described truthfully. */
interface Turn {
  id: number;
  abort: AbortController;
  spoken: { text: string; complete: boolean }[];
  actions: { what: string; status: 'done' | 'failed' | 'cancelled' }[];
  finished: Promise<void>;
  interruptedBy?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isAbort = (e: unknown) => e instanceof Error && (e.name === 'AbortError' || /aborted/i.test(e.message));
const MAX_HISTORY = 60;
// Screen descriptions always come last in a user message or tool result.
const SCREEN_BLOCK = /\n?\[Screen (now|after)\][\s\S]*$/;
const LEDGER_LINE = /\n?\[Actions performed so far this session:[^\n]*\]/;
const isUserOrTool = (m: ChatMessage): m is Extract<ChatMessage, { role: 'user' | 'tool' }> => m.role === 'user' || m.role === 'tool';

/** Models sometimes answer in markdown even when told not to; the voice should never read "asterisk". */
export function forSpeech(text: string) {
  return text
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|[.,!?]|$)/g, '$1$2')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+(.*?)\s*$/gm, (_m, item: string) => (/[.!?:]$/.test(item) ? item : item + '.'))
    .replace(/\s*[–—]\s*/g, ', ')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * The conversation/turn controller. Owns the dialogue history, runs the LLM tool loop, keeps speech
 * and on-screen actions in step, and handles barge-in.
 *
 * Key invariants:
 *  - An action's narration is spoken BEFORE the action, and the action only runs if the user did not
 *    start talking during the narration. So "wait, the name is Jon" before Save really stops the click.
 *  - An action that has started always finishes (no half-typed fields), then the turn stops.
 *  - After an interruption, the next model call gets a factual note: what was actually said (and
 *    whether it was cut off), which actions ran and which were cancelled, plus the current screen.
 *  - Save is gated in code: review_form must have read the on-screen values, the form must be
 *    unchanged since, and the user must have spoken since the review (unless explicitly preauthorized).
 */
export class Session {
  private history: ChatMessage[] = [];
  private turn: Turn | null = null;
  private turnSeq = 0;
  private chain: Promise<void> = Promise.resolve();
  private pendingNote: string | null = null;
  private ledger: string[] = [];
  private userTurns = 0;
  private review: { snapshot: string; atUserTurn: number } | null = null;
  private dialogAtUserTurn: number | null = null;
  private playbacks = new Map<string, (r: { interrupted: boolean }) => void>();
  private playSeq = 0;
  private msgSeq = 0;
  private resumeBudget = 2;
  private lastScreen: Screen | null = null;
  private display: Record<string, unknown>[] = [];
  private state: AgentState = 'idle';
  private recentSpeech: { text: string; at: number }[] = [];
  private bargedInWhileSpeaking = false;
  private lastSpeechEndAt = 0;
  private metrics: { speechEndAt?: number; sttMs?: number; llmMs?: number; firstAudioAt?: number } = {};

  constructor(
    private driver: EspoDriver,
    private llm: Llm,
    private ui: Ui,
    private trace: Trace,
  ) {}

  // --- overlay to session

  onOverlayReady() {
    this.ui.send({ type: 'config', sttMode: config.stt.provider === 'webspeech' ? 'webspeech' : 'server', autoMic: true });
    this.ui.send({ type: 'reset' });
    for (const m of this.display) this.ui.send(m);
    this.setState(this.turn ? 'thinking' : 'idle');
  }

  onSpeechStart() {
    this.trace.event('vad.speech_start', { agentState: this.state });
    // Echo can also arrive just after playback ends (speaker/room tail, or a TTS engine that reports "done" early).
    this.bargedInWhileSpeaking = this.state === 'speaking' || Date.now() - this.lastSpeechEndAt < 1500;
    this.metrics = {};
    if (this.turn && !this.turn.abort.signal.aborted) this.interrupt('user started speaking');
  }

  async onUtterance(wavBase64: string, durationMs: number) {
    this.metrics.speechEndAt = Date.now();
    this.ui.send({ type: 'caption', text: 'transcribing…' });
    const t0 = Date.now();
    let text = '';
    try {
      text = await openaiAudio.transcribe(wavBase64, this.sttPrompt());
    } catch (e: any) {
      this.trace.event('error', { where: 'stt', message: e.message });
      this.ui.send({ type: 'transcript', role: 'system', text: `Speech recognition failed: ${e.message}` });
      return this.onNoise('stt failed');
    }
    this.metrics.sttMs = Date.now() - t0;
    this.trace.event('stt.result', { text, ms: this.metrics.sttMs, audioMs: durationMs });
    if (!text || isNoise(text)) return this.onNoise(`unintelligible: ${JSON.stringify(text)}`);
    // With speakers instead of headphones the mic can pick up the agent's own voice. If the "user"
    // said almost exactly what the agent was just saying, treat it as echo, not as an instruction.
    // Only utterances that started while the agent was talking can be echo; answers often reuse the agent's words.
    const echo = this.bargedInWhileSpeaking && this.recentSpeech.find((r) => Date.now() - r.at < 15000 && echoScore(text, r.text) >= 0.6);
    if (echo) return this.onNoise(`echo of own speech: ${JSON.stringify(text)}`);
    this.onUserText(text, 'voice');
  }

  /** Something interrupted the agent but it was not words (cough, door, echo). Pick up where we left off. */
  onNoise(reason: string) {
    this.trace.event('info', { message: `ignored non-speech (${reason})` });
    this.ui.send({ type: 'caption', text: '' });
    if (this.pendingNote && this.resumeBudget > 0) {
      this.resumeBudget -= 1;
      this.enqueue(null);
    }
  }

  onUserText(text: string, source: 'voice' | 'typed' | 'webspeech') {
    this.trace.event('user.text', { text, source });
    this.resumeBudget = 2;
    if (this.turn && !this.turn.abort.signal.aborted) this.interrupt(`new ${source} input`);
    this.enqueue(text);
  }

  onStopButton() {
    if (this.turn) this.interrupt('stop button');
    this.ui.send({ type: 'stop_audio' });
  }

  onPlaybackDone(id: string, interrupted: boolean) {
    const r = this.playbacks.get(id);
    if (r) {
      this.playbacks.delete(id);
      r({ interrupted });
    }
  }

  /** Spoken greeting when the session starts (scripted, so the first impression has no LLM latency). */
  async greet() {
    const text = 'Hi, I can walk you through adding a new contact in EspoCRM, doing each step on screen as we go. Who would you like to add?';
    this.history.push({ role: 'assistant', content: text });
    const turn = this.newTurn();
    try {
      await this.speak(text, turn);
    } finally {
      this.endTurn(turn);
    }
  }

  /** Resolves once no turn is running and nothing is queued (used by tests and the CLI). */
  async idle() {
    for (let i = 0; i < 50; i++) {
      const c = this.chain;
      await c;
      if (this.turn) await this.turn.finished;
      if (c === this.chain && !this.turn) return;
    }
  }

  get isBusy() {
    return !!this.turn;
  }

  // ------------------------------------------------------------------ turn handling

  private interrupt(reason: string) {
    const t = this.turn;
    if (!t || t.abort.signal.aborted) return;
    t.interruptedBy = reason;
    t.abort.abort(Object.assign(new Error(`interrupted: ${reason}`), { name: 'AbortError' }));
    this.ui.send({ type: 'stop_audio' });
    this.trace.event('interrupt', { reason, turn: t.id, spoken: t.spoken, actions: t.actions });
  }

  private enqueue(text: string | null) {
    this.chain = this.chain
      .then(async () => {
        if (this.turn) await this.turn.finished; // let the interrupted turn wind down and write its note
        await this.runUserTurn(text);
      })
      .catch((e) => this.trace.event('error', { where: 'turn', message: String(e?.stack || e) }));
  }

  private newTurn(): Turn {
    let resolve!: () => void;
    const finished = new Promise<void>((r) => (resolve = r));
    const t: Turn = { id: ++this.turnSeq, abort: new AbortController(), spoken: [], actions: [], finished };
    (t as any)._resolve = resolve;
    this.turn = t;
    return t;
  }

  private endTurn(t: Turn) {
    if (t.abort.signal.aborted) this.pendingNote = this.describeInterruption(t);
    if (this.turn === t) this.turn = null;
    (t as any)._resolve();
    if (!this.turn) {
      this.setState('idle');
      this.ui.send({ type: 'clear_point' });
    }
  }

  private describeInterruption(t: Turn): string {
    const said = t.spoken.map((s) => `"${s.text}"${s.complete ? '' : ' (cut off part-way; the user may not have heard all of it)'}`).join(' then ');
    const done = t.actions.filter((a) => a.status !== 'cancelled').map((a) => `${a.what}${a.status === 'failed' ? ' (failed)' : ''}`);
    const cancelled = t.actions.filter((a) => a.status === 'cancelled').map((a) => a.what);
    return [
      `[You were interrupted (${t.interruptedBy}).`,
      said ? `What you said before that: ${said}.` : 'You had not said anything yet.',
      done.length ? `Actions that DID happen: ${done.join('; ')}.` : 'No actions happened in that turn.',
      cancelled.length ? `Cancelled before running (NOT done): ${cancelled.join('; ')}.` : '',
      ']',
    ]
      .filter(Boolean)
      .join(' ');
  }

  private async runUserTurn(userText: string | null) {
    const screen = await this.driver.screen().catch(() => null);
    if (screen) this.lastScreen = screen;
    const parts: string[] = [];
    if (this.pendingNote) parts.push(this.pendingNote);
    this.pendingNote = null;
    if (userText !== null) {
      this.userTurns += 1;
      parts.push(`User said: "${userText}"`);
      this.show({ type: 'transcript', role: 'user', text: userText, id: `m${++this.msgSeq}` });
    } else {
      parts.push('(The interruption was only noise; the user did not say anything. Continue where you left off, briefly re-stating anything that was cut off.)');
    }
    if (this.ledger.length) parts.push(`[Actions performed so far this session: ${this.ledger.slice(-12).join('; ')}]`);
    if (screen) parts.push(`[Screen now]\n${this.driver.describe(screen)}`);
    this.history.push({ role: 'user', content: parts.join('\n') });
    this.trimHistory();

    const turn = this.newTurn();
    const signal = turn.abort.signal;
    try {
      for (let step = 0; step < config.agent.maxStepsPerTurn && !signal.aborted; step++) {
        this.setState('thinking');
        const t0 = Date.now();
        const reply = await this.llm.complete(SYSTEM_PROMPT, this.modelContext(), TOOLS, signal);
        const ms = Date.now() - t0;
        if (step === 0) this.metrics.llmMs = ms;
        this.trace.event('llm.response', { ms, model: reply.model, text: reply.text, toolCalls: reply.toolCalls.map((t) => t.name).join(',') || undefined, calls: reply.toolCalls, usage: reply.usage });
        if (signal.aborted) break; // the reply is stale: the user said something new meanwhile
        this.history.push({ role: 'assistant', content: reply.text || (reply.toolCalls.length ? null : '(silent)'), tool_calls: reply.toolCalls.length ? reply.toolCalls : undefined });
        // Warm up TTS for the narration of the coming action while the text reply is spoken.
        for (const tc of reply.toolCalls) if (typeof tc.arguments.say === 'string') this.prefetch(tc.arguments.say);
        if (reply.text) await this.speak(reply.text, turn);
        if (!reply.toolCalls.length) break;
        for (const tc of reply.toolCalls) {
          if (signal.aborted) {
            const what = describeCall(tc);
            turn.actions.push({ what, status: 'cancelled' });
            this.history.push({ role: 'tool', tool_call_id: tc.id, content: 'CANCELLED: the user interrupted before this action ran. Nothing was done.' });
            continue;
          }
          const result = await this.runTool(tc, turn);
          this.history.push({ role: 'tool', tool_call_id: tc.id, content: result });
        }
      }
    } catch (e: any) {
      if (!isAbort(e) && !signal.aborted) {
        this.trace.event('error', { where: 'agent', message: String(e?.message || e) });
        this.show({ type: 'transcript', role: 'system', text: `Agent error: ${e.message}` });
        // Keep the history valid: every tool call needs a result.
        this.repairHistory();
      }
    } finally {
      this.repairHistory();
      this.endTurn(turn);
      this.pushMetrics();
    }
  }

  /** Ensure every assistant tool call has a matching tool result (required by both APIs). */
  private repairHistory() {
    for (let i = 0; i < this.history.length; i++) {
      const m = this.history[i];
      if (m.role !== 'assistant' || !m.tool_calls) continue;
      const answered = new Set<string>();
      let j = i + 1;
      for (; j < this.history.length && this.history[j].role === 'tool'; j++) answered.add((this.history[j] as any).tool_call_id);
      const missing = m.tool_calls.filter((t) => !answered.has(t.id));
      if (missing.length)
        this.history.splice(j, 0, ...missing.map((t) => ({ role: 'tool' as const, tool_call_id: t.id, content: 'CANCELLED: not run (turn ended).' })));
    }
  }

  private trimHistory() {
    if (this.history.length <= MAX_HISTORY) return;
    // Cut at a user message so tool calls and results stay paired.
    let cut = this.history.length - MAX_HISTORY;
    while (cut < this.history.length && this.history[cut].role !== 'user') cut++;
    this.history = this.history.slice(cut);
  }

  /**
   * What the model actually gets. Only the newest screen description is kept in full: older ones are
   * stale anyway and were most of the token growth (each is several hundred tokens). Old tool results
   * are shortened, and if it is still over budget the oldest whole exchanges are dropped.
   */
  private modelContext(): ChatMessage[] {
    const h = this.history;
    const hasScreen = (m: ChatMessage) => typeof m.content === 'string' && SCREEN_BLOCK.test(m.content);
    let latestScreen = -1;
    for (let i = h.length - 1; i >= 0; i--) if (isUserOrTool(h[i]) && hasScreen(h[i])) { latestScreen = i; break; }
    let lastUser = -1;
    for (let i = h.length - 1; i >= 0; i--) if (h[i].role === 'user') { lastUser = i; break; }

    const out: ChatMessage[] = h.map((m, i) => {
      if (i === latestScreen || !isUserOrTool(m)) return m;
      let c = m.content.replace(SCREEN_BLOCK, '\n[older screen description omitted]');
      if (i < lastUser) {
        c = c.replace(LEDGER_LINE, '');
        if (m.role === 'tool' && c.length > 400) c = c.slice(0, 400) + ' …';
      }
      return { ...m, content: c };
    });

    const est = (x: unknown) => Math.ceil(JSON.stringify(x).length / 3.5);
    const budget = config.llm.maxContextTokens - est(SYSTEM_PROMPT) - est(TOOLS);
    let start = 0;
    while (est(out.slice(start)) > budget) {
      const next = out.findIndex((m, i) => i > start && m.role === 'user');
      if (next < 0 || next >= lastUser) break; // never drop the turn in progress
      start = next;
    }
    if (start > 0) this.trace.event('info', { message: `context trimmed: dropped ${start} older messages to stay under ${config.llm.maxContextTokens} tokens` });
    return out.slice(start);
  }

  // ------------------------------------------------------------------ speech

  private prefetch(text: string) {
    if (config.tts.provider === 'openai' && text.trim()) openaiAudio.synthesize(text).catch(() => {});
  }

  /** Speak and resolve when playback ends or the user barges in. Returns false if interrupted. */
  private async speak(text: string, turn: Turn): Promise<boolean> {
    text = forSpeech(text);
    if (!text) return true;
    const signal = turn.abort.signal;
    if (signal.aborted) return false;
    const entry = { text, complete: false };
    turn.spoken.push(entry);
    const msgId = `m${++this.msgSeq}`;
    this.trace.event('agent.say', { text, turn: turn.id });
    this.recentSpeech = [...this.recentSpeech.slice(-4), { text, at: Date.now() }];
    this.show({ type: 'transcript', role: 'agent', text, id: msgId });
    const id = `p${++this.playSeq}`;
    let audio: string | undefined;
    if (config.tts.provider === 'openai') {
      try {
        audio = await abortable(openaiAudio.synthesize(text), signal);
      } catch (e: any) {
        if (isAbort(e)) {
          turn.spoken.pop(); // nothing was heard
          this.show({ type: 'transcript', role: 'agent', text, id: msgId, extra: 'cut' });
          return false;
        }
        this.trace.event('error', { where: 'tts', message: e.message });
      }
    }
    if (signal.aborted) return false;
    this.setState('speaking');
    const done = new Promise<{ interrupted: boolean }>((resolve) => this.playbacks.set(id, resolve));
    if (!this.metrics.firstAudioAt) this.metrics.firstAudioAt = Date.now();
    this.ui.send({ type: 'play', id, audio, text });
    const estMs = 2500 + text.length * 90;
    const onAbort = () => this.onPlaybackDone(id, true);
    signal.addEventListener('abort', onAbort, { once: true });
    const result = await Promise.race([done, sleep(estMs).then(() => ({ interrupted: false, timeout: true }))]);
    signal.removeEventListener('abort', onAbort);
    this.playbacks.delete(id);
    entry.complete = !result.interrupted;
    this.lastSpeechEndAt = Date.now();
    if (result.interrupted) this.show({ type: 'transcript', role: 'agent', text, id: msgId, extra: 'cut' });
    return !result.interrupted && !signal.aborted;
  }

  // ------------------------------------------------------------------ tools

  private async runTool(tc: ToolCall, turn: Turn): Promise<string> {
    const a = tc.arguments;
    this.trace.event('tool.call', { name: tc.name, args: a, turn: turn.id });
    let out: string;
    try {
      out = await this.dispatch(tc.name, a, turn);
    } catch (e: any) {
      out = `ERROR: ${e.message}`;
      turn.actions.push({ what: describeCall(tc), status: 'failed' });
      await this.driver.screenshot(this.trace.nextScreenshotPath(`error-${tc.name}`));
    }
    this.trace.event('tool.result', { name: tc.name, summary: out.split('\n')[0], result: out });
    return out;
  }

  private async dispatch(name: string, a: Record<string, any>, turn: Turn): Promise<string> {
    const d = this.driver;
    const signal = turn.abort.signal;
    switch (name) {
      case 'read_screen': {
        const s = await d.screen();
        return d.describe(s);
      }

      case 'navigate': {
        const s = await d.screen();
        const target = d.navTarget(s, String(a.section ?? ''));
        if (!target) return `ERROR: No "${a.section}" in the navigation menu. Menu items: ${s.nav.map((n) => n.label).join(', ')}`;
        return this.step(turn, { what: `open ${target.label}`, say: a.say, selector: target.selector, label: target.label, act: () => d.navigate(target.label) });
      }

      case 'click': {
        const target = await d.findClickable(String(a.target ?? ''));
        const s = await d.screen();
        if (!target) return `ERROR: Nothing clickable called "${a.target}" is visible. Buttons: ${s.buttons.map((b) => b.label).join(', ') || 'none'}.\n${d.describe(s)}`;
        const save = d.saveButton(s);
        if (save && save.selector === target.selector) return 'REFUSED: use save_record to save a form (it enforces the review-and-confirm step).';
        // A button in a dialog that EspoCRM raised during Save (e.g. "Create" on the duplicate warning) is a decision for the user.
        if (s.dialog && this.dialogAtUserTurn !== null && this.userTurns <= this.dialogAtUserTurn && !/cancel|close/i.test(target.label))
          return 'REFUSED: tell the user what the dialog says and wait for their decision before clicking anything in it except Cancel.';
        const wasCreating = s.editing && (s.route.mode === 'create' || s.route.mode === 'edit');
        const out = await this.step(turn, { what: `click "${target.label}"`, say: a.say, selector: target.selector, label: target.label, act: () => d.click(target.selector, target.label) });
        const after = await d.screen();
        if (!after.dialog) this.dialogAtUserTurn = null;
        if (wasCreating && after.route.mode === 'detail' && after.route.id) {
          const name = after.fields.find((f) => f.name === 'name')?.value || after.title;
          this.ledger.push(`SAVED contact "${name}" (${after.route.hash}) via the dialog`);
          await d.screenshot(this.trace.nextScreenshotPath('saved-via-dialog'));
          this.review = null;
          return `${out}
The record was saved; its record page is open.`;
        }
        return out;
      }

      case 'point_at': {
        const s = await d.screen();
        const f = d.resolveField(s, String(a.target ?? ''));
        const target = 'error' in f ? await d.findClickable(String(a.target ?? '')) : { selector: f.selector, label: f.label };
        if (!target) return `ERROR: Could not find "${a.target}" on screen.`;
        const rect = await d.rect(target.selector);
        this.ui.send({ type: 'point', rect, label: target.label });
        if (a.say) await this.speak(String(a.say), turn);
        return `Pointed at "${target.label}".`;
      }

      case 'fill_fields': {
        const s = await d.screen();
        if (!s.editing) return `ERROR: No form is open for editing.\n${d.describe(s)}`;
        if (s.dialog && !s.dialog.hasForm) return `ERROR: A dialog is open on top of the form ("${s.dialog.heading || s.dialog.title}"). Deal with it first.`;
        const items: { field: string; value: string }[] = Array.isArray(a.fields) ? a.fields : [];
        const resolved: { f: Field; value: string }[] = [];
        for (const it of items) {
          const f = d.resolveField(s, String(it.field));
          if ('error' in f) return `ERROR: ${f.error}`;
          if (f.readOnly) return `ERROR: ${f.label} cannot be edited by the agent.`;
          resolved.push({ f, value: String(it.value ?? '') });
        }
        if (!resolved.length) return 'ERROR: no fields given.';
        // Narrate once, pointing at the first field, then fill each in turn.
        const first = resolved[0].f;
        this.ui.send({ type: 'point', rect: await d.rect(first.selector), label: first.label });
        if (a.say && !(await this.speak(String(a.say), turn))) {
          for (const r of resolved) turn.actions.push({ what: `fill ${r.f.label} = "${r.value}"`, status: 'cancelled' });
          return 'CANCELLED: the user interrupted during the narration; no fields were changed.';
        }
        const lines: string[] = [];
        for (const r of resolved) {
          const what = `${r.f.label} = "${r.value}"`;
          if (signal.aborted) {
            turn.actions.push({ what: `fill ${what}`, status: 'cancelled' });
            lines.push(`${r.f.label}: CANCELLED (user interrupted), not changed.`);
            continue;
          }
          const fresh = await d.screen();
          const cur = fresh.fields.find((x) => x.name === r.f.name && x.cell === r.f.cell) ?? r.f;
          this.setState('acting');
          this.ui.send({ type: 'point', rect: await d.rect(cur.selector), label: cur.label });
          const res = await d.fill(cur, r.value);
          this.ui.send({ type: 'point', rect: await d.rect(cur.selector), label: res.ok ? `${cur.label} ✓` : `${cur.label} ✗`, tone: res.ok ? 'ok' : 'bad' });
          turn.actions.push({ what: `fill ${what}`, status: res.ok ? 'done' : 'failed' });
          if (res.ok) this.ledger.push(`filled ${cur.label} = "${res.observed}"`);
          this.show({ type: 'transcript', role: 'action', text: `${res.ok ? '✓' : '✗'} ${res.message}`, id: `m${++this.msgSeq}`, extra: res.ok ? '' : 'bad' });
          lines.push(`${res.ok ? 'OK' : 'FAILED'}: ${res.message}`);
        }
        const after = await d.screen();
        return `${lines.join('\n')}\n[Screen after]\n${d.describe(after)}`;
      }

      case 'review_form': {
        const s = await d.screen();
        if (!s.editing) return `ERROR: No form is open.\n${d.describe(s)}`;
        this.review = { snapshot: snapshot(s), atUserTurn: this.userTurns };
        const filled = s.fields.filter((f) => f.value).map((f) => `${f.label}: ${f.value}`);
        const missing = s.fields.filter((f) => f.required && !f.value).map((f) => f.label);
        return [
          `Form as it is on screen now: ${filled.join('; ') || '(nothing filled)'}.`,
          missing.length ? `Required but empty: ${missing.join(', ')}. Fill these before saving.` : 'All required fields are filled.',
          'Now read the key values back to the user and ask whether to save. Then wait for their answer.',
        ].join('\n');
      }

      case 'save_record': {
        const s = await d.screen();
        if (!s.editing) return `ERROR: No form is open.\n${d.describe(s)}`;
        const pre = a.preauthorized === true;
        if (!pre) {
          if (!this.review) return 'REFUSED: call review_form and confirm the values with the user first.';
          if (this.review.snapshot !== snapshot(s)) return 'REFUSED: the form changed since the last review_form. Review again and re-confirm with the user.';
          if (this.userTurns <= this.review.atUserTurn) return 'REFUSED: the user has not answered your confirmation question yet. Ask, and wait for their reply.';
        }
        const btn = d.saveButton(s);
        if (!btn) return 'ERROR: no Save button is visible.';
        const result = await this.step(turn, {
          what: 'click Save',
          say: a.say,
          selector: btn.selector,
          label: 'Save',
          grace: Math.max(config.agent.preActionGraceMs, 400),
          act: async () => {
            const r = await d.save();
            if (r.outcome === 'dialog') this.dialogAtUserTurn = this.userTurns;
            await d.screenshot(this.trace.nextScreenshotPath(`save-${r.outcome}`));
            return { ok: r.outcome === 'saved', message: r.message, screen: r.screen };
          },
        });
        if (/^Saved\./m.test(result) || /SUCCESS/.test(result)) {
          const after = await d.screen();
          const name = after.fields.find((f) => f.name === 'name')?.value || after.title;
          this.ledger.push(`SAVED contact "${name}" (${after.route.hash})`);
          this.review = null;
        }
        return result;
      }

      default:
        return `ERROR: unknown tool ${name}`;
    }
  }

  /**
   * One narrated UI action: point at the target, say the narration, give the user a beat to object,
   * then act and report the verified result. If the user barges in before the action starts, it is
   * cancelled and reported as not done.
   */
  private async step(
    turn: Turn,
    o: { what: string; say?: string; selector: string; label: string; grace?: number; act: () => Promise<{ ok: boolean; message: string; screen: Screen }> },
  ): Promise<string> {
    const d = this.driver;
    const signal = turn.abort.signal;
    this.ui.send({ type: 'point', rect: await d.rect(o.selector), label: o.label });
    if (o.say && !(await this.speak(o.say, turn))) {
      turn.actions.push({ what: o.what, status: 'cancelled' });
      return `CANCELLED: the user interrupted while you were explaining; "${o.label}" was NOT clicked.`;
    }
    await sleep(o.grace ?? config.agent.preActionGraceMs);
    if (signal.aborted) {
      turn.actions.push({ what: o.what, status: 'cancelled' });
      return `CANCELLED: the user interrupted; "${o.label}" was NOT clicked.`;
    }
    this.setState('acting');
    this.ui.send({ type: 'click_fx' });
    const r = await o.act();
    turn.actions.push({ what: o.what, status: r.ok ? 'done' : 'failed' });
    if (r.ok) this.ledger.push(o.what.replace(/^click/, 'clicked').replace(/^open/, 'opened'));
    this.lastScreen = r.screen;
    this.show({ type: 'transcript', role: 'action', text: `${r.ok ? '✓' : '✗'} ${r.message}`, id: `m${++this.msgSeq}`, extra: r.ok ? '' : 'bad' });
    this.ui.send({ type: 'clear_point' });
    return `${r.ok ? 'SUCCESS' : 'NOT DONE'}: ${r.message}\n[Screen after]\n${d.describe(r.screen)}`;
  }

  // ------------------------------------------------------------------ helpers

  private setState(s: AgentState) {
    this.state = s;
    this.ui.send({ type: 'status', state: s === 'idle' ? 'listening' : s });
  }

  private show(msg: Record<string, unknown>) {
    this.ui.send(msg);
    if (msg.id) {
      const i = this.display.findIndex((m) => m.id === msg.id);
      if (i >= 0) this.display[i] = msg;
      else this.display.push(msg);
    } else this.display.push(msg);
    if (this.display.length > 80) this.display.shift();
  }

  private pushMetrics() {
    const m = this.metrics;
    if (!m.speechEndAt || !m.firstAudioAt) return;
    const total = m.firstAudioAt - m.speechEndAt;
    const text = `last turn: speech-to-text ${m.sttMs ?? '-'} ms · model ${m.llmMs ?? '-'} ms · first word after ${(total / 1000).toFixed(1)} s`;
    this.ui.send({ type: 'metrics', text });
    this.trace.event('metrics', { ...m, firstWordMs: total });
  }

  /** Vocabulary hint for speech-to-text: what's on screen right now. */
  private sttPrompt(): string {
    const s = this.lastScreen;
    const words = new Set<string>(['EspoCRM', 'Contact', 'Contacts', 'Save', 'Cancel']);
    if (s) {
      s.fields.forEach((f) => f.value && words.add(f.value));
      s.fields.forEach((f) => words.add(f.label));
      s.list.forEach((r) => words.add(r.name));
    }
    const lastAgent = [...this.history].reverse().find((m) => m.role === 'assistant' && m.content) as { content: string } | undefined;
    return `${lastAgent?.content ?? ''} Vocabulary: ${[...words].join(', ')}.`;
  }
}

function snapshot(s: Screen) {
  return JSON.stringify(s.fields.map((f) => [f.name, f.value]));
}

function describeCall(tc: ToolCall) {
  const a = tc.arguments;
  if (tc.name === 'fill_fields' && Array.isArray(a.fields)) return `fill ${a.fields.map((f: any) => `${f.field} = "${f.value}"`).join(', ')}`;
  if (tc.name === 'save_record') return 'click Save';
  if (tc.name === 'click') return `click "${a.target}"`;
  if (tc.name === 'navigate') return `open ${a.section}`;
  return tc.name;
}

/** Share of the heard word trigrams that appear, in order, in what the agent said (0..1). */
function echoScore(heard: string, said: string) {
  const words = (x: string) => x.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
  const h = words(heard);
  if (h.length < 4) return 0;
  const saidText = ' ' + words(said).join(' ') + ' ';
  let hits = 0;
  for (let i = 0; i + 3 <= h.length; i++) if (saidText.includes(' ' + h.slice(i, i + 3).join(' ') + ' ')) hits++;
  return hits / (h.length - 2);
}

function isNoise(text: string) {
  const t = text.toLowerCase().replace(/[^a-z ]/g, '').trim();
  return !t || /^(um+|uh+|hm+|mm+|ah+|er+|you|thank you)$/.test(t);
}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e)),
    );
  });
}
