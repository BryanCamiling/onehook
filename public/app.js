// OneHook dashboard. No framework, no build step.

const REPO_URL = 'https://github.com/BryanCamiling/onehook';
const CI_URL = 'https://creativeisaac.co';
const root = document.getElementById('app');
const toastEl = document.getElementById('toast');

const state = {
  hubs: [],
  hubId: null,
  hub: null,
  rows: [],
  stats: null,
  events: [],
  filter: 'all', // or 'problems'
  open: new Set(), // expanded calls
  details: new Map(), // event id -> headers/body
  timer: null,
};
let ui = {}; // parts of the page that are refreshed in place

// --- helpers ---------------------------------------------------------------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === 'spellcheck') { el.setAttribute('spellcheck', String(value)); continue; }
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== 'list') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
}

// The Creative ISAAC mark: two strands crossing into a node.
function ciMark() {
  const box = document.createElement('span');
  box.innerHTML = '<svg viewBox="0 0 340 200" aria-hidden="true"><path d="M32 23 C112 23 150 167 230 167" fill="none" stroke="currentColor" stroke-width="36" stroke-linecap="round"/><path d="M32 167 C112 167 150 23 230 23" fill="none" stroke="#C8A96A" stroke-width="36" stroke-linecap="round"/><circle cx="286" cy="96" r="43" fill="#DCC28A"/></svg>';
  return box.firstChild;
}

class SignedOut extends Error {}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && path !== '/api/login') {
    stopPolling();
    renderSignIn();
    throw new SignedOut('Signed out');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(message, bad = false) {
  toastEl.textContent = message;
  toastEl.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = ''; }, bad ? 5000 : 2400);
}
const fail = (err) => { if (!(err instanceof SignedOut)) toast(err.message, true); };

function remember(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* storage unavailable */ }
  return null;
}

function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const cap = (text) => text.charAt(0).toUpperCase() + text.slice(1);

function size(bytes) {
  if (!bytes) return 'no body';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
}

function statusKind(status) {
  if (status === 'delivered') return 'ok';
  if (status === 'failed') return 'bad';
  if (status === 'pending' || status === 'sending') return 'wait';
  return 'none';
}

function statusText(d) {
  if (d.status === 'delivered') return 'Delivered';
  if (d.status === 'failed') return 'Failed';
  if (d.status === 'cancelled') return 'Skipped';
  if (d.status === 'sending') return 'Sending';
  if (d.attempts === 0) return 'Queued';
  const wait = Math.max(0, Math.round(((d.next_attempt_at || Date.now()) - Date.now()) / 1000));
  if (wait < 60) return `Retrying in ${wait}s`;
  if (wait < 3600) return `Retrying in ${Math.ceil(wait / 60)} min`;
  return `Retrying in ${Math.ceil(wait / 3600)} hr`;
}

async function copy(text, done = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = h('textarea', { value: text });
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast(done);
}

// A button that asks once more before doing something that cannot be undone.
function confirmButton(label, confirmLabel, action, cls = 'btn quiet') {
  let armed = false;
  let timer;
  const button = h('button', { type: 'button', class: cls }, label);
  button.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      button.textContent = confirmLabel;
      button.className = `${cls.includes('small') ? 'btn small' : 'btn'} danger`;
      timer = setTimeout(() => { armed = false; button.textContent = label; button.className = cls; }, 4000);
      return;
    }
    clearTimeout(timer);
    button.disabled = true;
    action();
  });
  return button;
}

const brand = () => h('a', { class: 'brand', href: '/' },
  h('img', { src: '/favicon.svg', alt: '' }),
  h('span', {}, h('b', {}, 'OneHook'), h('small', {}, 'by Creative ISAAC')));

const footer = () => h('footer', { class: 'foot' },
  ciMark(),
  h('span', {}, 'OneHook is open source, built by ', h('a', { href: CI_URL, target: '_blank', rel: 'noopener' }, 'Creative ISAAC'), '.'),
  h('a', { class: 'sp', href: REPO_URL, target: '_blank', rel: 'noopener' }, 'View the code'));

