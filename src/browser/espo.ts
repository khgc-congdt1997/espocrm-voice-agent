import type { Page } from 'playwright';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Trace } from '../trace.js';
import { config } from '../config.js';

const here = dirname(fileURLToPath(import.meta.url));
export const PAGE_SCRIPTS = readFileSync(join(here, 'page-scripts.js'), 'utf8');

export type FieldKind = 'text' | 'textarea' | 'email' | 'phone' | 'enum' | 'link' | 'linkMultiple' | 'bool' | 'date' | 'other' | 'display';

export interface Field {
  cell: string;
  cellLabel?: string;
  name: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  value: string;
  options?: string[];
  selector: string;
  inputSelector?: string;
  readOnly?: boolean;
}

export interface Screen {
  url: string;
  route: { hash: string; entity: string; mode: 'login' | 'home' | 'list' | 'create' | 'edit' | 'detail' | 'other'; id: string | null };
  title: string;
  editing: boolean;
  fields: Field[];
  buttons: { label: string; area: string; action: string; selector: string }[];
  nav: { label: string; href: string; selector: string }[];
  dialog: { title: string; heading: string; rows: string[]; hasForm: boolean; text: string } | null;
  errors: string[];
  list: { name: string; id: string; selector: string }[];
  loading: boolean;
}

export interface Rect { x: number; y: number; width: number; height: number }
export interface ActionResult { ok: boolean; message: string; screen: Screen }

/** Spoken/LLM-friendly names -> EspoCRM field names. Matching also uses on-screen labels, so this only covers synonyms. */
const SYNONYMS: Record<string, string[]> = {
  firstName: ['first', 'firstname', 'givenname', 'forename'],
  lastName: ['last', 'lastname', 'surname', 'familyname'],
  salutationName: ['salutation', 'title prefix', 'prefix', 'honorific'],
  emailAddress: ['email', 'emailaddress', 'mail'],
  phoneNumber: ['phone', 'phonenumber', 'mobile', 'telephone', 'cell', 'number'],
  accounts: ['account', 'company', 'organization', 'organisation', 'accounts'],
  account: ['account', 'company', 'organization', 'organisation'],
  title: ['jobtitle', 'position', 'role'],
  description: ['notes', 'note', 'description'],
  addressStreet: ['street', 'streetaddress'],
  addressCity: ['city', 'town'],
  addressState: ['state', 'province', 'region'],
  addressPostalCode: ['postalcode', 'zip', 'zipcode', 'postcode'],
  addressCountry: ['country'],
  assignedUser: ['assigneduser', 'assignee', 'owner', 'assignedto'],
};

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const digits = (s: string) => s.replace(/\D/g, '');

export class EspoDriver {
  private apiErrors: { at: number; status: number; method: string; url: string; body?: string }[] = [];

  constructor(
    readonly page: Page,
    private trace: Trace,
  ) {
    page.on('response', async (r) => {
      if (!r.url().includes('/api/v1/') || r.status() < 400) return;
      let body: string | undefined;
      try {
        body = (await r.text()).slice(0, 300);
      } catch {}
      this.apiErrors.push({ at: Date.now(), status: r.status(), method: r.request().method(), url: r.url(), body });
      this.trace.event('browser.api_error', { status: r.status(), url: r.url(), body });
    });
    page.on('dialog', async (d) => {
      this.trace.event('browser.native_dialog', { message: d.message(), type: d.type() });
      await d.dismiss().catch(() => {});
    });
  }

  // ---------------------------------------------------------------- reading

  async screen(): Promise<Screen> {
    await this.page.evaluate(PAGE_SCRIPTS); // idempotent; re-installs after a full reload
    return (await this.page.evaluate('window.__espoAgent.readScreen()')) as Screen;
  }

  /** Wait until EspoCRM has finished rendering (SPA routes render asynchronously). */
  async settle(timeoutMs = 6000, predicate?: (s: Screen) => boolean): Promise<Screen> {
    const start = Date.now();
    let last: Screen | null = null;
    let lastSig = '';
    let stableSince = Date.now();
    while (Date.now() - start < timeoutMs) {
      await this.page.waitForTimeout(150);
      let s: Screen;
      try {
        s = await this.screen();
      } catch {
        continue; // navigation in progress
      }
      const sig = JSON.stringify([s.url, s.title, s.editing, s.fields.map((f) => f.name + f.value), s.dialog, s.buttons.map((b) => b.label), s.list.length]);
      if (sig !== lastSig) {
        lastSig = sig;
        stableSince = Date.now();
      }
      last = s;
      const ready = !s.loading && (predicate ? predicate(s) : true);
      if (ready && Date.now() - stableSince >= 350) return s;
    }
    return last ?? this.screen();
  }

