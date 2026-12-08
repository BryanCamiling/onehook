// OneHook dashboard. No framework, no build step.

// Whose dashboard this is, and who built it. Change these, the files in /brand and the
// colours at the top of styles.css to dress OneHook for someone else.
const BRAND = {
  product: 'OneHook',
  client: 'NextGen Partners',
  wordmark: '/brand/nextgen-wordmark.svg',
  monogram: '/brand/nextgen-monogram.svg',
};
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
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
  settings: null, // alert address and the two limits
  timer: null,
};
let ui = {}; // parts of the page that are refreshed in place
let opened = false; // the title sequence has played
let cutNext = false; // dissolve into the next draw (changing links)
let seen = null; // calls already on screen for this link and filter
let opening = null; // the call whose details were just opened
const freshCalls = new Set(); // calls that arrived while watching, not drawn yet
const lastHealth = new Map(); // row id -> what its health pill last said
const shown = { calls: 0, delivered: 0, retrying: 0, failed: 0 }; // numbers currently on screen
let lastCall = null; // the newest call on this link: what the progress bar shows
let sending = null; // a test call that was just pressed and has not been answered yet
let following = null; // id of the call being checked every moment until it lands
let staged = null; // a short hold on the "stored" step, so a fast call can still be seen going through
const liveCalls = new Set(); // calls that arrived while this page was open
const announced = new Set(); // calls whose result has already been announced
let alertDraft = null; // what is typed in the Alerts panel and not saved yet
let alertsOpen = false;
let guardDraft = null; // sender-check choices for this link that are not saved yet
let guardOpen = false;
const ruleOpen = new Set(); // rows whose "which calls" editor is open
const ruleDraft = new Map(); // row id -> the rule being typed and not saved yet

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
// kind: true or 'bad' for a problem, 'ok' for a success worth noticing, nothing for a plain note.
function toast(message, kind = '') {
  const tone = kind === true ? 'bad' : kind || '';
  toastEl.textContent = message;
  toastEl.className = `show${tone ? ` ${tone}` : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = ''; }, tone ? 5000 : 2400);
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
const calls = (n) => `${n} ${n === 1 ? 'call' : 'calls'}`;
// True while someone is typing in a row, the Alerts panel or the sender check. A redraw then would throw their typing away.
const typing = () => {
  const el = document.activeElement;
  return !!el && el.tagName === 'INPUT' && el.type !== 'checkbox' && !!el.closest('.fan, .menu, .guard');
};

function size(bytes) {
  if (!bytes) return 'no body';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
}

function statusKind(status) {
  if (status === 'delivered') return 'ok';
  if (status === 'failed') return 'bad';
  if (status === 'pending' || status === 'sending' || status === 'held') return 'wait';
  return 'none';
}

// A delivered call can carry the company's own word on whether it set anything off there.
const tripped = (d) => d.status === 'delivered' && d.acted === true;
const ignored = (d) => d.status === 'delivered' && d.acted === false;
const kindOf = (d) => (ignored(d) ? 'bad' : statusKind(d.status));

function statusText(d) {
  if (tripped(d)) return 'Triggered';
  if (ignored(d)) return 'Not triggered';
  if (d.status === 'delivered') return 'Delivered';
  if (d.status === 'failed') return 'Failed';
  if (d.status === 'cancelled') return 'Skipped';
  if (d.status === 'held') return 'Held';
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
  h('img', { class: 'wordmark', src: BRAND.wordmark, alt: BRAND.client, width: 190, height: 38 }),
  // The short mark stands in for the wordmark where the top bar is too narrow for it.
  h('img', { class: 'monogram', src: BRAND.monogram, alt: '', width: 44, height: 22 }),
  h('span', {}, BRAND.product));

const footer = () => h('footer', { class: 'foot' },
  h('img', { src: BRAND.monogram, alt: '', width: 46, height: 20 }),
  h('span', {}, `${BRAND.product} for ${BRAND.client}`));

// The picture on the sign-in page: one line in, a row for each company, and the call going out to all of them.
function signalMap() {
  const ys = [20, 60, 100, 140, 180];
  const branch = (y) => (y === 100 ? 'M232 100H604' : `M232 100C330 100 330 ${y} 428 ${y}H604`);
  const box = document.createElement('div');
  box.innerHTML = `<svg class="signal" viewBox="0 0 660 200" aria-hidden="true">
    <path class="wire" pathLength="100" d="M0 100H232"/>
    ${ys.map((y) => `<path class="wire out" pathLength="100" d="${branch(y)}"/>`).join('')}
    <path class="run in" pathLength="100" d="M0 100H232"/>
    ${ys.map((y, i) => `<path class="run out o${i + 1}" pathLength="100" d="${branch(y)}"/>`).join('')}
    ${ys.map((y, i) => `<circle class="end o${i + 1}" cx="610" cy="${y}" r="2.6"/><text x="624" y="${y + 3}">0${i + 1}</text>`).join('')}
    <circle class="hub" cx="232" cy="100" r="5"/>
    <text x="0" y="88">your link</text>
  </svg>`;
  return box.firstChild;
}

// --- sign in and first run ---------------------------------------------------

function gate(form) {
  root.replaceChildren(h('div', { class: 'gate' },
    h('div', { class: 'left' },
      h('i', { class: 'mat t' }), h('i', { class: 'mat b' }),
      h('div', {}, brand()),
      h('div', {},
        h('h1', {}, ['One link in.', 'Every company', 'gets the call.'].map((line) => h('span', { class: 'ln' }, h('span', {}, `${line} `)))),
        h('p', { class: 'lede' }, `Put each company’s webhook in a row. ${BRAND.product} gives you one link, and passes every call on to all of them, unchanged.`),
        signalMap()),
      h('div')), // keeps the headline in the middle of the panel
    h('main', { class: 'right', id: 'main' }, h('div', { class: 'panel' }, form))));
}

function renderSignIn() {
  opened = false;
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
  const submit = h('button', { class: 'btn solid', type: 'submit' }, 'Sign in');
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
    h('button', { class: 'btn solid', type: 'submit' }, 'Create link')));
  name.focus();
}

// --- loading -------------------------------------------------------------------

async function loadHubs(selectId) {
  const [{ hubs }, settings] = await Promise.all([api('GET', '/api/hubs'), state.settings ? null : api('GET', '/api/settings').catch(() => null)]);
  if (settings) state.settings = settings.alerts;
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
  guardDraft = null;
  noteLastCall(log.events);
  seen = new Set(log.events.map((e) => e.id));
  freshCalls.clear();
  for (const key of Object.keys(shown)) shown[key] = 0;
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
  guardOpen = false;
  lastCall = null;
  sending = null;
  following = null;
  staged = null;
  cutNext = true;
  remember('onehook.hub', id);
  loadHub().catch(fail);
}

// --- page ------------------------------------------------------------------------

function topBar() {
  return h('header', { class: 'bar' }, h('div', { class: 'in' },
    brand(),
    h('button', {
      class: 'btn small', type: 'button',
      onclick: () => createHub('Untitled link').then(() => { toast('New link created. Give it a name.'); document.querySelector('.title-input')?.select(); }).catch(fail),
    }, 'New link'),
    alertsMenu(),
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
  ui = { health: new Map(), cards: new Map() };
  // The title sequence plays on the first draw only; every later draw is instant.
  root.classList.toggle('intro', !opened);
  root.classList.toggle('cut', opened && cutNext);
  if (!opened) setTimeout(() => root.classList.remove('intro'), 2800);
  opened = true;
  cutNext = false;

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
  const guard = hub.guard || { mode: 'none' };
  const secretLine = guard.mode === 'header' ? `  -H "${guard.header}: ${/^authorization$/i.test(guard.header) ? 'Bearer ' : ''}${guard.secret}" \\\n` : '';
  const curl = `curl -X POST "${hub.url}" \\\n  -H "Content-Type: application/json" \\\n${secretLine}  -d '{"hello": "world"}'`;
  const card = h('section', { class: `linkcard${hub.enabled ? '' : ' paused'}`, 'aria-label': 'Shared webhook link' },
    h('div', { class: 'lab' }, h('span', {}, 'Your shared webhook link'), h('span', {}, hub.enabled ? 'Paste this into the system that sends the webhook' : 'Paused')),
    h('div', { class: 'url', id: 'universal-url' }, hub.url),
    h('div', { class: 'acts' },
      h('button', { class: 'btn solid', type: 'button', onclick: () => copy(hub.url, 'Link copied') }, 'Copy link'),
      h('button', { class: 'btn', type: 'button', disabled: !hub.enabled || onRows === 0, onclick: () => sendTest() }, 'Send test call'),
      h('span', { class: 'note' }, !hub.enabled ? 'Resume the link to send a test.' : onRows === 0 ? 'Add a row to send a test.' : `Goes to ${onRows === 1 ? 'the 1 row' : `all ${onRows} rows`} that ${onRows === 1 ? 'is' : 'are'} on.`)),
    callbar(),
    h('details', { class: 'howto' },
      h('summary', {}, 'How to send to this link'),
      h('p', {}, 'Send to it exactly as you would send to any one of the companies. POST, PUT, PATCH, DELETE and GET are passed on with the same body, headers and query string.'),
      guard.mode === 'header' ? h('p', {}, `This link only accepts calls that carry the ${guard.header} header below. Calls without it are refused.`) : null,
      guard.mode === 'hmac' ? h('p', {}, `This link only accepts signed calls. The sender signs the body with the shared secret (HMAC-SHA256) and puts the result in the ${guard.header} header, so the plain example below is refused.`) : null,
      h('div', { class: 'code' }, curl),
      h('button', { class: 'btn small', type: 'button', onclick: () => copy(curl, 'Example copied') }, 'Copy example')),
    guardBlock());

  ui.start = h('div');
  ui.stats = h('div');
  ui.rowsMeta = h('b');
  ui.calls = h('div', { id: 'calls' });

  const fan = h('ol', { class: 'fan', 'aria-label': 'Where each call goes' },
    state.rows.map((r, i) => h('li', { 'data-id': r.id }, rowCard(r, i + 1))),
    h('li', { class: 'add' }, addRow(state.rows.length + 1)));
  [...fan.children].forEach((li, i) => li.style.setProperty('--i', i));

  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Filter calls' },
    [['all', 'All'], ['problems', 'Problems']].map(([key, label]) => h('button', {
      type: 'button', 'aria-pressed': String(state.filter === key),
      onclick: async () => { if (state.filter === key) return; state.filter = key; state.open.clear(); seen = null; await refresh(true); renderHub(); },
    }, label)));

  root.replaceChildren(...[
    topBar(),
    linkTabs(),
    h('main', { class: 'shell', id: 'main' },
      h('div', { class: 'title-row' }, title, h('span', { class: `pill ${hub.enabled ? 'ok live' : 'none'}` }, h('i'), hub.enabled ? 'Receiving calls' : 'Paused'), settings),
      ui.start,
      card,
      h('h2', { class: 'sr' }, 'Where each call goes'),
      fan,
      h('p', { class: 'hint' }, ui.rowsMeta, ' A row with a green edge got the last call it was sent. A red edge means it did not, or it said the call set nothing off. A new row starts receiving calls as soon as it is added. Use Test on a row to check it by itself, without calling the others.'),
      h('div', { class: 'sec-head' }, h('h2', {}, 'Activity')),
      ui.stats,
      h('div', { class: 'sec-head' }, h('h2', {}, 'Recent calls'), seg),
      ui.calls),
    footer(),
  ].filter(Boolean));
  renderLive();
}

// --- alerts: who is told when a row stops answering -----------------------------------------

function alertsMenu() {
  const saved = state.settings;
  if (!saved) return null;
  if (!alertDraft) alertDraft = { url: saved.url, alert_after: saved.alert_after, pause_after: saved.pause_after };
  const draft = alertDraft;
  const note = h('div', { class: 'form-note', role: 'status' });
  const say = (text, kind = '') => { note.textContent = text; note.className = `form-note ${kind}`; };
  const count = (key, label) => h('label', { class: 'field count' },
    h('input', { type: 'number', min: 0, max: 1000, step: 1, inputMode: 'numeric', value: draft[key], oninput: (e) => { draft[key] = e.target.value; } }),
    h('span', {}, label));
  const save = async () => {
    try {
      const { alerts } = await api('PUT', '/api/settings', { alerts: { url: draft.url.trim(), alert_after: draft.alert_after, pause_after: draft.pause_after } });
      state.settings = alerts;
      alertDraft = null;
      toast(alerts.url ? 'Alert settings saved' : 'Saved. No alert address is set, so nothing is sent.', alerts.url ? 'ok' : '');
      renderHub();
    } catch (err) { if (!(err instanceof SignedOut)) say(err.message, 'error'); }
  };
  const test = async (e) => {
    if (draft.url.trim() !== saved.url) return say('Save the address first, then send a test.', 'error');
    e.target.disabled = true;
    say('Sending a test alert…');
    try {
      await api('POST', '/api/settings/alerts/test');
      say('Test alert sent. Check that it arrived.', 'saved');
    } catch (err) { if (!(err instanceof SignedOut)) say(err.message, 'error'); }
    e.target.disabled = false;
  };
  const wait = saved.pause_min_minutes;
  return h('details', { class: 'menu alerts', open: alertsOpen, ontoggle: (e) => { alertsOpen = e.target.open; } },
    h('summary', { class: 'btn quiet small' }, h('span', { class: `dot${saved.url ? '' : ' off'}`, title: saved.url ? 'Alerts are on' : 'No alert address yet' }), 'Alerts'),
    h('div', { class: 'pop form' },
      h('h3', {}, 'Alerts'),
      h('p', {}, 'When a row stops answering, OneHook sends one message to this address, and another when the row is back. A Slack incoming webhook works as it is. So does a webhook from n8n, Make or Zapier.'),
      h('label', { class: 'field' }, h('span', {}, 'Alert address'),
        h('input', { type: 'url', class: 'mono', value: draft.url, placeholder: 'https://hooks.slack.com/services/…', spellcheck: false, autocapitalize: 'off', oninput: (e) => { draft.url = e.target.value; } })),
      count('alert_after', 'failed attempts in a row before an alert'),
      count('pause_after', 'failed attempts in a row before the row is paused'),
      h('p', { class: 'muted' }, `A paused row keeps its calls and gets them when you resume it.${wait ? ` A row is only paused once it has been failing for ${wait} ${wait === 1 ? 'minute' : 'minutes'}.` : ''} Use 0 to switch either one off.`),
      h('div', { class: 'form-acts' },
        h('button', { class: 'btn small solid', type: 'button', onclick: save }, 'Save'),
        h('button', { class: 'btn small', type: 'button', disabled: !saved.url, onclick: test }, 'Send a test alert')),
      note));
}

// --- sender check: only the real sender may use the link ----------------------------------

const GUARD_HEADERS = { header: 'X-OneHook-Secret', hmac: 'X-Signature' };

function guardMeta() {
  const hub = state.hub;
  if (!hub || !hub.guard) return '';
  if (!hub.rejected_count) return hub.guard.mode === 'none' ? '' : 'No calls refused so far.';
  return `${calls(hub.rejected_count)} refused, the last one ${ago(hub.last_rejected_at)}.`;
}

function newSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function guardBlock() {
  ui.guard = h('details', { class: 'howto guard', open: guardOpen, ontoggle: (e) => { guardOpen = e.target.open; } });
  paintGuard();
  return ui.guard;
}

function paintGuard() {
  const hub = state.hub;
  const saved = hub.guard || { mode: 'none', header: '', secret: '' };
  if (!guardDraft) guardDraft = { ...saved };
  const draft = guardDraft;
  const on = saved.mode !== 'none';
  const changed = () => draft.mode !== saved.mode || (draft.mode !== 'none' && (draft.header.trim() !== saved.header || draft.secret.trim() !== saved.secret));
  const note = h('div', { class: 'form-note', role: 'status' });

  const pick = (mode) => {
    if (draft.mode === mode) return;
    // Moving between the two kinds swaps the usual header name, unless a name of your own was typed.
    if (mode !== 'none' && (!draft.header || Object.values(GUARD_HEADERS).includes(draft.header))) draft.header = GUARD_HEADERS[mode];
    if (mode !== 'none' && !draft.secret) draft.secret = newSecret();
    draft.mode = mode;
    paintGuard();
  };
  const save = async () => {
    try {
      const body = draft.mode === 'none' ? { mode: 'none' } : { mode: draft.mode, header: draft.header.trim(), secret: draft.secret.trim() };
      const { hub: updated } = await api('PUT', `/api/hubs/${hub.id}/guard`, body);
      state.hub = updated;
      guardDraft = null;
      toast(updated.guard.mode === 'none' ? 'Sender check is off. Anyone with the link can send.' : 'Sender check is on. Calls without the secret are refused.', updated.guard.mode === 'none' ? '' : 'ok');
      renderHub();
    } catch (err) {
      if (err instanceof SignedOut) return;
      note.textContent = err.message;
      note.className = 'form-note error';
    }
  };

  const saveButton = h('button', { class: 'btn small solid', type: 'button', disabled: !changed(), onclick: save }, draft.mode === 'none' ? 'Switch off' : on ? 'Save changes' : 'Switch on');
  const copyButton = h('button', { class: 'btn small quiet', type: 'button', disabled: !draft.secret, onclick: () => copy(draft.secret.trim(), 'Secret copied') }, 'Copy secret');
  // Typing changes what the buttons can do. They are updated in place, never redrawn under the cursor.
  const sync = () => { saveButton.disabled = !changed(); copyButton.disabled = !draft.secret.trim(); };
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Sender check' },
    [['none', 'Off'], ['header', 'Secret header'], ['hmac', 'Signature']].map(([mode, label]) => h('button', { type: 'button', 'aria-pressed': String(draft.mode === mode), onclick: () => pick(mode) }, label)));
  const about = {
    none: 'Off. Anyone who has the link can send to it.',
    header: 'The sender adds this header to every call. OneHook checks it, then removes it, so the companies never see your secret.',
    hmac: 'For senders that sign each call. The header carries the HMAC-SHA256 of the body, in hex or base64. It is passed on, so each company can check it too.',
  }[draft.mode];
  const fields = draft.mode === 'none' ? null : h('div', { class: 'guard-fields' },
    h('label', { class: 'field' }, h('span', {}, 'Header name'),
      h('input', { type: 'text', value: draft.header, maxLength: 64, spellcheck: false, autocapitalize: 'off', oninput: (e) => { draft.header = e.target.value; sync(); } })),
    h('label', { class: 'field' }, h('span', {}, draft.mode === 'hmac' ? 'Signing secret' : 'Secret'),
      h('input', { type: 'text', class: 'mono', value: draft.secret, maxLength: 200, spellcheck: false, autocapitalize: 'off', oninput: (e) => { draft.secret = e.target.value; sync(); } })),
    h('div', { class: 'form-acts' },
      h('button', { class: 'btn small quiet', type: 'button', onclick: () => { draft.secret = newSecret(); paintGuard(); } }, 'Make a new secret'),
      copyButton));
  ui.guardMeta = h('span', { class: 'muted' }, guardMeta());

  ui.guard.replaceChildren(...[
    h('summary', {}, 'Only accept calls from your sender ', h('span', { class: `pill ${on ? 'ok' : 'none'}` }, on ? (saved.mode === 'hmac' ? 'On, signature' : 'On, secret header') : 'Off')),
    h('p', {}, 'The link is a secret in its own right, but anyone it leaks to could send fake calls to every row. Switch this on and OneHook answers 401 to any call that does not come from your sender.'),
    seg,
    h('p', { class: 'muted' }, about),
    fields,
    !on && draft.mode !== 'none' ? h('p', { class: 'muted' }, 'Put the header and secret into the sender before or right after you switch this on. Until the sender has them, its calls are refused. Test calls from this page are never checked.') : null,
    h('div', { class: 'form-acts' },
      saveButton,
      ui.guardMeta),
    note,
  ].filter(Boolean));
}

// --- the progress bar: where the newest call has got to ---------------------------------

// Built once per draw and then updated in place, so the bar can move instead of jumping.
function callbar() {
  const fill = h('div', { class: 'fill' });
  const track = h('div', { class: 'track', role: 'progressbar', 'aria-label': 'Progress of the newest call', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, fill);
  const text = h('div', { class: 'callbar-text', role: 'status', 'aria-live': 'polite' });
  const time = h('div', { class: 'callbar-time' });
  const steps = ['Received', 'Stored', 'Passed on', 'Delivered'].map((name) => h('li', {}, name));
  const root = h('div', { class: 'callbar' }, h('div', { class: 'callbar-top' }, text, time), track, h('ol', { class: 'steps' }, steps));
  ui.bar = { root, fill, track, text, time, steps };
  paintCallbar();
  return root;
}

// Sorts one call's deliveries into what the bar needs to say.
function progressOf(call) {
  const all = call.deliveries;
  const names = (list) => list.map((d) => d.label || 'a row').join(', ');
  const delivered = all.filter((d) => d.status === 'delivered');
  const moving = all.filter((d) => d.status === 'sending' || (d.status === 'pending' && !d.attempts));
  const retrying = all.filter((d) => d.status === 'pending' && d.attempts > 0);
  const stopped = all.filter((d) => d.status === 'failed' || d.status === 'cancelled');
  const held = all.filter((d) => d.status === 'held');
  const rows = (n) => `${n} ${n === 1 ? 'row' : 'rows'}`;
  const what = call.is_test ? 'Test call' : 'Call';
  if (all.length === 0) return { settled: true, good: false, mode: 'part', pct: 100, step: 2, label: `${what} received and stored. No rows were on, so it was not passed on.` };
  if (moving.length) {
    return {
      settled: false, good: false, mode: 'run', step: 3, pct: 30 + 70 * ((all.length - moving.length) / all.length),
      label: `${what} received. Passing it on: ${delivered.length} of ${rows(all.length)} delivered`,
    };
  }
  const quiet = delivered.filter(ignored);
  const fired = delivered.filter(tripped);
  if (delivered.length === all.length) {
    const where = all.length === 1 ? names(all) : `all ${all.length} rows`;
    if (quiet.length) {
      const why = quiet.length === 1 && quiet[0].reason ? ` (${quiet[0].reason})` : '';
      return { settled: true, good: false, mode: 'part', pct: 100, step: 4, label: `${what} delivered to ${where}. ${names(quiet)} did not act on it${why}.` };
    }
    return { settled: true, good: true, mode: 'done', pct: 100, step: 4, label: `${what} delivered to ${where}${fired.length ? `. ${names(fired)} acted on it` : ''}` };
  }
  const trouble = [
    retrying.length ? `${names(retrying)} will be tried again.` : '',
    stopped.length ? `${names(stopped)} did not get it.` : '',
    held.length ? `${names(held)} ${held.length === 1 ? 'is' : 'are'} paused, so ${held.length === 1 ? 'its copy is' : 'their copies are'} held until you resume.` : '',
    quiet.length ? `${names(quiet)} got it but did not act on it.` : '',
  ].filter(Boolean).join(' ');
  return { settled: true, good: false, mode: stopped.length ? 'bad' : 'part', pct: 100, step: 3, label: `${what} delivered to ${delivered.length} of ${rows(all.length)}. ${trouble}` };
}

function paintCallbar() {
  const bar = ui.bar;
  if (!bar) return;
  let view;
  if (sending) view = { mode: 'run', pct: 12, step: 1, label: sending, time: '' };
  else if (staged && Date.now() < staged.until) view = { mode: 'run', pct: 30, step: 2, label: staged.label, time: 'Just now' };
  else if (lastCall) view = { ...progressOf(lastCall), time: cap(ago(lastCall.received_at)) };
  else view = { mode: '', pct: 0, step: 0, label: 'No calls yet. Send a test call to watch one go through.', time: '' };
  bar.root.className = `callbar ${view.mode}`;
  bar.fill.style.width = `${view.pct}%`;
  bar.track.setAttribute('aria-valuenow', String(Math.round(view.pct)));
  if (bar.text.textContent !== view.label) bar.text.textContent = view.label;
  bar.time.textContent = view.time;
  bar.steps.forEach((li, i) => li.classList.toggle('on', i < view.step));
}

// Keeps hold of the newest call. The Problems filter hides the calls that went well, so under it only refresh the one we already have.
function noteLastCall(events) {
  if (state.filter === 'all') lastCall = events[0] || null;
  else if (lastCall) lastCall = events.find((e) => e.id === lastCall.id) || lastCall;
}

// Says once, out loud, how a call that arrived while you were watching turned out.
function announceResult() {
  if (!lastCall || !liveCalls.has(lastCall.id) || announced.has(lastCall.id)) return;
  if (staged && Date.now() < staged.until) return; // the bar has not caught up yet; this runs again when it has
  const result = progressOf(lastCall);
  if (!result.settled) return;
  announced.add(lastCall.id);
  toast(result.label, result.good ? 'ok' : 'bad');
}

// After a call comes in, look again every moment until every row has answered, so the bar keeps up with it.
async function follow(id) {
  following = id;
  liveCalls.add(id);
  const giveUp = Date.now() + 30000;
  while (following === id && Date.now() < giveUp) {
    await refresh();
    if (lastCall && lastCall.id === id && progressOf(lastCall).settled) break;
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  if (following === id) following = null;
}

// The parts that change while you watch: checklist, numbers, row health and the call log.
function renderLive() {
  paintCallbar();
  const s = state.stats || { calls: 0, delivered: 0, failed: 0, retrying: 0 };
  const on = state.rows.filter((r) => r.enabled).length;
  ui.rowsMeta.textContent = state.rows.length ? `${state.rows.length} ${state.rows.length === 1 ? 'row' : 'rows'}, ${on} on.` : 'No rows yet.';

  ui.stats.replaceChildren(
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, figure('calls', s.calls), h('span', {}, 'Calls received')),
      h('div', { class: 'stat' }, figure('delivered', s.delivered), h('span', {}, 'Deliveries made')),
      h('div', { class: `stat${s.retrying ? ' wait' : ''}` }, figure('retrying', s.retrying), h('span', {}, 'Waiting to retry')),
      h('div', { class: `stat${s.failed ? ' bad' : ''}` }, figure('failed', s.failed), h('span', {}, 'Deliveries failed'))),
    h('p', { class: 'caption' }, 'Last 24 hours, test calls included.', s.held ? ` ${calls(s.held)} held for paused rows.` : ''));
  if (ui.guardMeta) ui.guardMeta.textContent = guardMeta();

  for (const r of state.rows) {
    const pill = healthPill(r);
    const says = `${pill.className} ${r.last ? `${r.last.status} ${r.last.acted}` : ''}`;
    if (lastHealth.has(r.id) && lastHealth.get(r.id) !== says) pill.classList.add('changed');
    lastHealth.set(r.id, says);
    ui.health.get(r.id)?.replaceChildren(pill);
    const card = ui.cards.get(r.id);
    if (card) paintRowTone(card, r);
  }
  renderStart();
  renderCalls();
}

// A number that counts to its new value instead of jumping there.
function figure(key, value) {
  const el = h('b', {}, value);
  const from = shown[key];
  if (from === value || calm.matches) { shown[key] = value; return el; }
  el.textContent = from;
  const start = performance.now() + (root.classList.contains('intro') ? 1300 : 0);
  const ms = Math.min(900, 320 + Math.abs(value - from) * 40);
  const step = (now) => {
    if (!el.isConnected) return; // redrawn meanwhile; the new one carries on from shown[key]
    const k = Math.min(1, Math.max(0, (now - start) / ms));
    shown[key] = Math.round(from + (value - from) * (1 - (1 - k) ** 3));
    el.textContent = shown[key];
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  return el;
}

// A call arrived: light runs along the link, then a bead travels down the strand to each row it went to.
function pulse(ids) {
  const fan = document.querySelector('.fan');
  const card = document.querySelector('.linkcard');
  if (!fan || !card || calm.matches || document.hidden) return;
  card.classList.remove('hit');
  void card.offsetWidth;
  card.classList.add('hit');
  const across = parseFloat(getComputedStyle(fan).paddingLeft) - parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--strand'));
  for (const li of fan.querySelectorAll(':scope > li[data-id]')) {
    if (ids && !ids.has(li.dataset.id)) continue;
    const down = li.offsetTop + 32;
    const total = down + across;
    const end = `translate(${across}px, ${down}px)`;
    const bead = h('i', { class: 'bead' });
    fan.append(bead);
    bead.animate([
      { transform: 'translate(0, 0) scale(0.4)', opacity: 0, offset: 0 },
      { transform: `translate(0, ${Math.min(10, down / 4)}px) scale(1)`, opacity: 1, offset: 0.06 },
      { transform: `translate(0, ${down}px)`, opacity: 1, offset: Math.min(0.9, Math.max(0.1, down / total)) },
      { transform: end, opacity: 1, offset: 0.96 },
      { transform: `${end} scale(2.4)`, opacity: 0, offset: 1 },
    ], { duration: Math.min(1500, 420 + total * 1.7), delay: 380, easing: 'cubic-bezier(0.45, 0.05, 0.3, 1)', fill: 'backwards' }).onfinish = () => {
      bead.remove();
      const row = li.querySelector('.row');
      if (!row) return;
      row.classList.remove('hit');
      void row.offsetWidth;
      row.classList.add('hit');
    };
  }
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

// Sends a test call and follows it on the progress bar until every row has answered.
async function sendTest(path = `/api/hubs/${state.hubId}/test`, label = 'Sending a test call') {
  if (sending) return;
  sending = label;
  paintCallbar();
  try {
    const sent = await api('POST', typeof path === 'string' ? path : `/api/hubs/${state.hubId}/test`);
    sending = null;
    // The call is stored and already on its way. Hold that step on screen for a moment, then show where it really is.
    staged = { until: Date.now() + 700, label: `Stored. Passing it on to ${sent.destinations} ${sent.destinations === 1 ? 'row' : 'rows'}` };
    paintCallbar();
    setTimeout(() => { paintCallbar(); announceResult(); }, 720);
    follow(sent.event_id);
  } catch (err) {
    sending = null;
    paintCallbar();
    fail(err);
  }
}

// --- rows --------------------------------------------------------------------------

// True if this row's rule lets a call of this kind through. Mirrors the server.
function rowTakes(r, label) {
  const rule = r.takes || { mode: 'all', events: [] };
  if (rule.mode === 'all') return true;
  const listed = rule.events.includes(String(label || '').toLowerCase());
  return rule.mode === 'only' ? listed : !listed;
}

// Which kinds of call a row is sent: shown as one line when a rule is set, and as a small form while it is being changed.
function ruleStrip(r, name) {
  const saved = r.takes || { mode: 'all', events: [] };
  const open = ruleOpen.has(r.id);
  if (!open && saved.mode === 'all') return null;
  if (!open) {
    return h('div', { class: 'row-rule' },
      h('span', {}, saved.mode === 'only' ? 'Only sent: ' : 'Sent every call except: ', h('b', {}, saved.events.join(', '))),
      h('button', { class: 'btn quiet small', type: 'button', onclick: () => { ruleOpen.add(r.id); renderHub(); } }, 'Change'));
  }
  let draft = ruleDraft.get(r.id);
  if (!draft) { draft = { mode: saved.mode, events: saved.events.join(', ') }; ruleDraft.set(r.id, draft); }
  const close = () => { ruleOpen.delete(r.id); ruleDraft.delete(r.id); };
  const note = h('div', { class: 'form-note', role: 'status' });
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': `${name}: which calls it is sent` },
    [['all', 'Every call'], ['only', 'Only these'], ['except', 'All except these']].map(([mode, label]) => h('button', {
      type: 'button', 'aria-pressed': String(draft.mode === mode), onclick: () => { draft.mode = mode; renderHub(); },
    }, label)));
  const input = draft.mode === 'all' ? null : h('input', {
    type: 'text', class: 'mono', value: draft.events, placeholder: 'estimate.completed, estimate.updated', spellcheck: false, autocapitalize: 'off',
    'aria-label': `${name}: kinds of call, separated by commas`, oninput: (e) => { draft.events = e.target.value; },
  });
  const seen = [...new Set(state.events.map((e) => e.label).filter(Boolean))].slice(0, 8);
  const save = async () => {
    try {
      const { destination } = await api('PATCH', `/api/destinations/${r.id}`, { takes: { mode: draft.mode, events: draft.events } });
      Object.assign(r, destination);
      close();
      toast(destination.takes.mode === 'all' ? `${cap(name)} is sent every call again` : `Rule saved for ${name}`, 'ok');
      renderHub();
    } catch (err) {
      if (err instanceof SignedOut) return;
      note.textContent = err.message;
      note.className = 'form-note error';
    }
  };
  return h('div', { class: 'row-rule open' }, ...[
    seg,
    input,
    h('div', { class: 'form-acts' },
      h('button', { class: 'btn small solid', type: 'button', onclick: save }, 'Save'),
      h('button', { class: 'btn small quiet', type: 'button', onclick: () => { close(); renderHub(); } }, 'Cancel')),
    h('span', { class: 'muted' }, draft.mode === 'all'
      ? 'This row is sent every call that reaches the link.'
      : `The kind is the "event" named in the body of a call. Test calls from this page always go to every row.${seen.length ? ` Seen on this link: ${seen.join(', ')}.` : ''}`),
    note,
  ].filter(Boolean));
}

// The colour a whole row takes from the last call it was sent: got it, did not get it, or still being sent.
function rowTone(r) {
  if (r.paused) return 'missed';
  if (!r.enabled || !r.last) return '';
  if (ignored(r.last)) return 'missed';
  if (r.last.status === 'delivered') return 'got';
  if (r.last.status === 'failed' || r.last.status === 'held') return 'missed';
  if (r.last.status === 'pending' || r.last.status === 'sending') return 'trying';
  return '';
}
function paintRowTone(card, r) {
  const tone = rowTone(r);
  for (const name of ['got', 'missed', 'trying']) card.classList.toggle(name, name === tone);
}

function healthPill(r) {
  if (r.paused) return h('span', { class: 'pill bad', title: 'OneHook paused this row because it kept failing' }, h('i'), 'Paused, not answering');
  if (!r.enabled) return h('span', { class: 'pill none' }, 'Off');
  const last = r.last;
  if (!last) return h('span', { class: 'pill none' }, 'No calls yet');
  const kind = statusKind(last.status);
  if (ignored(last)) return h('span', { class: 'pill bad', title: last.reason || 'It accepted the last call and said it did nothing with it' }, h('i'), `Not triggered ${ago(last.at)}`);
  let text = 'Skipped';
  if (tripped(last)) text = `Triggered ${ago(last.at)}`;
  else if (last.status === 'delivered') text = `Delivered ${ago(last.at)}`;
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

  const card = h('div', { class: `row${r.enabled ? '' : ' off'}${r.paused ? ' paused' : ''}` });
  paintRowTone(card, r);
  ui.cards.set(r.id, card);
  const health = h('div', { class: 'health' }, healthPill(r));
  ui.health.set(r.id, health);
  const name = r.label || `row ${number}`;
  const missed = r.resendable || 0;
  // After a resume or a resend: look again now, redraw, and keep looking while the calls go out.
  const after = async () => { await refresh(true); renderHub(); soon(); };
  const hold = r.paused
    ? h('div', { class: 'row-hold', role: 'status' },
      h('span', {},
        `Paused after ${r.fail_streak} failed ${r.fail_streak === 1 ? 'attempt' : 'attempts'} in a row${r.paused_at ? ` (${ago(r.paused_at)})` : ''}. `,
        missed ? `${calls(missed)} ${missed === 1 ? 'is' : 'are'} waiting for it.` : 'Nothing is waiting for it.'),
      h('button', {
        class: 'btn small solid', type: 'button',
        onclick: async (e) => {
          e.target.disabled = true;
          try {
            const { resent } = await api('POST', `/api/destinations/${r.id}/resume`);
            toast(resent ? `${cap(name)} is back on. Sending the ${calls(resent)} it missed.` : `${cap(name)} is back on.`, 'ok');
          } catch (err) { fail(err); }
          after();
        },
      }, missed ? `Resume and send ${missed === 1 ? 'it' : `all ${missed}`}` : 'Resume'))
    : null;
  const resend = r.enabled && missed
    ? h('span', { title: `${cap(name)} did not get ${calls(missed)} in the last 7 days` },
      confirmButton(`Resend ${missed}`, `Send ${missed === 1 ? 'the missed call' : `the ${missed} missed calls`} again?`, async () => {
        try {
          const { resent } = await api('POST', `/api/destinations/${r.id}/resend`);
          toast(`Sending ${calls(resent)} to ${name} again`);
        } catch (err) { fail(err); }
        after();
      }, 'btn quiet small'))
    : null;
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

  card.append(...[
    h('div', { class: 'num', title: `Row ${number}` }, String(number).padStart(2, '0')),
    h('div', { class: 'c-label' }, h('input', { type: 'text', value: r.label, placeholder: 'Company name', maxLength: 80, 'aria-label': `Row ${number} company name`, onchange: (e) => save({ label: e.target.value }) })),
    h('div', { class: 'c-url' }, h('input', { type: 'url', class: 'url', value: r.url, placeholder: 'https://…', spellcheck: false, autocapitalize: 'off', 'aria-label': `Row ${number} webhook URL`, onchange: (e) => save({ url: e.target.value }, e.target) })),
    health,
    h('label', { class: 'switch' }, toggle, h('i'), toggleText),
    h('div', { class: 'acts' },
      resend,
      h('button', {
        class: 'btn quiet small', type: 'button', title: 'Choose which kinds of call this row is sent',
        onclick: () => { if (ruleOpen.has(r.id)) { ruleOpen.delete(r.id); ruleDraft.delete(r.id); } else ruleOpen.add(r.id); renderHub(); },
      }, 'Rules'),
      h('button', {
        class: 'btn quiet small', type: 'button', title: 'Send a test call to this row only',
        onclick: async () => {
          await sendTest(`/api/destinations/${r.id}/test`, `Sending a test call to ${name} only`);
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
    ruleStrip(r, name),
    hold,
    note,
  ].filter(Boolean));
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
    h('div', { class: 'num', 'aria-hidden': 'true' }, String(number).padStart(2, '0')),
    h('div', { class: 'c-label' }, label),
    h('div', { class: 'c-url' }, url),
    h('div', { class: 'acts' }, h('button', { class: 'btn solid', type: 'button', onclick: submit }, 'Add row')),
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
    ? event.deliveries.map((d) => h('span', { class: `pill ${kindOf(d)}`, title: d.error || d.reason || '' }, `${d.label || 'Unnamed row'}: ${statusText(d)}`))
    : [h('span', { class: 'pill none' }, 'No rows were on')];
  if (!event.is_test) {
    const sentTo = new Set(event.deliveries.map((d) => d.destination_id));
    for (const r of state.rows) {
      if (r.enabled && !sentTo.has(r.id) && !rowTakes(r, event.label)) chips.push(h('span', { class: 'pill none', title: 'Left out by this row’s rule, as the rule stands now' }, `${r.label || 'Unnamed row'}: Not sent`));
    }
  }
  const summary = h('button', {
    class: 'call-summary', type: 'button', 'aria-expanded': String(isOpen),
    onclick: () => {
      if (isOpen) state.open.delete(event.id); else { state.open.add(event.id); opening = event.id; loadDetail(event.id); }
      renderCalls();
      opening = null;
    },
  },
    h('span', { class: 'call-when', title: new Date(event.received_at).toLocaleString() },
      cap(ago(event.received_at)),
      event.label ? h('span', { class: 'call-kind' }, event.label) : null,
      h('span', { class: 'call-meta' }, `${event.is_test ? 'Test call, ' : ''}${event.method}, ${size(event.body_size)}`)),
    h('span', { class: 'chips' }, chips),
    h('span', { class: 'chev' }, isOpen ? 'Hide' : 'Details'));
  return h('li', { class: `call${freshCalls.delete(event.id) ? ' fresh' : ''}` }, summary, isOpen ? callDetail(event) : null);
}

function callDetail(event) {
  const detail = state.details.get(event.id);
  const deliveries = event.deliveries.map((d) => h('div', { class: 'delivery' },
    h('div', { class: 'delivery-head' },
      h('strong', {}, d.label || 'Unnamed row'),
      h('span', { class: `pill ${kindOf(d)}` }, statusText(d)),
      d.status === 'failed' || d.status === 'cancelled' || d.status === 'delivered'
        ? h('button', {
            class: 'btn small', type: 'button',
            onclick: async () => {
              try { await api('POST', `/api/deliveries/${d.id}/retry`); toast(`Sending again to ${d.label || 'this row'}`); soon(); } catch (err) { fail(err); }
            },
          }, 'Send again')
        : null),
    d.status === 'held' ? h('div', { class: 'muted' }, 'This row is paused. Its copy is kept and goes out when you resume the row.') : null,
    tripped(d) ? h('div', { class: 'muted' }, `It accepted the call and said it acted on it${d.reason ? `: ${d.reason}` : '.'}`) : null,
    ignored(d) ? h('div', { class: 'delivery-error' }, `It accepted the call and said it did nothing with it${d.reason ? `: ${d.reason}` : '.'}`) : null,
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
  const again = h('div', { class: 'again' },
    h('button', {
      class: 'btn small', type: 'button',
      onclick: async (e) => {
        e.target.disabled = true;
        try {
          const { destinations } = await api('POST', `/api/events/${event.id}/replay`, {});
          toast(`Sending this call again to ${destinations === 1 ? 'the 1 row' : `the ${destinations} rows`} that ${destinations === 1 ? 'is' : 'are'} on`);
          soon();
        } catch (err) { fail(err); e.target.disabled = false; }
      },
    }, 'Send this call again to every row'),
    h('span', { class: 'muted' }, 'The same body, headers and query string, to each row that is on now.'));
  return h('div', { class: `call-detail${opening === event.id ? ' opening' : ''}` }, deliveries, again, payload);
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
let checking = null;
// One check at a time. A second ask while one is out waits for that one instead of sending another.
function refresh(force = false) {
  if (checking && !force) return checking;
  const mine = refreshNow(force).finally(() => { if (checking === mine) checking = null; });
  checking = mine;
  return mine;
}
async function refreshNow(force) {
  if (!state.hubId) return;
  const asked = `${state.hubId} ${state.filter}`;
  try {
    const [detail, log] = await Promise.all([api('GET', `/api/hubs/${state.hubId}`), api('GET', eventsPath())]);
    if (asked !== `${state.hubId} ${state.filter}`) return; // the link or the filter changed while this was loading
    // Calls that turned up since the last look. Only a call that has just arrived sends a pulse.
    const arrived = seen ? log.events.filter((e) => !seen.has(e.id)) : [];
    seen = new Set(log.events.map((e) => e.id));
    for (const e of arrived) freshCalls.add(e.id);
    const justNow = arrived.filter((e) => Date.now() - e.received_at < 20000);
    for (const e of justNow) liveCalls.add(e.id);
    noteLastCall(log.events);
    const announce = () => {
      if (justNow.length && state.filter === 'all') pulse(new Set(justNow.flatMap((e) => e.deliveries.map((d) => d.destination_id))));
      announceResult();
      // A call nobody pressed a button for (a real one) is followed the same way as a test.
      if (lastCall && liveCalls.has(lastCall.id) && !following && !progressOf(lastCall).settled) follow(lastCall.id);
    };
    const rowKey = (d) => `${d.id} ${d.enabled} ${!!d.paused} ${d.resendable || 0} ${d.takes ? `${d.takes.mode}:${d.takes.events}` : ''}`;
    const sameRows = detail.destinations.length === state.rows.length && detail.destinations.every((d, i) => rowKey(d) === rowKey(state.rows[i]));
    state.stats = detail.stats;
    state.events = log.events;
    state.hub = { ...state.hub, rejected_count: detail.hub.rejected_count, last_rejected_at: detail.hub.last_rejected_at };
    if (!sameRows) {
      // Rows changed somewhere else, or one was paused. Redraw, unless someone is typing right now.
      state.rows = detail.destinations;
      state.hub = detail.hub;
      if (!typing()) { renderHub(); return announce(); }
    } else {
      detail.destinations.forEach((d, i) => { state.rows[i].last = d.last; state.rows[i].fail_streak = d.fail_streak; });
    }
    // Skip the redraw when nothing changed, so open details and scroll positions stay put.
    const moving = log.events.some((e) => e.deliveries.some((d) => d.status === 'pending' || d.status === 'sending'));
    const signature = JSON.stringify([detail.stats, detail.destinations.map((d) => d.last), log.events]);
    if (force || moving || signature !== lastSignature || Date.now() % 30000 < 5000) {
      lastSignature = signature;
      renderLive();
    }
    announce();
  } catch { /* shown on the next action */ }
}
const soon = () => { refresh(true); setTimeout(refresh, 1500); setTimeout(refresh, 4000); };

function startPolling() {
  stopPolling();
  // One check at a time: if the last one has not come back yet, wait for it instead of piling another on top.
  let busy = false;
  state.timer = setInterval(async () => {
    if (document.hidden || busy) return;
    busy = true;
    try { await refresh(); } finally { busy = false; }
  }, 5000);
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