// --- sign in and first run ---------------------------------------------------

function gate(form) {
  root.replaceChildren(h('div', { class: 'gate' },
    h('div', { class: 'left' },
      h('div', {}, brand()),
      h('div', {},
        h('h1', {}, 'One link in. Every company gets the call.'),
        h('p', {}, 'Put each company’s webhook in a row. OneHook gives you one link, and passes every call on to all of them, unchanged.')),
      h('div', { class: 'by' }, ciMark(), h('span', {}, 'Built by Creative ISAAC'))),
    h('main', { class: 'right', id: 'main' }, form)));
}

function renderSignIn() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const password = h('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true });
  const reveal = h('button', {
    type: 'button', class: 'btn quiet small', 'aria-pressed': 'false',
    onclick: () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      reveal.textContent = show ? 'Hide' : 'Show';
      reveal.setAttribute('aria-pressed', String(show));
    },
  }, 'Show');
  const submit = h('button', { class: 'btn navy', type: 'submit' }, 'Sign in');
  gate(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = '';
      submit.disabled = true;
      try {
        await api('POST', '/api/login', { password: password.value });
        await loadHubs();
      } catch (err) {
        error.textContent = err.message;
        password.select();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', {}, 'Sign in to your dashboard'),
    h('label', { class: 'field', for: 'pw' }, h('span', {}, 'Dashboard password'), h('div', { class: 'pw' }, password, reveal)),
    error,
    submit));
  password.focus();
}

function renderFirstRun() {
  const name = h('input', { type: 'text', id: 'first-name', placeholder: 'e.g. New lead notifications', maxLength: 80 });
  gate(h('form', { onsubmit: (e) => { e.preventDefault(); createHub(name.value).catch(fail); } },
    h('h2', {}, 'Create your first shared link'),
    h('p', { class: 'muted' }, 'Name it after the call it carries. You can rename it later.'),
    h('label', { class: 'field', for: 'first-name' }, h('span', {}, 'Link name'), name),
    h('button', { class: 'btn navy', type: 'submit' }, 'Create link')));
  name.focus();
}

// --- loading -------------------------------------------------------------------

async function loadHubs(selectId) {
  const { hubs } = await api('GET', '/api/hubs');
  state.hubs = hubs;
  if (hubs.length === 0) {
    stopPolling();
    return renderFirstRun();
  }
  const wanted = selectId || state.hubId || remember('onehook.hub');
  state.hubId = hubs.some((x) => x.id === wanted) ? wanted : hubs[0].id;
  remember('onehook.hub', state.hubId);
  await loadHub();
}

const eventsPath = () => `/api/hubs/${state.hubId}/events${state.filter === 'problems' ? '?filter=problems' : ''}`;

async function loadHub() {
  const [detail, log] = await Promise.all([api('GET', `/api/hubs/${state.hubId}`), api('GET', eventsPath())]);
  state.hub = detail.hub;
  state.rows = detail.destinations;
  state.stats = detail.stats;
  state.events = log.events;
  renderHub();
  startPolling();
}

async function createHub(name) {
  const { hub } = await api('POST', '/api/hubs', { name });
  state.open.clear();
  state.filter = 'all';
  await loadHubs(hub.id);
}

function selectHub(id) {
  if (id === state.hubId) return;
  state.hubId = id;
  state.open.clear();
  state.filter = 'all';
  remember('onehook.hub', id);
  loadHub().catch(fail);
}

// --- page ------------------------------------------------------------------------

function topBar() {
  return h('header', { class: 'bar on-dark' }, h('div', { class: 'in' },
    brand(),
    h('button', {
      class: 'btn small', type: 'button',
      onclick: () => createHub('Untitled link').then(() => { toast('New link created. Give it a name.'); document.querySelector('.title-input')?.select(); }).catch(fail),
    }, 'New link'),
    h('button', { class: 'btn quiet small', type: 'button', onclick: async () => { await api('POST', '/api/logout'); stopPolling(); renderSignIn(); } }, 'Sign out')));
}

