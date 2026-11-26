import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';

/**
 * Structured trace of every interaction. Each line of runs/<id>/trace.jsonl is one event:
 * what the user said, what the model decided, what the browser saw before/after each action,
 * and how long each stage took. This is the tool for answering "why did it fail?":
 * misheard (stt.result), misunderstood (llm.response), wrong action (tool.call) or
 * misread screen (tool.result.observation vs. screenshot).
 */
export class Trace {
  readonly dir: string;
  private file: string;
  private t0 = Date.now();
  private shot = 0;

  constructor(runId = new Date().toISOString().replace(/[:.]/g, '-')) {
    this.dir = join(config.runsDir, runId);
    mkdirSync(this.dir, { recursive: true });
    this.file = join(this.dir, 'trace.jsonl');
    writeFileSync(this.file, '');
  }

  event(type: string, data: Record<string, unknown> = {}) {
    const rec = { t: Date.now() - this.t0, at: new Date().toISOString(), type, ...data };
    appendFileSync(this.file, JSON.stringify(rec) + '\n');
    const brief = summarize(type, data);
    if (brief) console.log(`[${(rec.t / 1000).toFixed(1).padStart(6)}s] ${brief}`);
  }

  nextScreenshotPath(label: string) {
    this.shot += 1;
    return join(this.dir, `${String(this.shot).padStart(3, '0')}-${label.replace(/[^a-z0-9-]+/gi, '_').slice(0, 40)}.png`);
  }
}

function summarize(type: string, d: Record<string, any>): string | null {
  switch (type) {
    case 'user.text':
      return `USER  ${JSON.stringify(d.text)}${d.source ? ` (${d.source})` : ''}`;
    case 'stt.result':
      return `STT   ${JSON.stringify(d.text)} in ${d.ms}ms`;
    case 'agent.say':
      return `AGENT ${JSON.stringify(d.text)}`;
    case 'tool.call':
      return `TOOL  ${d.name}(${JSON.stringify(d.args).slice(0, 160)})`;
    case 'tool.result':
      return `  ->  ${String(d.summary ?? '').slice(0, 200)}`;
    case 'llm.response':
      return `LLM   ${d.ms}ms${d.toolCalls ? ` tools=${d.toolCalls}` : ''}`;
    case 'interrupt':
      return `!! INTERRUPT (${d.reason})`;
    case 'error':
      return `ERROR ${d.where}: ${d.message}`;
    case 'info':
      return `INFO  ${d.message}`;
    default:
      return null;
  }
}
