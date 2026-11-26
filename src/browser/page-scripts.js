// In-page helpers for reading EspoCRM's UI. Injected with addInitScript and called by
// string expressions from Node (plain JS on purpose, so no transpiler helpers leak into the page).
(() => {
  if (window.__espoAgent) return;

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    if (el.closest('#voice-agent-overlay-host')) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const EMPTY_DISPLAY = new Set(['None', 'none', '—', '-']);

  function route() {
    const hash = location.hash || '#';
    const parts = hash.replace(/^#/, '').split('?')[0].split('/').filter(Boolean);
    const entity = parts[0] || '';
    let mode = 'other';
    if (document.querySelector('#login-form') && isVisible(document.querySelector('#login-form'))) mode = 'login';
    else if (!entity) mode = 'home';
    else if (parts.length === 1) mode = 'list';
    else if (parts[1] === 'create') mode = 'create';
    else if (parts[1] === 'edit') mode = 'edit';
    else if (parts[1] === 'view') mode = 'detail';
    return { hash, entity, mode, id: parts[1] === 'view' || parts[1] === 'edit' ? parts[2] || null : null };
  }

  function openModal() {
    const modals = [...document.querySelectorAll('.modal-dialog')].filter(isVisible);
    return modals[modals.length - 1] || null;
  }

  /** The container whose form the agent should work with: an open quick-create modal, else the main record. */
  function recordScope() {
    const m = openModal();
    if (m && m.querySelector('.record .cell[data-name]')) return m.querySelector('.record');
    return document.querySelector('#main .record');
  }

  let tagSeq = 0;
  /** Give an element a stable attribute so Node can target it with a selector. */
  function tag(el) {
    if (!el.dataset.agentTarget) el.dataset.agentTarget = String(++tagSeq);
    return `[data-agent-target="${el.dataset.agentTarget}"]`;
  }

  function labelOf(cell) {
    const l = cell.querySelector(':scope > label, label.control-label');
    if (!l) return cell.dataset.name;
    const t = l.querySelector('.label-text');
    return norm((t || l).textContent).replace(/\s*\*$/, '');
  }
  const isRequired = (cell) => !!cell.querySelector('.required-sign') || /\*\s*$/.test(norm(cell.querySelector('label')?.textContent));

  function enumInfo(select) {
    let options = [];
    if (select.selectize) options = Object.values(select.selectize.options).map((o) => ({ value: o.value, text: o.text }));
    else options = [...select.options].map((o) => ({ value: o.value, text: norm(o.textContent) }));
    const value = select.selectize ? select.selectize.getValue() : select.value;
    const opt = options.find((o) => o.value === value);
    return { value: opt ? opt.text || opt.value : value, options: options.filter((o) => o.value !== '').map((o) => o.text || o.value) };
  }

  /** Describe every editable field in the current form, splitting composite fields (name, address) into parts. */
  function scanEditFields(scope) {
    const out = [];
    for (const cell of scope.querySelectorAll('.cell[data-name]')) {
      if (!isVisible(cell)) continue;
      const name = cell.dataset.name;
      const field = cell.querySelector('.field');
      if (!field) continue;
      const label = labelOf(cell);
      const required = isRequired(cell);
      const base = { cell: name, cellLabel: label, required };

      // Person name: salutation + first/middle/last.
      if (field.querySelector('input[data-name="firstName"], input[data-name="lastName"]')) {
        const sal = field.querySelector('select[data-name="salutationName"]');
        if (sal) {
          const e = enumInfo(sal);
          const ui = sal.parentElement.querySelector('.selectize-input') || sal;
          out.push({ ...base, required: false, name: 'salutationName', label: 'Salutation', kind: 'enum', value: e.value, options: e.options, selector: tag(ui), inputSelector: tag(sal) });
        }
        for (const [sub, lab] of [['firstName', 'First Name'], ['middleName', 'Middle Name'], ['lastName', 'Last Name']]) {
          const inp = field.querySelector(`input[data-name="${sub}"]`);
          if (inp && isVisible(inp))
            out.push({ ...base, required: sub === 'lastName' && required, name: sub, label: norm(inp.placeholder) || lab, kind: 'text', value: inp.value, selector: tag(inp) });
        }
        continue;
      }
      // Address: street/city/state/postal code/country.
      if (field.querySelector('[data-name$="Street"], [data-name$="City"]')) {
        for (const inp of field.querySelectorAll('input[data-name], textarea[data-name]')) {
          if (!isVisible(inp)) continue;
          out.push({ ...base, required: false, name: inp.dataset.name, label: norm(inp.placeholder) || inp.dataset.name, kind: inp.tagName === 'TEXTAREA' ? 'textarea' : 'text', value: inp.value, selector: tag(inp) });
        }
        continue;
      }
      const email = field.querySelector('input.email-address');
      if (email) {
        const values = [...field.querySelectorAll('input.email-address')].map((i) => i.value).filter(Boolean);
        out.push({ ...base, name, label, kind: 'email', value: values.join(', '), selector: tag(email) });
        continue;
      }
      const phone = field.querySelector('input.phone-number');
      if (phone) {
        const values = [...field.querySelectorAll('input.phone-number')].map((i) => i.value).filter(Boolean);
        out.push({ ...base, name, label, kind: 'phone', value: values.join(', '), selector: tag(phone) });
        continue;
      }
      const linkContainer = field.querySelector('.link-container');
      const mainInput = field.querySelector('input.main-element');
      if (linkContainer && mainInput) {
        const items = [...linkContainer.querySelectorAll('.list-group-item')].map((i) => norm((i.querySelector('.link-item-name') || i).textContent)).filter(Boolean);
        out.push({ ...base, name, label, kind: 'linkMultiple', value: items.join(', '), selector: tag(mainInput) });
        continue;
      }
      const linkName = field.querySelector(`input[data-name="${name}Name"]`);
      if (linkName) {
        out.push({ ...base, name, label, kind: 'link', value: linkName.value, selector: tag(linkName) });
        continue;
      }
      const select = field.querySelector(`select[data-name="${name}"]`) || field.querySelector('select');
      if (select) {
        const e = enumInfo(select);
        const ui = select.parentElement.querySelector('.selectize-input') || select;
        out.push({ ...base, name, label, kind: 'enum', value: e.value, options: e.options, selector: tag(ui), inputSelector: tag(select) });
        continue;
      }
      const checkbox = field.querySelector('input[type="checkbox"]');
      if (checkbox) {
        out.push({ ...base, name, label, kind: 'bool', value: checkbox.checked ? 'yes' : 'no', selector: tag(checkbox) });
        continue;
      }
      const textarea = field.querySelector('textarea');
      if (textarea) {
        out.push({ ...base, name, label, kind: 'textarea', value: textarea.value, selector: tag(textarea) });
        continue;
      }
      const input = field.querySelector(`input[data-name="${name}"]`) || field.querySelector('input:not([type="hidden"])');
      if (input && isVisible(input)) {
        const kind = input.closest('.input-group.date, .date-container') || /date/i.test(input.className) ? 'date' : 'text';
        out.push({ ...base, name, label, kind, value: input.value, selector: tag(input) });
        continue;
      }
      out.push({ ...base, name, label, kind: 'other', value: norm(field.innerText), selector: tag(field), readOnly: true });
    }
    return out;
  }

  function scanDetailFields(scope) {
    const out = [];
    for (const cell of scope.querySelectorAll('.cell[data-name]')) {
      if (!isVisible(cell)) continue;
      const field = cell.querySelector('.field');
      if (!field) continue;
      let value = norm(field.innerText);
      if (EMPTY_DISPLAY.has(value)) value = '';
      out.push({ cell: cell.dataset.name, name: cell.dataset.name, label: labelOf(cell), kind: 'display', value, selector: tag(cell) });
    }
    return out;
  }

  function isEditing(scope) {
    return !!(scope && [...scope.querySelectorAll('.cell[data-name] .field input, .cell[data-name] .field textarea, .cell[data-name] .field select')].some(isVisible));
  }

  function buttonLabel(el) {
    return norm(el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || '');
  }

  /** Visible clickable things worth telling the model about. */
  function scanButtons() {
    const out = [];
    const seen = new Set();
    const push = (el, area) => {
      if (!isVisible(el)) return;
      const label = buttonLabel(el);
      if (!label || label.length > 40) return;
      const key = area + '|' + label;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ label, area, action: el.dataset.action || el.dataset.name || '', selector: tag(el) });
    };
    const m = openModal();
    if (m) {
      m.querySelectorAll('.modal-footer button, .modal-header a[data-action], .modal-body .record .detail-button-container button').forEach((b) => push(b, 'dialog'));
      return out; // A modal blocks everything else.
    }
    document.querySelectorAll('#main .page-header a.btn, #main .page-header button').forEach((b) => push(b, 'header'));
    document.querySelectorAll('#main .detail-button-container button, #main .detail-button-container a.btn').forEach((b) => push(b, 'record'));
    document.querySelectorAll('#main .list-buttons-container button, #main .search-container button').forEach((b) => push(b, 'list'));
    return out;
  }

  function scanNav() {
    return [...document.querySelectorAll('#navbar a.nav-link[href^="#"]')]
      .filter(isVisible)
      .map((a) => ({ label: norm(a.textContent), href: a.getAttribute('href'), selector: tag(a) }))
      .filter((x) => x.label && x.href && x.href !== '#');
  }

  function scanErrors(scope) {
    const errs = [];
    document.querySelectorAll('.popover').forEach((p) => isVisible(p) && errs.push(norm(p.textContent)));
    if (scope)
      scope.querySelectorAll('.cell.has-error, .has-error[data-name]').forEach((c) => {
        const cell = c.closest('.cell[data-name]');
        if (cell) errs.push(`Field "${labelOf(cell)}" has an error`);
      });
    document.querySelectorAll('.alert-danger, #nofitication .alert, #notification .alert').forEach((a) => isVisible(a) && errs.push(norm(a.textContent)));
    return [...new Set(errs)].slice(0, 6);
  }

  function scanDialog() {
    const m = openModal();
    if (!m) return null;
    const title = norm(m.querySelector('.modal-title, .modal-header h4')?.textContent);
    const body = m.querySelector('.modal-body');
    const heading = norm(body?.querySelector('h4, h3, p')?.textContent);
    const rows = [...(body?.querySelectorAll('.list-row') || [])].slice(0, 5).map((r) => norm(r.innerText).replace(/\t/g, ' | '));
    const hasForm = !!body?.querySelector('.record .cell[data-name]');
    return { title, heading, rows, hasForm, text: hasForm || rows.length ? '' : norm(body?.innerText).slice(0, 400) };
  }

  function scanList() {
    const rows = [...document.querySelectorAll('#main .list-row')].filter(isVisible);
    return rows.slice(0, 8).map((r) => {
      const a = r.querySelector('td[data-name="name"] a, a.link');
      return { name: norm(a?.textContent || r.innerText).slice(0, 80), id: r.dataset.id, selector: a ? tag(a) : tag(r) };
    });
  }

  function title() {
    const items = [...document.querySelectorAll('#main .header-title .breadcrumb-item')].map((e) => norm(e.textContent)).filter(Boolean);
    return items.length ? items.join(' › ') : norm(document.querySelector('#main .header-title')?.textContent);
  }

  function readScreen() {
    const r = route();
    const scope = recordScope();
    const editing = isEditing(scope);
    return {
      url: location.href,
      route: r,
      title: title(),
      editing,
      fields: scope ? (editing ? scanEditFields(scope) : scanDetailFields(scope)) : [],
      buttons: scanButtons(),
      nav: scanNav(),
      dialog: scanDialog(),
      errors: scanErrors(scope),
      list: r.mode === 'list' ? scanList() : [],
      loading: !!document.querySelector('#loading, .loading-spinner') && isVisible(document.querySelector('#loading, .loading-spinner')),
    };
  }

  /** Find a clickable element by its visible text (buttons first, then nav, then list rows, then fields). */
  function findTarget(text) {
    const q = norm(text).toLowerCase();
    if (!q) return null;
    const s = readScreen();
    const pools = [
      s.buttons.map((b) => ({ ...b, type: 'button' })),
      s.nav.map((n) => ({ ...n, type: 'nav' })),
      s.list.map((l) => ({ label: l.name, selector: l.selector, type: 'row' })),
      s.fields.map((f) => ({ label: f.label, selector: f.selector, type: 'field', name: f.name })),
    ];
    for (const exact of [true, false])
      for (const pool of pools)
        for (const item of pool) {
          const l = (item.label || '').toLowerCase();
          const n = (item.name || '').toLowerCase();
          if (exact ? l === q || n === q : l.includes(q) || (q.length > 3 && q.includes(l) && l.length > 2)) return item;
        }
    return null;
  }

  function rectOf(selector) {
    const el = document.querySelector(selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  function autocompleteSuggestions() {
    return [...document.querySelectorAll('.autocomplete-suggestions')]
      .filter(isVisible)
      .flatMap((c) => [...c.querySelectorAll('.autocomplete-suggestion')])
      .map((s) => ({ text: norm(s.textContent), selector: tag(s) }));
  }

  function selectizeOptions(selectSelector) {
    const sel = document.querySelector(selectSelector);
    if (!sel || !sel.selectize) return [];
    const dd = sel.selectize.$dropdown && sel.selectize.$dropdown[0];
    return [...(dd ? dd.querySelectorAll('.option') : [])].map((o) => ({ text: norm(o.textContent), value: o.dataset.value, selector: tag(o) }));
  }

  function setSelectizeValue(selectSelector, value) {
    const sel = document.querySelector(selectSelector);
    if (!sel) return false;
    if (sel.selectize) {
      sel.selectize.setValue(value);
      sel.selectize.close && sel.selectize.close();
    } else {
      sel.value = value;
    }
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  window.__espoAgent = { route, readScreen, findTarget, rectOf, autocompleteSuggestions, selectizeOptions, setSelectizeValue, isVisible };
})();