function linkTabs() {
  if (state.hubs.length < 2) return null;
  return h('nav', { class: 'tabs', 'aria-label': 'Your links' }, h('div', { class: 'in', role: 'tablist' },
    state.hubs.map((x) => h('button', {
      class: 'tab', type: 'button', role: 'tab', 'aria-selected': String(x.id === state.hubId), onclick: () => selectHub(x.id),
    }, h('span', { class: `dot${x.enabled ? '' : ' off'}`, title: x.enabled ? 'Receiving calls' : 'Paused' }), x.name))));
}

function renderHub() {
  const hub = state.hub;
  ui = { health: new Map() };

  const title = h('input', {
    class: 'title-input', type: 'text', value: hub.name, maxLength: 80, 'aria-label': 'Link name',
    onchange: async (e) => {
      try {
        const { hub: updated } = await api('PATCH', `/api/hubs/${hub.id}`, { name: e.target.value });
        state.hub = updated;
        const listed = state.hubs.find((x) => x.id === hub.id);
        if (listed) listed.name = updated.name;
        renderHub();
        toast('Name saved');
      } catch (err) { fail(err); }
    },
  });

  const settings = h('details', { class: 'menu' },
    h('summary', { class: 'btn quiet' }, 'Link settings'),
    h('div', { class: 'pop' },
      h('button', {
        class: 'btn quiet', type: 'button',
        onclick: async () => {
          try {
            const { hub: updated } = await api('PATCH', `/api/hubs/${hub.id}`, { enabled: !hub.enabled });
            state.hub = updated;
            const listed = state.hubs.find((x) => x.id === hub.id);
            if (listed) listed.enabled = updated.enabled;
            renderHub();
            toast(updated.enabled ? 'Link resumed' : 'Link paused. Calls are refused until you resume it.');
          } catch (err) { fail(err); }
        },
      }, hub.enabled ? 'Pause this link' : 'Resume this link'),
      confirmButton('Regenerate the link', 'The current link stops working. Regenerate?', async () => {
        try {
          const { hub: updated } = await api('POST', `/api/hubs/${hub.id}/rotate`);
          state.hub = updated;
          toast('New link generated. Update the sender.');
        } catch (err) { fail(err); }
        renderHub();
      }),
      confirmButton('Delete this link', 'Rows and call history go too. Delete?', async () => {
        try {
          await api('DELETE', `/api/hubs/${hub.id}`);
          state.hubId = null;
          state.open.clear();
          toast('Link deleted');
          await loadHubs();
        } catch (err) { fail(err); renderHub(); }
      })));

  const onRows = state.rows.filter((r) => r.enabled).length;
  const curl = `curl -X POST "${hub.url}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"hello": "world"}'`;
  const card = h('section', { class: `linkcard on-dark${hub.enabled ? '' : ' paused'}`, 'aria-label': 'Shared webhook link' },
    h('div', { class: 'lab' }, h('span', {}, 'Your shared webhook link'), h('span', {}, hub.enabled ? 'Paste this into the system that sends the webhook' : 'Paused')),
    h('div', { class: 'url', id: 'universal-url' }, hub.url),
    h('div', { class: 'acts' },
      h('button', { class: 'btn gold', type: 'button', onclick: () => copy(hub.url, 'Link copied') }, 'Copy link'),
      h('button', { class: 'btn', type: 'button', disabled: !hub.enabled || onRows === 0, onclick: sendTest }, 'Send test call'),
      h('span', { class: 'note' }, !hub.enabled ? 'Resume the link to send a test.' : onRows === 0 ? 'Add a row to send a test.' : `Goes to ${onRows === 1 ? 'the 1 row' : `all ${onRows} rows`} that ${onRows === 1 ? 'is' : 'are'} on.`)),
    h('details', { class: 'howto' },
      h('summary', {}, 'How to send to this link'),
      h('p', {}, 'Send to it exactly as you would send to any one of the companies. POST, PUT, PATCH, DELETE and GET are passed on with the same body, headers and query string.'),
      h('div', { class: 'code' }, curl),
      h('button', { class: 'btn small', type: 'button', onclick: () => copy(curl, 'Example copied') }, 'Copy example')));

  ui.start = h('div');
  ui.stats = h('div');
  ui.rowsMeta = h('b');
  ui.calls = h('div', { id: 'calls' });

  const fan = h('ol', { class: 'fan', 'aria-label': 'Where each call goes' },
    state.rows.map((r, i) => h('li', {}, rowCard(r, i + 1))),
    h('li', { class: 'add' }, addRow(state.rows.length + 1)));

  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Filter calls' },
    [['all', 'All'], ['problems', 'Problems']].map(([key, label]) => h('button', {
      type: 'button', 'aria-pressed': String(state.filter === key),
      onclick: async () => { if (state.filter === key) return; state.filter = key; state.open.clear(); await refresh(true); renderHub(); },
    }, label)));

  root.replaceChildren(...[
    topBar(),
    linkTabs(),
    h('main', { class: 'shell', id: 'main' },
      h('div', { class: 'title-row' }, title, h('span', { class: `pill ${hub.enabled ? 'ok' : 'none'}` }, h('i'), hub.enabled ? 'Receiving calls' : 'Paused'), settings),
      ui.start,
      card,
      h('h2', { class: 'sr' }, 'Where each call goes'),
      fan,
      h('p', { class: 'hint' }, ui.rowsMeta, ' A new row starts receiving calls as soon as it is added. Use Test on a row to check it by itself, without calling the others.'),
      h('div', { class: 'sec-head' }, h('h2', {}, 'Activity')),
      ui.stats,
      h('div', { class: 'sec-head' }, h('h2', {}, 'Recent calls'), seg),
      ui.calls),
    footer(),
  ].filter(Boolean));
  renderLive();
}

