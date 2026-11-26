/**
 * End-to-end conversation test with a scripted model (no API keys needed):
 *   ESPO_URL=http://127.0.0.1:8080/ npx tsx test/e2e.test.ts
 *
 * Drives the real pipeline (overlay bridge -> session -> LLM tool loop -> Playwright -> EspoCRM)
 * and checks the behaviours reviewers will poke at:
 *   1. guided creation (navigate, open form, fill, verify)
 *   2. Save is refused without a review, and after the form changes
 *   3. barge-in during the Save narration cancels the click, and the model is told so
 *   4. a correction is applied to exactly the right field
 *   5. the duplicate warning is surfaced and the agent can't click through it on its own
 *   6. the final record is really saved and shown
 *   7. a noise-only interruption resumes instead of derailing
 */
import { MockOpenAI, toneWav } from './mock-openai.js';

const mock = await new MockOpenAI().listen();
// E2E_STACK=free -> Gemini (OpenAI-compatible layer) + Groq Whisper + browser voice, i.e. the no-cost setup.
const FREE = process.env.E2E_STACK === 'free';
if (FREE) {
  Object.assign(process.env, {
    LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'test-key', GEMINI_BASE_URL: mock.url,
    STT_PROVIDER: 'groq', GROQ_API_KEY: 'test-key', GROQ_BASE_URL: mock.url,
    TTS_PROVIDER: 'browser',
  });
  mock.thoughtSignatures = true;
}
process.env.OPENAI_API_KEY = 'test-key';
process.env.OPENAI_BASE_URL = mock.url;
process.env.LLM_PROVIDER = process.env.LLM_PROVIDER ?? 'openai';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.ANTHROPIC_BASE_URL = mock.url.replace(/\/v1$/, '');
process.env.STT_PROVIDER = process.env.STT_PROVIDER ?? 'openai';
process.env.TTS_PROVIDER = process.env.TTS_PROVIDER ?? 'openai';
process.env.HEADLESS = process.env.HEADLESS ?? '1';
process.env.ESPO_URL = process.env.ESPO_URL ?? 'http://127.0.0.1:8080/';
process.env.RUNS_DIR = process.env.RUNS_DIR ?? 'runs-test';

const { start } = await import('../src/index.js');
const { config } = await import('../src/config.js');

let failures = 0;
const check = (cond: unknown, msg: string) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now().toString().slice(-6);
const LAST = `Doe${stamp}`;
const EMAIL = `jon.doe.${stamp}@example.com`;

const run = await start({ runId: `e2e-${stamp}` });
const { page, session, driver } = run;

// Record what the overlay is asked to play, so the test can barge in at the right moment.
await page.evaluate(`(() => {
  window.__plays = [];
  const orig = window.__agentOverlay.receive;
  window.__agentOverlay.receive = (m) => { if (m.type === 'play') window.__plays.push(m.text); return orig(m); };
})()`);
// Headless Chrome has no speech voices, so browser TTS would "finish" instantly. Simulate a real voice
// (25 ms per character, cancellable) so the barge-in timing in the free-stack run is realistic.
if (FREE)
  await page.evaluate(`(() => {
    const timers = new Set();
    const fake = {
      getVoices: () => [],
      speak(u) { const t = setTimeout(() => { timers.delete(t); u.onend && u.onend(); }, Math.max(300, u.text.length * 25)); timers.add(t); },
      cancel() { for (const t of timers) clearTimeout(t); timers.clear(); },
    };
    Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true });
  })()`);
const plays = async () => (await page.evaluate('window.__plays')) as string[];
const bridge = (msg: object) => page.evaluate(`window.__agentBridge(${JSON.stringify(msg)})`);
const wav = toneWav(800).toString('base64');

/** Simulate the user speaking: VAD start, then the finished utterance (transcribed by the mock). */
async function userSays(text: string) {
  mock.transcripts.push(text);
  await bridge({ type: 'speech_start' });
  await bridge({ type: 'utterance', audio: wav, durationMs: 900 });
}
async function waitForPlay(re: RegExp, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((await plays()).some((p) => re.test(p))) return true;
    await sleep(25);
  }
  return false;
}
const toolResultsSince = (n: number) =>
  mock.chatRequests.slice(n).flatMap((r: any) => r.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content as string));