  /** Compact, model-friendly description of what is on screen right now. */
  describe(s: Screen): string {
    const lines: string[] = [];
    const where = s.title || s.route.hash;
    lines.push(`Page: ${where} (route ${s.route.hash || '#'}, mode: ${s.route.mode}${s.editing ? ', form is in edit mode' : ''})`);
    if (s.route.mode === 'login') lines.push('The login form is showing; the user is not logged in.');
    if (s.dialog) {
      lines.push(`OPEN DIALOG: ${[s.dialog.title, s.dialog.heading].filter(Boolean).join(' - ') || '(untitled)'}`);
      if (s.dialog.rows.length) lines.push('  Dialog lists: ' + s.dialog.rows.join(' || '));
      if (s.dialog.text) lines.push('  Dialog text: ' + s.dialog.text);
    }
    if (s.fields.length) {
      lines.push(s.editing ? 'Form fields (field id - label = current value):' : 'Record fields (label = value):');
      for (const f of s.fields) {
        if (!s.editing) {
          if (['complexCreated', 'complexModified', 'followers', 'portalUser'].includes(f.name)) continue;
          lines.push(`  ${f.label} = ${JSON.stringify(f.value)}`);
          continue;
        }
        const extra: string[] = [];
        if (f.required) extra.push('required');
        if (f.kind === 'enum' && f.options?.length) extra.push(`options: ${f.options.join(', ')}`);
        if (f.kind === 'link' || f.kind === 'linkMultiple') extra.push('links to an existing record; must match an existing name');
        if (f.kind === 'date') extra.push('date');
        if (f.readOnly) extra.push('not editable by the agent');
        lines.push(`  ${f.name} - ${f.label} = ${JSON.stringify(f.value)}${extra.length ? ` [${extra.join('; ')}]` : ''}`);
      }
    }
    if (s.list.length) lines.push('List rows: ' + s.list.map((r) => r.name).join(' | '));
    if (s.buttons.length) lines.push('Buttons: ' + s.buttons.map((b) => b.label).join(', '));
    if (!s.dialog && s.nav.length) lines.push('Navigation menu: ' + s.nav.map((n) => n.label).join(', '));
    lines.push('Errors on screen: ' + (s.errors.length ? s.errors.join(' | ') : 'none'));
    return lines.join('\n');
  }