// The parts that change while you watch: checklist, numbers, row health and the call log.
function renderLive() {
  const s = state.stats || { calls: 0, delivered: 0, failed: 0, retrying: 0 };
  const on = state.rows.filter((r) => r.enabled).length;
  ui.rowsMeta.textContent = state.rows.length ? `${state.rows.length} ${state.rows.length === 1 ? 'row' : 'rows'}, ${on} on.` : 'No rows yet.';

  ui.stats.replaceChildren(
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', {}, s.calls), h('span', {}, 'Calls received')),
      h('div', { class: 'stat' }, h('b', {}, s.delivered), h('span', {}, 'Deliveries made')),
      h('div', { class: `stat${s.retrying ? ' wait' : ''}` }, h('b', {}, s.retrying), h('span', {}, 'Waiting to retry')),
      h('div', { class: `stat${s.failed ? ' bad' : ''}` }, h('b', {}, s.failed), h('span', {}, 'Deliveries failed'))),
    h('p', { class: 'caption' }, 'Last 24 hours, test calls included.'));

  for (const r of state.rows) ui.health.get(r.id)?.replaceChildren(healthPill(r));
  renderStart();
  renderCalls();
}

function renderStart() {
  const s = state.stats || {};
  const steps = [
    [state.rows.length > 0, 'Add each company’s webhook as a row', 'One row per company. Paste the webhook URL they gave you.'],
    [!!s.has_test, 'Test each row', 'Press Test on a row. The company should see the test call arrive.'],
    [!!s.has_real_call, 'Paste the shared link into the sender', 'This ticks itself when the first real call comes through.'],
  ];
  const hiddenKey = `onehook.start.${state.hubId}`;
  if (steps.every((x) => x[0]) || remember(hiddenKey) === 'hidden') return ui.start.replaceChildren();
  ui.start.replaceChildren(h('section', { class: 'start', 'aria-label': 'Getting started' },
    h('div', { class: 'start-head' }, h('h2', {}, 'Getting started'),
      h('button', { class: 'btn quiet small', type: 'button', onclick: () => { remember(hiddenKey, 'hidden'); renderStart(); } }, 'Hide')),
    h('ol', {}, steps.map(([done, title, text], i) => h('li', { class: done ? 'done' : '' },
      h('span', { class: 'tick', 'aria-hidden': 'true' }, done ? '✓' : i + 1),
      h('div', {}, h('b', {}, title, done ? h('span', { class: 'sr' }, ' (done)') : null), h('span', {}, text)))))));
}

