/**
 * Hosted mode end to end: server + a separate "viewer" browser that opens the link.
 *   ESPO_URL=http://127.0.0.1:8080/ npx tsx test/web.test.ts
 * Checks: access key, live frames reach the viewer, the greeting plays in the viewer, a typed
 * request creates a contact on the server-side CRM, the viewer can click inside the streamed CRM,
 * and the seat limit.
 */
import { chromium } from 'playwright';
import { MockOpenAI } from './mock-openai.js';

const mock = await new MockOpenAI().listen();
Object.assign(process.env, {
  OPENAI_API_KEY: 'test-key',
  OPENAI_BASE_URL: mock.url,
  LLM_PROVIDER: 'openai',
  STT_PROVIDER: 'openai',
  TTS_PROVIDER: 'openai',
  ESPO_URL: process.env.ESPO_URL ?? 'http://127.0.0.1:8080/',
  RUNS_DIR: 'runs-test',
  DEMO_ACCESS_KEY: 'letmein',
  MAX_SESSIONS: '1',
});
const { listen, shutdown } = await import('../src/server.js');
const { config } = await import('../src/config.js');
const port = await listen(0);
const base = `http://127.0.0.1:${port}/`;

let failures = 0;
const check = (c: unknown, m: string) => (console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`), c || failures++);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now().toString().slice(-6);

const viewer = await chromium.launch({
  headless: true,
  channel: config.browser.channel || undefined,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
try {
  // Wrong key
  const p0 = await viewer.newPage();
  await p0.goto(base + '?key=wrong');
  await p0.click('#start');
  await p0.waitForFunction(() => /access key/.test(document.getElementById('phase')!.textContent || ''), null, { timeout: 10000 });
  check(true, 'wrong access key is rejected');
  await p0.close();

  const page = await viewer.newPage({ viewport: { width: 1500, height: 900 } });
  await page.goto(base + '?key=letmein');
  await page.evaluate(() => {
    (window as any).__plays = [];
    const o = (window as any).__agentOverlay;
    const orig = o.receive;
    o.receive = (m: any) => (m.type === 'play' && (window as any).__plays.push(m.text), orig(m));
  });
  await page.click('#start');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('cover')!).display === 'none', null, { timeout: 60000 });
  check(true, 'session started: browser launched and signed in on the server');
  await page.waitForFunction(() => (window as any).__plays.some((t: string) => /walk you through/.test(t)), null, { timeout: 20000 });
  check(true, 'greeting audio delivered to the viewer');
  const painted = await page.evaluate(() => {
    const c = document.getElementById('screen') as HTMLCanvasElement;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let nonBlank = 0;
    for (let i = 0; i < d.length; i += 4 * 97) if (d[i + 3] && (d[i] < 240 || d[i + 1] < 240)) nonBlank++;
    return { w: c.width, h: c.height, nonBlank };
  });
  check(painted.w === 1440 && painted.nonBlank > 50, `live CRM frames are drawn in the viewer (${painted.w}x${painted.h})`);

  // Second viewer while the only seat is taken
  const p2 = await viewer.newPage();
  await p2.goto(base + '?key=letmein');
  await p2.click('#start');
  await p2.waitForFunction(() => /seats are in use/.test(document.getElementById('phase')!.textContent || ''), null, { timeout: 10000 });
  check(true, 'seat limit enforced');
  await p2.close();

  // Typed request (same path as a voice transcript) -> contact created on the server-side CRM
  mock.replies.push(
    { tool: { name: 'navigate', args: { section: 'Contacts', say: 'Contacts is in the menu on the left.' } } },
    { tool: { name: 'click', args: { target: 'Create Contact', say: 'Create Contact is at the top right.' } } },
    { tool: { name: 'fill_fields', args: { fields: [{ field: 'firstName', value: 'Web' }, { field: 'lastName', value: `Viewer${stamp}` }, { field: 'account', value: 'Globex' }], say: "I'll fill in the name and company." } } },
    { tool: { name: 'review_form', args: {} } },
    { text: `I have Web Viewer${stamp} at Globex. Shall I save?` },
  );
  await page.evaluate(() => (window as any).__agentBridge({ type: 'text', text: 'add Web Viewer at Globex' }));
  await page.waitForFunction(() => (window as any).__plays.some((t: string) => /Shall I save/.test(t)), null, { timeout: 60000 });
  mock.replies.push({ tool: { name: 'save_record', args: { say: 'Saving now.', preauthorized: false } } }, { text: 'Saved.' });
  await page.evaluate(() => (window as any).__agentBridge({ type: 'text', text: 'yes save' }));
  await page.waitForFunction(() => (window as any).__plays.includes('Saved.'), null, { timeout: 60000 });
  const auth = { authorization: 'Basic ' + Buffer.from(`${config.espo.username}:${config.espo.password}`).toString('base64') };
  const found: any = await fetch(new URL(`api/v1/Contact?where[0][type]=equals&where[0][attribute]=lastName&where[0][value]=Viewer${stamp}`, config.espo.url), { headers: auth }).then((r) => r.json());
  check(found.total === 1 && found.list[0].accountName === 'Globex', 'contact created through the hosted session, linked to Globex');
  await page.screenshot({ path: `runs-test/web-viewer-${stamp}.png` });

  // The viewer clicks "Contacts" in the streamed CRM themselves.
  const box = (await page.locator('#screen').boundingBox())!;
  const nav = { x: 80, y: 208 }; // "Contacts" in EspoCRM's left menu at 1440x900
  await page.mouse.click(box.x + (nav.x / 1440) * box.width, box.y + (nav.y / 900) * box.height);
  await sleep(2500);
  mock.replies.push({ tool: { name: 'read_screen', args: {} } }, { text: 'You are on the contacts list.' });
  const before = mock.chatRequests.length;
  await page.evaluate(() => (window as any).__agentBridge({ type: 'text', text: 'where am I now?' }));
  await page.waitForFunction(() => (window as any).__plays.includes('You are on the contacts list.'), null, { timeout: 30000 });
  check(/mode: list/.test(mock.chatRequests[before].messages.at(-1).content) && /Contact/.test(mock.chatRequests[before].messages.at(-1).content), "viewer's own click in the CRM worked, and the agent sees the new screen");
  await page.screenshot({ path: `runs-test/web-viewer-list-${stamp}.png` });
  check(mock.errors.length === 0, 'model requests well-formed');
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await viewer.close();
  await shutdown();
  mock.close();
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