try {
  // ---------------------------------------------------------------- greeting
  await session.idle();
  check(await waitForPlay(/walk you through adding a new contact/), 'greeting is spoken');

  // ---------------------------------------------------------------- guided creation + save gate
  mock.replies.push(
    { tool: { name: 'navigate', args: { section: 'Contacts', say: 'Contacts is in the menu on the left.' } } },
    { tool: { name: 'click', args: { target: 'Create Contact', say: 'The Create Contact button is at the top right.' } } },
    {
      tool: {
        name: 'fill_fields',
        args: {
          fields: [
            { field: 'First Name', value: 'John' },
            { field: 'lastName', value: LAST },
            { field: 'email', value: EMAIL },
          ],
          say: "I'll type the name and email into the form.",
        },
      },
    },
    { tool: { name: 'save_record', args: { say: 'Saving.', preauthorized: false } } }, // should be refused: no review yet
    { tool: { name: 'review_form', args: {} } },
    { text: `I have John ${LAST}, email ${EMAIL}. Shall I save?` },
  );
  let mark = mock.chatRequests.length;
  if (FREE) mock.failNextChat.push(429); // free-tier rate limit on the first call: must retry, not fail
  await userSays(`Add a contact called John ${LAST}, email ${EMAIL}`);
  await session.idle();
  let s = await driver.screen();
  check(s.route.mode === 'create', `agent opened the create form (${s.route.hash})`);
  check(s.fields.find((f) => f.name === 'firstName')?.value === 'John', 'first name typed and verified');
  check(s.fields.find((f) => f.name === 'emailAddress')?.value === EMAIL, 'email typed and verified');
  check(toolResultsSince(mark).some((r) => r.startsWith('REFUSED') && /review_form/.test(r)), 'save without review is refused in code');
  check(mock.chatRequests[mark].messages.at(-1).content.includes('[Screen now]'), 'user turn carries a description of the current screen');
  check((await plays()).some((p) => /menu on the left/.test(p)), 'narration was spoken before navigating');

  // ---------------------------------------------------------------- barge-in during Save narration
  mock.replies.push({ tool: { name: 'save_record', args: { say: "Great, I'm clicking Save at the top of the form now so the contact is stored.", preauthorized: false } } });
  mark = mock.chatRequests.length;
  mock.transcripts.push('yes, save it');
  await bridge({ type: 'speech_start' });
  await bridge({ type: 'utterance', audio: wav, durationMs: 700 });
  check(await waitForPlay(/clicking Save/), 'agent starts narrating the save');
  await sleep(150);
  // User talks over it with a correction.
  mock.replies.push(
    { tool: { name: 'fill_fields', args: { fields: [{ field: 'firstName', value: 'Jon' }], say: 'Fixing the first name.' } } },
    { tool: { name: 'save_record', args: { say: 'Saving.', preauthorized: false } } }, // refused: changed since review
    { tool: { name: 'review_form', args: {} } },
    { text: `Now it's Jon ${LAST}. Shall I save?` },
  );
  await userSays('wait, the first name is Jon without an h');
  await session.idle();
  s = await driver.screen();
  check(s.route.mode === 'create', 'Save was NOT clicked after the barge-in');
  const interruptedReq = mock.chatRequests.slice(mark).find((r: any) => /You were interrupted/.test(r.messages.at(-1)?.content ?? ''));
  check(!!interruptedReq, 'next model call is told it was interrupted');
  check(/Cancelled before running \(NOT done\): click Save/.test(interruptedReq?.messages.at(-1)?.content ?? ''), 'model is told the Save click was cancelled');
  check(/cut off/.test(interruptedReq?.messages.at(-1)?.content ?? ''), 'model is told its sentence was cut off');
  check(s.fields.find((f) => f.name === 'firstName')?.value === 'Jon', 'correction applied to First Name');
  check(s.fields.find((f) => f.name === 'lastName')?.value === LAST, 'Last Name untouched by the correction');
  check(toolResultsSince(mark).some((r) => /REFUSED: the form changed since the last review_form/.test(r)), 'save after an edit requires a fresh review');

  // ---------------------------------------------------------------- duplicate warning
  // Someone else already created "Jon Doe…" in the shared demo:
  await fetch(new URL('api/v1/Contact', config.espo.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`${config.espo.username}:${config.espo.password}`).toString('base64') },
    body: JSON.stringify({ firstName: 'Jon', lastName: LAST }),
  });
  mock.replies.push(
    { tool: { name: 'save_record', args: { say: 'Saving it now.', preauthorized: false } } },
    { tool: { name: 'click', args: { target: 'Create', say: 'Creating it anyway.' } } }, // must be refused
    { text: `EspoCRM warns that a Jon ${LAST} might already exist. Do you want me to create it anyway?` },
  );
  mark = mock.chatRequests.length;
  await userSays('yes go ahead');
  await session.idle();
  s = await driver.screen();
  check(!!s.dialog && /might already exist/.test(s.dialog.heading), 'duplicate warning is open, nothing saved yet');
  check(toolResultsSince(mark).some((r) => /Not saved yet\. EspoCRM opened a dialog/.test(r)), 'save result reports the dialog instead of success');
  check(toolResultsSince(mark).some((r) => /REFUSED: tell the user what the dialog says/.test(r)), 'agent cannot click through the duplicate warning on its own');

  mock.replies.push(
    { tool: { name: 'click', args: { target: 'Create', say: 'Okay, creating it anyway.' } } },
    { text: 'Done.' },
  );
  mark = mock.chatRequests.length;
  await userSays('yes, create it anyway');
  await session.idle();
  s = await driver.screen();
  check(s.route.mode === 'detail' && !!s.route.id, `record saved and its page is open (${s.route.hash})`);
  check(s.fields.find((f) => f.name === 'name')?.value === `Jon ${LAST}`, 'record page shows the corrected name');
  check(s.fields.find((f) => f.name === 'emailAddress')?.value === EMAIL, 'record page shows the email');
  check(toolResultsSince(mark).some((r) => /The record was saved/.test(r)), 'tool result confirms the save from the screen');
  const apiCheck = await fetch(new URL(`api/v1/Contact/${s.route.id}`, config.espo.url), {
    headers: { authorization: 'Basic ' + Buffer.from(`${config.espo.username}:${config.espo.password}`).toString('base64') },
  }).then((r) => r.json() as any);
  check(apiCheck.firstName === 'Jon' && apiCheck.lastName === LAST && apiCheck.emailAddress === EMAIL, 'record exists in the database with the right values');

  // ---------------------------------------------------------------- noise interruption resumes
  mock.replies.push(
    { tool: { name: 'point_at', args: { target: 'Accounts', say: 'This Accounts field links a contact to companies that already exist in the CRM, which is handy for reporting.' } } },
    { text: 'As I was saying, Accounts links the contact to existing companies.' },
  );
  mark = mock.chatRequests.length;
  mock.transcripts.push('what is the accounts field for?');
  await bridge({ type: 'speech_start' });
  await bridge({ type: 'utterance', audio: wav, durationMs: 900 });
  check(await waitForPlay(/This Accounts field/), 'agent explains a field while pointing at it');
  await bridge({ type: 'speech_start' }); // a cough
  await bridge({ type: 'utterance_discarded', reason: 'too short' });
  await session.idle();
  check(mock.chatRequests.slice(mark).some((r: any) => /only noise/.test(r.messages.at(-1)?.content ?? '')), 'noise-only interruption resumes the turn');
  check((await plays()).some((p) => /As I was saying/.test(p)), 'agent picks up where it left off');

  // ---------------------------------------------------------------- the agent hearing itself (speakers, no headphones)
  mock.replies.push({ text: 'Contacts can be linked to several accounts, and one of them is marked as the primary account.' }, { text: 'Sorry, as I was saying, one account is the primary.' });
  mark = mock.chatRequests.length;
  mock.transcripts.push('tell me more');
  await bridge({ type: 'speech_start' });
  await bridge({ type: 'utterance', audio: wav, durationMs: 700 });
  check(await waitForPlay(/several accounts/), 'agent starts answering');
  await sleep(100);
  await userSays('contacts can be linked to several accounts and one of them'); // its own voice through the mic
  await session.idle();
  check(!mock.chatRequests.slice(mark).some((r: any) => /User said: "contacts can be linked/.test(r.messages.at(-1)?.content ?? '')), 'own voice picked up by the mic is not treated as a user instruction');
  check((await plays()).some((p) => /as I was saying/.test(p)), 'agent resumes after hearing itself');

  if (FREE) check(mock.chatRequests.some((r: any) => r.messages.some((m: any) => m.tool_calls?.some((t: any) => t.extra_content?.google?.thought_signature))), 'Gemini thought signatures are echoed back');
  check(mock.errors.length === 0, `every model request was well-formed (${process.env.LLM_PROVIDER} format)${mock.errors.length ? ': ' + mock.errors.join(' | ') : ''}`);
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await run.page.screenshot({ path: `${run.trace.dir}/final.png` }).catch(() => {});
  await run.close();
  mock.close();
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
console.log(`trace: ${run.trace.dir}/trace.jsonl`);
process.exit(failures ? 1 : 0);