async function sendTest() {
  try {
    const { destinations } = await api('POST', `/api/hubs/${state.hubId}/test`);
    toast(`Test call sent to ${destinations} ${destinations === 1 ? 'row' : 'rows'}`);
    soon();
  } catch (err) { fail(err); }
}

// --- rows --------------------------------------------------------------------------

function healthPill(r) {
  if (!r.enabled) return h('span', { class: 'pill none' }, 'Off');
  const last = r.last;
  if (!last) return h('span', { class: 'pill none' }, 'No calls yet');
  const kind = statusKind(last.status);
  let text = 'Skipped';
  if (last.status === 'delivered') text = `Delivered ${ago(last.at)}`;
  else if (last.status === 'failed') text = `Failed${last.status_code ? ` (${last.status_code})` : ''} ${ago(last.at)}`;
  else if (last.status === 'pending' || last.status === 'sending') text = last.attempts ? 'Retrying' : 'Sending';
  return h('span', { class: `pill ${kind}`, title: last.error || '' }, kind === 'none' ? null : h('i'), text);
}

function rowCard(r, number) {
  const note = h('div', { class: 'row-note', hidden: true, role: 'status' });
  const say = (text, kind) => {
    note.textContent = text;
    note.className = `row-note ${kind}`;
    note.hidden = !text;
    if (kind === 'saved') setTimeout(() => { if (note.textContent === text) note.hidden = true; }, 1800);
  };
  const save = async (patch, input) => {
    try {
      const { destination } = await api('PATCH', `/api/destinations/${r.id}`, patch);
      Object.assign(r, destination);
      if (input && patch.url !== undefined) input.value = destination.url;
      say('Saved', 'saved');
      return true;
    } catch (err) {
      if (!(err instanceof SignedOut)) say(err.message, 'error');
      return false;
    }
  };

  const card = h('div', { class: `row${r.enabled ? '' : ' off'}` });
  const health = h('div', { class: 'health' }, healthPill(r));
  ui.health.set(r.id, health);
  const name = r.label || `row ${number}`;
  const toggleText = h('span', {}, r.enabled ? 'On' : 'Off');
  const toggle = h('input', {
    type: 'checkbox', checked: r.enabled, 'aria-label': `${name}: receive calls`,
    onchange: async (e) => {
      const ok = await save({ enabled: e.target.checked });
      if (!ok) e.target.checked = r.enabled;
      card.classList.toggle('off', !r.enabled);
      toggleText.textContent = r.enabled ? 'On' : 'Off';
      renderHub();
    },
  });

  card.append(
    h('div', { class: 'num', title: `Row ${number}` }, number),
    h('div', { class: 'c-label' }, h('input', { type: 'text', value: r.label, placeholder: 'Company name', maxLength: 80, 'aria-label': `Row ${number} company name`, onchange: (e) => save({ label: e.target.value }) })),
    h('div', { class: 'c-url' }, h('input', { type: 'url', class: 'url', value: r.url, placeholder: 'https://…', spellcheck: false, autocapitalize: 'off', 'aria-label': `Row ${number} webhook URL`, onchange: (e) => save({ url: e.target.value }, e.target) })),
    health,
    h('label', { class: 'switch' }, toggle, h('i'), toggleText),
    h('div', { class: 'acts' },
      h('button', {
        class: 'btn quiet small', type: 'button', title: 'Send a test call to this row only',
        onclick: async () => {
          try {
            await api('POST', `/api/destinations/${r.id}/test`);
            toast(`Test call sent to ${name} only`);
            soon();
          } catch (err) { fail(err); }
        },
      }, 'Test'),
      confirmButton('Remove', 'Remove row?', async () => {
        try {
          await api('DELETE', `/api/destinations/${r.id}`);
          state.rows = state.rows.filter((x) => x.id !== r.id);
          toast('Row removed');
        } catch (err) { fail(err); }
        renderHub();
      }, 'btn quiet small')),
    note);
  return card;
}