  async rect(selector: string): Promise<Rect | null> {
    await this.page.evaluate(PAGE_SCRIPTS);
    const loc = this.page.locator(selector).first();
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: 1500 });
    } catch {}
    return (await this.page.evaluate(`window.__espoAgent.rectOf(${JSON.stringify(selector)})`)) as Rect | null;
  }

  // ---------------------------------------------------------------- resolving targets

  resolveField(s: Screen, ref: string): Field | { error: string } {
    const k = key(ref);
    const fields = s.fields;
    const byName = fields.find((f) => key(f.name) === k) || fields.find((f) => key(f.label) === k);
    if (byName) return byName;
    const syn = fields.find((f) => (SYNONYMS[f.name] || []).some((x) => key(x) === k));
    if (syn) return syn;
    const partial = fields.filter((f) => key(f.label).includes(k) || (k.length > 3 && k.includes(key(f.label))));
    if (partial.length === 1) return partial[0];
    if (!fields.length) return { error: 'There is no form on screen.' };
    return { error: `No field matches "${ref}". Available fields: ${fields.map((f) => `${f.name} (${f.label})`).join(', ')}` };
  }

  async findClickable(text: string): Promise<{ label: string; selector: string; type: string } | null> {
    await this.page.evaluate(PAGE_SCRIPTS);
    return (await this.page.evaluate(`window.__espoAgent.findTarget(${JSON.stringify(text)})`)) as any;
  }

  navTarget(s: Screen, section: string) {
    const k = key(section);
    return (
      s.nav.find((n) => key(n.label) === k) ||
      s.nav.find((n) => key(n.href) === k || key(n.href) === k.replace(/s$/, '')) ||
      s.nav.find((n) => key(n.label).startsWith(k) || k.startsWith(key(n.label)))
    );
  }

  saveButton(s: Screen) {
    const inDialog = s.dialog?.hasForm;
    return s.buttons.find((b) => (b.action === 'save' || /^save$/i.test(b.label)) && (inDialog ? b.area === 'dialog' : b.area === 'record'));
  }

  // ---------------------------------------------------------------- acting

  async ensureLoggedIn(onNeedManualLogin?: () => void): Promise<Screen> {
    const page = this.page;
    if (!page.url().startsWith(config.espo.url)) await page.goto(config.espo.url, { waitUntil: 'domcontentloaded' });
    const appOrLogin = async (timeout: number) =>
      page
        .waitForFunction(() => !!document.querySelector('#navbar a.nav-link[href^="#"]') || !!document.querySelector('#login-form'), null, { timeout })
        .catch(() => null);
    // The app is up when any menu link is visible (which ones are visible depends on window width).
    const appVisible = (timeout: number) =>
      page
        .waitForFunction(() => [...document.querySelectorAll('#navbar a.nav-link[href^="#"]')].some((a) => (a as HTMLElement).offsetParent !== null), null, { timeout })
        .catch(() => null);
    // The shared public demo is often slow; give it time, and reload once if nothing has rendered.
    if (!(await appOrLogin(45000))) {
      this.trace.event('info', { message: 'Neither the app nor the login form appeared; reloading once.' });
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await appOrLogin(45000);
    }
    const loginForm = page.locator('#login-form');
    const loginVisible = await loginForm.isVisible().catch(() => false);
    if (loginVisible) {
      this.trace.event('info', { message: 'Login form detected; signing in with configured demo credentials.' });
      // The demo has used both a text field and a dropdown for the username, and a visible or a
      // hidden pre-filled password; only fill what is empty and editable.
      const user = page.locator('#field-userName');
      const pass = page.locator('#field-password');
      const userTag = await user.evaluate((el) => el.tagName).catch(() => '');
      if (userTag === 'SELECT') {
        if (!(await user.inputValue().catch(() => ''))) await user.selectOption(config.espo.username).catch(() => {});
      } else if (userTag && !(await user.inputValue().catch(() => ''))) await user.fill(config.espo.username);
      if ((await pass.isVisible().catch(() => false)) && !(await pass.inputValue().catch(() => ''))) await pass.fill(config.espo.password);
      let ok = null;
      for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
        // A second click is only safe if the form is still there (the first may have been swallowed while the page was busy).
        if (attempt > 1 && !(await loginForm.isVisible().catch(() => false))) {
          ok = await appVisible(30000);
          break;
        }
        await page.locator('#btn-login').click({ timeout: 10000 }).catch(() => {});
        ok = await appVisible(30000);
        if (!ok) this.trace.event('info', { message: `Login attempt ${attempt} did not reach the app yet.` });
      }
      if (!ok) {
        this.trace.event('info', { message: 'Automatic login did not succeed. Please log in manually in the browser window.' });
        onNeedManualLogin?.();
        await appVisible(10 * 60_000);
      }
    }
    return this.settle(8000);
  }

  /** Set by the overlay integration: makes the voice panel click-through if it happens to cover a target. */
  onObstructed?: (passThrough: boolean) => Promise<void>;

  async clickSelector(selector: string) {
    const loc = this.page.locator(selector).first();
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    try {
      await loc.click({ timeout: 5000 });
    } catch (e: any) {
      if (!this.onObstructed || !/intercepts pointer events/.test(String(e?.message))) throw e;
      await this.onObstructed(true);
      try {
        await loc.click({ timeout: 4000 });
      } finally {
        await this.onObstructed(false);
      }
    }
  }

  /** Navigate via the left menu, exactly as a user would. */
  async navigate(section: string): Promise<ActionResult> {
    const before = await this.screen();
    const t = this.navTarget(before, section);
    if (!t) return { ok: false, message: `There is no "${section}" item in the navigation menu.`, screen: before };
    await this.clickSelector(t.selector);
    const s = await this.settle(8000, (x) => x.route.hash.split('/')[0] === t.href.split('/')[0] || !!x.dialog);
    if (s.dialog) return { ok: false, message: `A dialog opened instead of navigating: ${s.dialog.title || s.dialog.heading}`, screen: s };
    const ok = s.route.hash.split('/')[0] === t.href.split('/')[0];
    return { ok, message: ok ? `Now on ${s.title || t.label}.` : `Clicked "${t.label}" but the page did not change (still on ${s.route.hash}).`, screen: s };
  }

  async click(selector: string, label: string): Promise<ActionResult> {
    const before = await this.screen();
    await this.clickSelector(selector);
    const s = await this.settle(6000, (x) => x.url !== before.url || JSON.stringify(x.dialog) !== JSON.stringify(before.dialog) || x.editing !== before.editing);
    const changed = s.url !== before.url || JSON.stringify(s.dialog) !== JSON.stringify(before.dialog) || s.editing !== before.editing;
    return { ok: true, message: changed ? `Clicked "${label}". Now on ${s.title || s.route.hash}${s.dialog ? ' with a dialog open' : ''}.` : `Clicked "${label}"; the page did not visibly change.`, screen: s };
  }

  /** Fill one field the way a person would (click, select all, type) and read the value back to verify it stuck. */
  async fill(field: Field, value: string): Promise<{ ok: boolean; message: string; observed: string }> {
    const page = this.page;
    const delay = config.agent.typingDelayMs;
    const loc = page.locator(field.selector).first();
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    const readBack = async () => {
      const s = await this.screen();
      const f = s.fields.find((x) => x.name === field.name && x.cell === field.cell);
      return { s, value: f?.value ?? '' };
    };

    switch (field.kind) {
      case 'text':
      case 'textarea':
      case 'email':
      case 'phone':
      case 'date': {
        await loc.click({ timeout: 4000 });
        await loc.press('ControlOrMeta+a');
        await loc.press('Backspace');
        if (value) {
          if (value.length > 60) await loc.fill(value);
          else await loc.pressSequentially(value, { delay });
        }
        await loc.dispatchEvent('change');
        await loc.press('Tab').catch(() => {});
        await page.waitForTimeout(150);
        const { value: got } = await readBack();
        const ok = field.kind === 'phone' ? digits(got).endsWith(digits(value)) || digits(value).endsWith(digits(got)) : got.trim() === value.trim();
        return { ok, observed: got, message: ok ? `${field.label} now shows "${got}".` : `Typed "${value}" into ${field.label} but it shows "${got}".` };
      }
      case 'bool': {
        const want = /^(1|true|yes|on|checked)$/i.test(value);
        await loc.setChecked(want);
        const { value: got } = await readBack();
        return { ok: (got === 'yes') === want, observed: got, message: `${field.label} is ${got === 'yes' ? 'checked' : 'unchecked'}.` };
      }
      case 'enum': {
        const sel = field.inputSelector!;
        const opts = field.options ?? [];
        const target = value === '' ? '' : opts.find((o) => key(o) === key(value)) ?? opts.find((o) => key(o).startsWith(key(value)));
        if (target === undefined) return { ok: false, observed: field.value, message: `"${value}" is not an option for ${field.label}. Options: ${opts.join(', ')}.` };
        await loc.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(200);
        const shown = (await page.evaluate(`window.__espoAgent.selectizeOptions(${JSON.stringify(sel)})`)) as { text: string; value: string; selector: string }[];
        const optEl = shown.find((o) => key(o.text) === key(target));
        if (optEl && target !== '') await page.locator(optEl.selector).click({ timeout: 3000 }).catch(() => {});
        // Fall back to the widget API if the visual click did not take (or to clear the value).
        let { value: got } = await readBack();
        if (key(got) !== key(target)) {
          const v = shown.find((o) => key(o.text) === key(target))?.value ?? target;
          await page.evaluate(`window.__espoAgent.setSelectizeValue(${JSON.stringify(sel)}, ${JSON.stringify(v)})`);
          got = (await readBack()).value;
        }
        // Never press Escape here: in an EspoCRM edit view Esc means "Cancel" and opens a discard-changes dialog.
        await page.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
        const ok = key(got) === key(target);
        return { ok, observed: got, message: ok ? `${field.label} is set to "${got || '(empty)'}".` : `Tried to set ${field.label} to "${target}" but it shows "${got}".` };
      }
      case 'link':
      case 'linkMultiple': {
        const cell = `.cell[data-name="${field.cell}"]`;
        if (value === '') {
          const clearBtns = page.locator(`${cell} [data-action="clearLink"]:visible, ${cell} .link-container [data-action="clearLink"]`);
          const n = await clearBtns.count();
          for (let i = n - 1; i >= 0; i--) await clearBtns.nth(i).click().catch(() => {});
          const { value: got } = await readBack();
          return { ok: got === '', observed: got, message: got === '' ? `${field.label} is now empty.` : `Could not clear ${field.label}; it shows "${got}".` };
        }
        await loc.click({ timeout: 4000 });
        await loc.press('ControlOrMeta+a');
        await loc.press('Backspace');
        await loc.pressSequentially(value, { delay: Math.max(delay, 50) });
        let suggestions: { text: string; selector: string }[] = [];
        const until = Date.now() + 4000;
        while (Date.now() < until) {
          await page.waitForTimeout(200);
          suggestions = (await page.evaluate('window.__espoAgent.autocompleteSuggestions()')) as any;
          if (suggestions.length) {
            await page.waitForTimeout(250); // let the list finish updating for the full query
            suggestions = (await page.evaluate('window.__espoAgent.autocompleteSuggestions()')) as any;
            break;
          }
        }
        const k = key(value);
        const exact = suggestions.filter((x) => key(x.text) === k);
        const starts = suggestions.filter((x) => key(x.text).startsWith(k));
        const pick = exact[0] ?? (starts.length === 1 ? starts[0] : suggestions.length === 1 ? suggestions[0] : undefined);
        if (!pick) {
          // Leave the field clean rather than with half-typed text.
          await loc.press('ControlOrMeta+a');
          await loc.press('Backspace');
          await page.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
          const msg = suggestions.length
            ? `Several ${field.label} records match "${value}": ${suggestions.map((x) => x.text).join(', ')}. Ask the user which one.`
            : `No existing ${field.label === 'Accounts' ? 'account' : field.label} named "${value}" was found, so nothing was linked. It has to exist in the CRM first.`;
          return { ok: false, observed: (await readBack()).value, message: msg };
        }
        await page.locator(pick.selector).click({ timeout: 3000 });
        await page.waitForTimeout(300);
        const { value: got } = await readBack();
        const ok = key(got).includes(key(pick.text));
        return { ok, observed: got, message: ok ? `${field.label} is linked to "${pick.text}".` : `Picked "${pick.text}" but ${field.label} shows "${got}".` };
      }
      default:
        return { ok: false, observed: field.value, message: `The agent cannot edit the "${field.label}" field type yet.` };
    }
  }

  /** Click Save and wait for a definite outcome: saved record, duplicate warning, validation error or server error. */
  async save(): Promise<{ outcome: 'saved' | 'dialog' | 'invalid' | 'error' | 'unknown'; message: string; screen: Screen; recordId?: string }> {
    const before = await this.screen();
    const btn = this.saveButton(before);
    if (!btn) return { outcome: 'error', message: 'There is no Save button on screen.', screen: before };
    const since = Date.now();
    await this.clickSelector(btn.selector);
    const deadline = Date.now() + 12000;
    let s = before;
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(250);
      s = await this.screen().catch(() => s);
      const apiErr = this.apiErrors.find((e) => e.at >= since && e.method !== 'GET');
      if (s.route.mode === 'detail' && s.route.id && !s.editing) {
        s = await this.settle(4000, (x) => x.fields.length > 0);
        return { outcome: 'saved', message: `Saved. The record page is open (id ${s.route.id}).`, screen: s, recordId: s.route.id ?? undefined };
      }
      if (s.dialog && !s.dialog.hasForm) return { outcome: 'dialog', message: `Not saved yet. EspoCRM opened a dialog: ${s.dialog.heading || s.dialog.title}.`, screen: s };
      if (s.errors.length && s.editing) return { outcome: 'invalid', message: `Not saved. EspoCRM reports: ${s.errors.join(' | ')}`, screen: s };
      if (apiErr && apiErr.status !== 409) return { outcome: 'error', message: `Not saved. The server answered ${apiErr.status}${apiErr.body ? `: ${apiErr.body}` : ''}.`, screen: s };
    }
    return { outcome: 'unknown', message: 'Clicked Save but could not confirm the result within 12 seconds.', screen: s };
  }

  async screenshot(path: string) {
    await this.page.screenshot({ path }).catch(() => {});
  }
}
