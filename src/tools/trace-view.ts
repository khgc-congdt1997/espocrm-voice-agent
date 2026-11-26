/**
 * Pretty-print a session trace, grouped by user turn, to debug a failed interaction:
 *   npm run trace                 # latest run in ./runs
 *   npm run trace -- runs/<id>    # a specific run
 *
 * For each turn it shows what was heard (and how long STT took), every model decision, every
 * tool call with the verified result, interruptions with what was cancelled, and latency.
 * Reading top to bottom usually tells you which stage went wrong:
 *   heard wrong -> STT line; understood wrong -> LLM/TOOL lines; acted wrong -> TOOL args;
 *   misread the screen -> tool result vs. the screenshots saved next to the trace.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const arg = process.argv[2];
let dir = arg;
if (!dir) {
  const base = 'runs';
  if (!existsSync(base)) throw new Error('No ./runs directory yet. Run the agent first.');
  dir = readdirSync(base)
    .map((d) => join(base, d))
    .filter((d) => existsSync(join(d, 'trace.jsonl')))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}
const file = dir.endsWith('.jsonl') ? dir : join(dir, 'trace.jsonl');
const events = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

const c = { dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m', mag: '\x1b[35m', cyan: '\x1b[36m', reset: '\x1b[0m' };
const ts = (t: number) => `${c.dim}${(t / 1000).toFixed(2).padStart(7)}s${c.reset}`;
console.log(`${c.dim}${file}${c.reset}\n`);
for (const e of events) {
  switch (e.type) {
    case 'vad.speech_start':
      console.log(`${ts(e.t)} ${c.dim}· user started speaking (agent was ${e.agentState})${c.reset}`);
      break;
    case 'vad.level':
      // Only worth a line when the mic picked up something but it wasn't loud enough to interrupt.
      if (!e.interrupted && e.micPeak >= e.bargeThr * 0.4)
        console.log(`${ts(e.t)} ${c.dim}· while agent spoke: loudest mic level ${e.micPeak} vs interrupt threshold ${e.bargeThr}${c.reset}`);
      break;
    case 'stt.result':
      console.log(`${ts(e.t)} ${c.cyan}HEARD${c.reset}  "${e.text}"  ${c.dim}(${e.audioMs} ms audio -> ${e.ms} ms STT)${c.reset}`);
      break;
    case 'user.text':
      console.log(`\n${ts(e.t)} ${c.blue}USER${c.reset}   "${e.text}" ${c.dim}[${e.source}]${c.reset}`);
      break;
    case 'llm.response':
      console.log(`${ts(e.t)} ${c.mag}MODEL${c.reset}  ${e.ms} ms -> ${e.toolCalls ? `tool ${e.toolCalls}` : 'reply'}${e.text ? `: "${e.text}"` : ''}`);
      break;
    case 'agent.say':
      console.log(`${ts(e.t)} ${c.green}SAYS${c.reset}   "${e.text}"`);
      break;
    case 'tool.call':
      console.log(`${ts(e.t)} ${c.yellow}ACT${c.reset}    ${e.name} ${JSON.stringify(e.args)}`);
      break;
    case 'tool.result': {
      const r = String(e.result ?? '');
      const bad = /^(ERROR|REFUSED|CANCELLED|NOT DONE|FAILED)/m.test(r);
      const firstLines = r.split('\n[Screen')[0].split('\n').map((l) => '         ' + l).join('\n');
      console.log(`${ts(e.t)} ${bad ? c.red : c.dim}${firstLines.trimStart() ? '    -> ' + firstLines.trim() : ''}${c.reset}`);
      break;
    }
    case 'interrupt':
      console.log(
        `${ts(e.t)} ${c.red}INTERRUPTED${c.reset} (${e.reason}) spoken=${JSON.stringify((e.spoken ?? []).map((s: any) => s.text + (s.complete ? '' : ' [cut]')))} actions=${JSON.stringify(e.actions)}`,
      );
      break;
    case 'metrics':
      console.log(`${ts(e.t)} ${c.dim}latency: STT ${e.sttMs ?? '-'} ms, first model call ${e.llmMs ?? '-'} ms, end of speech -> first agent word ${e.firstWordMs} ms${c.reset}`);
      break;
    case 'browser.api_error':
      console.log(`${ts(e.t)} ${c.red}API ${e.status}${c.reset} ${e.url} ${e.body ?? ''}`);
      break;
    case 'error':
      console.log(`${ts(e.t)} ${c.red}ERROR in ${e.where}: ${e.message}${c.reset}`);
      break;
    case 'info':
      console.log(`${ts(e.t)} ${c.dim}${e.message}${c.reset}`);
      break;
  }
}
const shots = readdirSync(dir.endsWith('.jsonl') ? join(dir, '..') : dir).filter((f) => f.endsWith('.png'));
if (shots.length) console.log(`\n${c.dim}screenshots: ${shots.join(', ')}${c.reset}`);