function addRow(number) {
  const label = h('input', { type: 'text', placeholder: 'Company name', maxLength: 80, 'aria-label': 'New row company name' });
  const url = h('input', { type: 'url', class: 'url', placeholder: 'Paste the company’s webhook URL', spellcheck: false, autocapitalize: 'off', 'aria-label': 'New row webhook URL' });
  const note = h('div', { class: 'row-note error', hidden: true, role: 'alert' });
  const submit = async () => {
    note.hidden = true;
    try {
      const { destination } = await api('POST', `/api/hubs/${state.hubId}/destinations`, { label: label.value, url: url.value });
      state.rows.push({ ...destination, last: null });
      renderHub();
      toast(`Row ${number} added`);
      document.querySelector('.add input[type="text"]')?.focus();
    } catch (err) {
      if (err instanceof SignedOut) return;
      note.textContent = err.message;
      note.hidden = false;
      url.focus();
    }
  };
  const onEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } };
  label.addEventListener('keydown', onEnter);
  url.addEventListener('keydown', onEnter);
  return h('div', { class: 'row' },
    h('div', { class: 'num', 'aria-hidden': 'true' }, number),
    h('div', { class: 'c-label' }, label),
    h('div', { class: 'c-url' }, url),
    h('div', { class: 'acts' }, h('button', { class: 'btn navy', type: 'button', onclick: submit }, 'Add row')),
    note);
}

// --- recent calls ----------------------------------------------------------------------

function renderCalls() {
  if (!ui.calls) return;
  if (state.events.length === 0) {
    ui.calls.replaceChildren(h('p', { class: 'empty' }, state.filter === 'problems'
      ? [h('b', {}, 'No problems. '), 'Every recent delivery went through, or nothing has been sent yet.']
      : [h('b', {}, 'No calls yet. '), 'Send a POST to your link, or press “Send test call” above to watch one arrive.']));
    return;
  }
  ui.calls.replaceChildren(h('ul', { class: 'calls' }, state.events.map(callItem)));
}

function callItem(event) {
  const isOpen = state.open.has(event.id);
  const chips = event.deliveries.length
    ? event.deliveries.map((d) => h('span', { class: `pill ${statusKind(d.status)}`, title: d.error || '' }, `${d.label || 'Unnamed row'}: ${statusText(d)}`))
    : [h('span', { class: 'pill none' }, 'No rows were on')];
  const summary = h('button', {
    class: 'call-summary', type: 'button', 'aria-expanded': String(isOpen),
    onclick: () => {
      if (isOpen) state.open.delete(event.id); else { state.open.add(event.id); loadDetail(event.id); }
      renderCalls();
    },
  },
    h('span', { class: 'call-when', title: new Date(event.received_at).toLocaleString() },
      cap(ago(event.received_at)),
      h('span', { class: 'call-meta' }, `${event.is_test ? 'Test call, ' : ''}${event.method}, ${size(event.body_size)}`)),
    h('span', { class: 'chips' }, chips),
    h('span', { class: 'chev' }, isOpen ? 'Hide' : 'Details'));
  return h('li', { class: 'call' }, summary, isOpen ? callDetail(event) : null);
}

