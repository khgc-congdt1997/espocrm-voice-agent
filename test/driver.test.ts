/**
 * Exercises the browser layer against a real EspoCRM (no LLM, no audio):
 *   ESPO_URL=http://127.0.0.1:8080/ npx tsx test/driver.test.ts
 * Covers navigation, every field type on the Contact form, validation, the duplicate
 * warning, a missing account, and verifying the saved record.
 */
import { chromium } from 'playwright';
import { EspoDriver, PAGE_SCRIPTS, type Field } from '../src/browser/espo.js';
import { Trace } from '../src/trace.js';
import { config } from '../src/config.js';

let failures = 0;
const check = (cond: unknown, msg: string) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
};

const browser = await chromium.launch({ headless: true, channel: config.browser.channel || undefined });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript({ content: PAGE_SCRIPTS });
const page = await context.newPage();
const trace = new Trace('driver-test');
const d = new EspoDriver(page, trace);
try {
  let s = await d.ensureLoggedIn();
  check(s.nav.some((n) => n.label === 'Contacts'), 'logged in and navigation menu is visible');

  let r = await d.navigate('contacts');
  check(r.ok && r.screen.route.entity === 'Contact' && r.screen.route.mode === 'list', `navigate("contacts") -> ${r.message}`);

  const create = await d.findClickable('Create Contact');
  check(!!create, 'found "Create Contact" button');
  r = await d.click(create!.selector, create!.label);
  check(r.screen.route.mode === 'create' && r.screen.editing, `create form open (${r.screen.route.hash})`);
  console.log(d.describe(r.screen));

  const f = (ref: string) => {
    const x = d.resolveField(r.screen, ref);
    if ('error' in x) throw new Error(x.error);
    return x as Field;
  };
  check(f('surname').name === 'lastName', 'synonym "surname" resolves to lastName');
  check(f('email').name === 'emailAddress', 'synonym "email" resolves to emailAddress');
  check(f('company').cell === 'accounts', 'synonym "company" resolves to accounts');

  // Required-field validation
  let sv = await d.save();
  check(sv.outcome === 'invalid', `empty save is rejected: ${sv.message}`);

  const stamp = Date.now().toString().slice(-5);
  const res1 = await d.fill(f('firstName'), 'Jon');
  check(res1.ok, `first name: ${res1.message}`);
  // Correction before save (the "interrupt and fix the name" case)
  r.screen = await d.screen();
  const res1b = await d.fill(f('firstName'), 'John');
  check(res1b.ok && res1b.observed === 'John', `corrected first name: ${res1b.message}`);
  r.screen = await d.screen();
  const res2 = await d.fill(f('lastName'), 'Smith');
  check(res2.ok, `last name: ${res2.message}`);
  r.screen = await d.screen();
  const res3 = await d.fill(f('salutation'), 'dr');
  check(res3.ok && res3.observed === 'Dr.', `salutation: ${res3.message}`);
  r.screen = await d.screen();
  const res4 = await d.fill(f('email'), `john.smith${stamp}@example.com`);
  check(res4.ok, `email: ${res4.message}`);
  r.screen = await d.screen();
  const res5 = await d.fill(f('phone'), '4155550123');
  check(res5.ok, `phone: ${res5.message}`);
  r.screen = await d.screen();
  const res6 = await d.fill(f('account'), 'Nonexistent Widgets Ltd');
  check(!res6.ok && /No existing/.test(res6.message), `missing account is reported: ${res6.message}`);
  r.screen = await d.screen();
  check(f('account').value === '', 'account input left clean after a failed lookup');
  const res7 = await d.fill(f('account'), 'Acme');
  check(res7.ok && /Acme Corporation/.test(res7.observed), `account autocomplete: ${res7.message}`);
  r.screen = await d.screen();
  const res8 = await d.fill(f('city'), 'Da Nang');
  check(res8.ok, `city: ${res8.message}`);

  // Duplicate warning (a "John Smith" already exists)
  sv = await d.save();
  check(sv.outcome === 'dialog', `duplicate warning surfaces as a dialog: ${sv.message}`);
  console.log(d.describe(sv.screen));
  const cancel = sv.screen.buttons.find((b) => /cancel/i.test(b.label));
  r = await d.click(cancel!.selector, cancel!.label);
  check(!r.screen.dialog && r.screen.editing, 'dialog cancelled, still editing, nothing saved');

  r.screen = await d.screen();
  const res9 = await d.fill(f('lastName'), `Smith-${stamp}`);
  check(res9.ok, `changed last name to unique: ${res9.message}`);
  sv = await d.save();
  check(sv.outcome === 'saved' && !!sv.recordId, `saved: ${sv.message}`);
  console.log(d.describe(sv.screen));
  const name = sv.screen.fields.find((x) => x.name === 'name')?.value;
  check(name === `Dr. John Smith-${stamp}`, `detail view shows the saved name (${name})`);
  check(sv.screen.fields.find((x) => x.name === 'accounts')?.value.includes('Acme Corporation'), 'detail view shows the linked account');
  await d.screenshot(trace.nextScreenshotPath('saved'));

  // Back to the list and open the record again
  r = await d.navigate('Contacts');
  const row = await d.findClickable(`John Smith-${stamp}`);
  check(!!row, 'saved contact appears in the list');
} catch (e) {
  failures++;
  console.error(e);
  await page.screenshot({ path: trace.nextScreenshotPath('failure') });
} finally {
  await browser.close();
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