function callDetail(event) {
  const detail = state.details.get(event.id);
  const deliveries = event.deliveries.map((d) => h('div', { class: 'delivery' },
    h('div', { class: 'delivery-head' },
      h('strong', {}, d.label || 'Unnamed row'),
      h('span', { class: `pill ${statusKind(d.status)}` }, statusText(d)),
      d.status === 'failed' || d.status === 'cancelled' || d.status === 'delivered'
        ? h('button', {
            class: 'btn small', type: 'button',
            onclick: async () => {
              try { await api('POST', `/api/deliveries/${d.id}/retry`); toast(`Sending again to ${d.label || 'this row'}`); soon(); } catch (err) { fail(err); }
            },
          }, 'Send again')
        : null),
    h('div', { class: 'delivery-url' }, d.url),
    d.error ? h('div', { class: 'delivery-error' }, d.error) : null,
    h('div', { class: 'muted' },
      [
        d.attempts ? `${d.attempts} ${d.attempts === 1 ? 'attempt' : 'attempts'}` : 'Not sent yet',
        d.status_code ? `answered ${d.status_code}` : null,
        d.duration_ms != null ? `${d.duration_ms} ms` : null,
      ].filter(Boolean).join(', ')),
    d.response_snippet && d.status !== 'delivered' ? h('div', { class: 'delivery-url' }, `Reply: ${d.response_snippet.slice(0, 300)}`) : null));

  let payload = h('p', { class: 'muted' }, 'Loading what was sent…');
  if (detail) {
    const body = detail.body.binary
      ? 'Binary body (not shown)'
      : detail.body.text
        ? prettify(detail.body.text, event.content_type) + (detail.body.truncated ? '\n… (cut off here)' : '')
        : '(empty body)';
    payload = h('div', {},
      h('div', { class: 'detail-label' }, 'What was sent'),
      h('pre', { class: 'payload' }, body),
      h('details', {},
        h('summary', { class: 'muted' }, `Headers and source (${event.source_ip || 'unknown address'})`),
        h('pre', { class: 'payload' }, Object.entries(detail.headers).map(([k, v]) => `${k}: ${v}`).join('\n') || '(none)')));
  }
  return h('div', { class: 'call-detail' }, deliveries, payload);
}

function prettify(text, contentType) {
  if (/json/i.test(contentType || '') || /^\s*[\[{]/.test(text)) {
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as-is */ }
  }
  return text;
}

async function loadDetail(id) {
  if (state.details.has(id)) return;
  try {
    const { event } = await api('GET', `/api/events/${id}`);
    state.details.set(id, { headers: event.headers, body: event.body });
    renderCalls();
  } catch (err) { fail(err); }
}

// --- staying current -------------------------------------------------------------------

let lastSignature = '';
async function refresh(force = false) {
  if (!state.hubId) return;
  try {
    const [detail, log] = await Promise.all([api('GET', `/api/hubs/${state.hubId}`), api('GET', eventsPath())]);
    const sameRows = detail.destinations.length === state.rows.length && detail.destinations.every((d, i) => d.id === state.rows[i].id);
    state.stats = detail.stats;
    state.events = log.events;
    if (!sameRows) {
      // Rows changed somewhere else. Redraw, unless someone is typing in a row right now.
      state.rows = detail.destinations;
      state.hub = detail.hub;
      if (!document.activeElement || !document.activeElement.closest('.fan')) return renderHub();
    } else {
      detail.destinations.forEach((d, i) => { state.rows[i].last = d.last; });
    }
    // Skip the redraw when nothing changed, so open details and scroll positions stay put.
    const moving = log.events.some((e) => e.deliveries.some((d) => d.status === 'pending' || d.status === 'sending'));
    const signature = JSON.stringify([detail.stats, detail.destinations.map((d) => d.last), log.events]);
    if (force || moving || signature !== lastSignature || Date.now() % 30000 < 5000) {
      lastSignature = signature;
      renderLive();
    }
  } catch { /* shown on the next action */ }
}
const soon = () => { refresh(true); setTimeout(() => refresh(true), 1500); setTimeout(() => refresh(true), 4000); };

function startPolling() {
  stopPolling();
  state.timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
}
function stopPolling() {
  clearInterval(state.timer);
  state.timer = null;
}

// Close the settings menu when clicking elsewhere or pressing Escape.
document.addEventListener('click', (e) => {
  for (const menu of document.querySelectorAll('details.menu[open]')) if (!menu.contains(e.target)) menu.open = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') for (const menu of document.querySelectorAll('details.menu[open]')) { menu.open = false; menu.querySelector('summary').focus(); }
});

// --- boot ----------------------------------------------------------------------------------

(async () => {
  try {
    const { signed_in } = await api('GET', '/api/me');
    if (signed_in) await loadHubs(); else renderSignIn();
  } catch (err) {
    if (!(err instanceof SignedOut)) root.replaceChildren(h('main', { class: 'shell', id: 'main' }, h('p', { class: 'empty' }, `Could not reach the server: ${err.message}`)));
  }
})();
