// OneHook dashboard. No framework, no build step.

const root = document.getElementById('app');
const toastEl = document.getElementById('toast');

const state = {
  hubs: [],
  hubId: null,
  hub: null,
  destinations: [],
  events: [],
  open: new Set(), // expanded calls
  details: new Map(), // event id -> headers/body
  pollTimer: null,
};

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
function toast(message, bad = false) {
  toastEl.textContent = message;
  toastEl.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = ''; }, bad ? 5000 : 2200);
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
  if (s < 5) return 'Just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hr ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function size(bytes) {
  if (!bytes) return 'no body';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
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

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = h('textarea', { value: text });
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast('Link copied');
}

// A button that asks once more before doing something that cannot be undone.
function confirmButton(label, confirmLabel, action, cls = 'btn btn-quiet') {
  let armed = false;
  let timer;
  const button = h('button', { type: 'button', class: cls }, label);
  button.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      button.textContent = confirmLabel;
      button.className = 'btn btn-danger';
      timer = setTimeout(() => { armed = false; button.textContent = label; button.className = cls; }, 4000);
      return;
    }
    clearTimeout(timer);
    button.disabled = true;
    action();
  });
  return button;
}

// --- sign in ---------------------------------------------------------------

function renderSignIn() {
  const error = h('div', { class: 'form-error' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = '';
      try {
        await api('POST', '/api/login', { password: password.value });
        await loadHubs();
      } catch (err) {
        error.textContent = err.message;
        password.select();
      }
    },
  },
    h('label', { class: 'field' }, h('span', {}, 'Dashboard password'), password),
    error,
    h('button', { class: 'btn btn-solid', type: 'submit' }, 'Sign in'),
  );
  root.replaceChildren(h('main', { class: 'shell' },
    h('div', { class: 'panel' },
      h('h1', {}, 'One link in. Every company gets the call.'),
      h('p', {}, 'Sign in to manage your shared webhook links.'),
      form,
    ),
  ));
  password.focus();
}

// --- hubs ------------------------------------------------------------------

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

async function loadHub() {
  const [detail, log] = await Promise.all([
    api('GET', `/api/hubs/${state.hubId}`),
    api('GET', `/api/hubs/${state.hubId}/events`),
  ]);
  state.hub = detail.hub;
  state.destinations = detail.destinations;
  state.events = log.events;
  renderHub();
  startPolling();
}

async function createHub(name) {
  const { hub } = await api('POST', '/api/hubs', { name });
  state.open.clear();
  await loadHubs(hub.id);
}

function renderFirstRun() {
  const name = h('input', { type: 'text', placeholder: 'e.g. New lead notifications', maxLength: 80 });
  root.replaceChildren(h('main', { class: 'shell' },
    h('div', { class: 'panel' },
      h('h1', {}, 'Create your first shared link'),
      h('p', {}, 'You get one webhook link. Add each company’s webhook as a row, and every call to your link is passed on to all of them.'),
      h('form', { onsubmit: (e) => { e.preventDefault(); createHub(name.value).catch(fail); } },
        h('label', { class: 'field' }, h('span', {}, 'Name this link'), name),
        h('button', { class: 'btn btn-solid', type: 'submit' }, 'Create link'),
      ),
    ),
  ));
  name.focus();
}

function topBar() {
  const picker = state.hubs.length > 1
    ? h('select', {
        'aria-label': 'Switch link',
        onchange: (e) => { state.hubId = e.target.value; state.open.clear(); remember('onehook.hub', state.hubId); loadHub().catch(fail); },
      }, state.hubs.map((x) => h('option', { value: x.id, selected: x.id === state.hubId }, x.name)))
    : null;
  return h('header', { class: 'bar' },
    h('div', { class: 'wordmark' }, h('img', { src: '/favicon.svg', alt: '' }), 'OneHook'),
    picker,
    h('button', { class: 'btn', type: 'button', onclick: () => createHub('Untitled link').then(() => toast('New link created')).catch(fail) }, 'New link'),
    h('button', { class: 'btn btn-quiet', type: 'button', onclick: async () => { await api('POST', '/api/logout'); stopPolling(); renderSignIn(); } }, 'Sign out'),
  );
}

function renderHub() {
  const hub = state.hub;
  const title = h('input', {
    class: 'title-input', type: 'text', value: hub.name, maxLength: 80, 'aria-label': 'Link name',
    onchange: async (e) => {
      try {
        const { hub: updated } = await api('PATCH', `/api/hubs/${hub.id}`, { name: e.target.value });
        state.hub = updated;
        const listed = state.hubs.find((x) => x.id === hub.id);
        if (listed) listed.name = updated.name;
        e.target.value = updated.name;
        toast('Name saved');
      } catch (err) { fail(err); }
    },
  });

  const plate = h('section', { class: `plate${hub.enabled ? '' : ' paused'}` },
    h('div', { class: 'plate-head' },
      h('span', {}, 'Your universal webhook link'),
      h('span', { class: 'plate-state' }, hub.enabled ? 'Receiving calls' : 'Paused — calls are refused'),
    ),
    h('div', { class: 'plate-url', id: 'universal-url' }, hub.url),
    h('div', { class: 'plate-actions' },
      h('button', { class: 'btn btn-solid', type: 'button', onclick: () => copy(hub.url) }, 'Copy link'),
      h('button', { class: 'btn', type: 'button', disabled: !hub.enabled, onclick: sendTest }, 'Send test call'),
      h('span', { class: 'spacer' }),
      h('button', {
        class: 'btn btn-quiet', type: 'button',
        onclick: async () => {
          try {
            const { hub: updated } = await api('PATCH', `/api/hubs/${hub.id}`, { enabled: !hub.enabled });
            state.hub = updated;
            renderHub();
            toast(updated.enabled ? 'Link resumed' : 'Link paused');
          } catch (err) { fail(err); }
        },
      }, hub.enabled ? 'Pause' : 'Resume'),
      confirmButton('Regenerate', 'Old link stops working. Regenerate?', async () => {
        try {
          const { hub: updated } = await api('POST', `/api/hubs/${hub.id}/rotate`);
          state.hub = updated;
          toast('New link generated');
        } catch (err) { fail(err); }
        renderHub();
      }),
    ),
  );

  const rows = state.destinations.map((d, i) => h('li', {}, destinationRow(d, i + 1)));
  const fan = h('ol', { class: 'fan' }, rows, h('li', { class: 'add' }, addRow(state.destinations.length + 1)));

  root.replaceChildren(h('main', { class: 'shell' },
    topBar(),
    h('div', { class: 'title-row' }, title),
    h('p', { class: 'lede' }, 'Give this one link to whatever sends the webhook. Each call is passed on, unchanged, to every row below.'),
    plate,
    fan,
    h('div', { class: 'section-head' },
      h('h2', {}, 'Recent calls'),
      h('p', {}, 'Updates automatically'),
    ),
    h('div', { id: 'calls' }),
    h('div', { class: 'section-head' },
      h('p', {}, 'Deleting this link removes its rows and call history.'),
      confirmButton('Delete this link', 'Delete for good?', async () => {
        try {
          await api('DELETE', `/api/hubs/${hub.id}`);
          state.hubId = null;
          state.open.clear();
          toast('Link deleted');
          await loadHubs();
        } catch (err) { fail(err); renderHub(); }
      }),
    ),
  ));
  renderCalls();
}

async function sendTest() {
  try {
    const { destinations } = await api('POST', `/api/hubs/${state.hubId}/test`);
    toast(destinations ? `Test call sent to ${destinations} ${destinations === 1 ? 'row' : 'rows'}` : 'Test call received, but no rows are on');
    await refreshCalls();
    setTimeout(refreshCalls, 1200);
  } catch (err) { fail(err); }
}

// --- rows ------------------------------------------------------------------

function destinationRow(d, number) {
  const note = h('div', { class: 'row-note', hidden: true });
  const say = (text, kind) => {
    note.textContent = text;
    note.className = `row-note ${kind}`;
    note.hidden = !text;
    if (kind === 'saved') setTimeout(() => { if (note.textContent === text) note.hidden = true; }, 1800);
  };
  const save = async (patch, input) => {
    try {
      const { destination } = await api('PATCH', `/api/destinations/${d.id}`, patch);
      Object.assign(d, destination);
      if (input && patch.url !== undefined) input.value = destination.url;
      say('Saved', 'saved');
      return true;
    } catch (err) {
      if (!(err instanceof SignedOut)) say(err.message, 'error');
      return false;
    }
  };

  const row = h('div', { class: `row${d.enabled ? '' : ' off'}` });
  const toggle = h('input', {
    type: 'checkbox', checked: d.enabled,
    onchange: async (e) => {
      const ok = await save({ enabled: e.target.checked });
      if (!ok) e.target.checked = d.enabled;
      row.classList.toggle('off', !d.enabled);
      toggleLabel.textContent = d.enabled ? 'On' : 'Off';
    },
  });
  const toggleLabel = h('span', {}, d.enabled ? 'On' : 'Off');

  row.append(
    h('div', { class: 'row-num', title: `Row ${number}` }, number),
    h('div', { class: 'cell-label' },
      h('input', { type: 'text', value: d.label, placeholder: 'Company name', maxLength: 80, 'aria-label': `Row ${number} company name`, onchange: (e) => save({ label: e.target.value }) }),
    ),
    h('div', { class: 'cell-url' },
      h('input', { type: 'url', class: 'url', value: d.url, placeholder: 'https://…', spellcheck: false, autocapitalize: 'off', 'aria-label': `Row ${number} webhook URL`, onchange: (e) => save({ url: e.target.value }, e.target) }),
    ),
    h('label', { class: 'switch cell-switch' }, toggle, h('i'), toggleLabel),
    h('div', { class: 'cell-remove' },
      confirmButton('Remove', 'Remove row?', async () => {
        try {
          await api('DELETE', `/api/destinations/${d.id}`);
          state.destinations = state.destinations.filter((x) => x.id !== d.id);
          toast('Row removed');
        } catch (err) { fail(err); }
        renderHub();
      }),
    ),
    note,
  );
  return row;
}

function addRow(number) {
  const label = h('input', { type: 'text', placeholder: 'Company name', maxLength: 80, 'aria-label': 'New row company name' });
  const url = h('input', { type: 'url', class: 'url', placeholder: 'Paste the company’s webhook URL', spellcheck: false, autocapitalize: 'off', 'aria-label': 'New row webhook URL' });
  const note = h('div', { class: 'row-note error', hidden: true });
  const submit = async () => {
    note.hidden = true;
    try {
      const { destination } = await api('POST', `/api/hubs/${state.hubId}/destinations`, { label: label.value, url: url.value });
      state.destinations.push(destination);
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
    h('div', { class: 'row-num', 'aria-hidden': 'true' }, number),
    h('div', { class: 'cell-label' }, label),
    h('div', { class: 'cell-url' }, url),
    h('div', { class: 'cell-remove' }, h('button', { class: 'btn btn-solid', type: 'button', onclick: submit }, 'Add row')),
    note,
  );
}

// --- recent calls ----------------------------------------------------------

function renderCalls() {
  const host = document.getElementById('calls');
  if (!host) return;
  if (state.events.length === 0) {
    host.replaceChildren(h('p', { class: 'empty' },
      'No calls yet. Send a POST to your link, or press “Send test call” above to see one arrive.'));
    return;
  }
  host.replaceChildren(h('ul', { class: 'calls' }, state.events.map(callItem)));
}

function callItem(event) {
  const isOpen = state.open.has(event.id);
  const chips = event.deliveries.length
    ? event.deliveries.map((d) => h('span', { class: `chip ${d.status}`, title: d.error || '' }, `${d.label || 'Unnamed row'}: ${statusText(d)}`))
    : [h('span', { class: 'chip none' }, 'No rows were on')];
  const summary = h('button', {
    class: 'call-summary', type: 'button', 'aria-expanded': String(isOpen),
    onclick: () => {
      if (isOpen) state.open.delete(event.id); else { state.open.add(event.id); loadDetail(event.id); }
      renderCalls();
    },
  },
    h('span', { class: 'call-when', title: new Date(event.received_at).toLocaleString() },
      ago(event.received_at),
      h('span', { class: 'call-meta' }, `${event.is_test ? 'Test call, ' : ''}${event.method}, ${size(event.body_size)}`),
    ),
    h('span', { class: 'chips' }, chips),
    h('span', { class: 'chev' }, isOpen ? 'Hide' : 'Details'),
  );
  return h('li', { class: 'call' }, summary, isOpen ? callDetail(event) : null);
}

function callDetail(event) {
  const detail = state.details.get(event.id);
  const deliveries = event.deliveries.map((d) => h('div', { class: 'delivery' },
    h('div', { class: 'delivery-head' },
      h('strong', {}, d.label || 'Unnamed row'),
      h('span', { class: `chip ${d.status}` }, statusText(d)),
      d.status === 'failed' || d.status === 'cancelled' || d.status === 'delivered'
        ? h('button', {
            class: 'btn btn-quiet', type: 'button',
            onclick: async () => {
              try { await api('POST', `/api/deliveries/${d.id}/retry`); toast('Sending again'); await refreshCalls(); setTimeout(refreshCalls, 1200); } catch (err) { fail(err); }
            },
          }, 'Send again')
        : null,
    ),
    h('div', { class: 'delivery-url' }, d.url),
    d.error ? h('div', { class: 'delivery-error' }, d.error) : null,
    h('div', { class: 'muted' },
      [
        d.attempts ? `${d.attempts} ${d.attempts === 1 ? 'attempt' : 'attempts'}` : 'Not sent yet',
        d.status_code ? `answered ${d.status_code}` : null,
        d.duration_ms != null ? `${d.duration_ms} ms` : null,
      ].filter(Boolean).join(', '),
    ),
    d.response_snippet && d.status !== 'delivered' ? h('div', { class: 'mono muted' }, `Reply: ${d.response_snippet.slice(0, 300)}`) : null,
  ));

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
        h('pre', { class: 'payload' }, Object.entries(detail.headers).map(([k, v]) => `${k}: ${v}`).join('\n') || '(none)'),
      ),
    );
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

let lastSignature = '';
let lastDraw = 0;
async function refreshCalls() {
  if (!state.hubId) return;
  try {
    const { events } = await api('GET', `/api/hubs/${state.hubId}/events`);
    // Skip the redraw when nothing changed, so open details and scroll positions stay put.
    const signature = JSON.stringify(events);
    const moving = events.some((e) => e.deliveries.some((d) => d.status === 'pending' || d.status === 'sending'));
    const stale = Date.now() - lastDraw > 30000;
    state.events = events;
    if (signature !== lastSignature || moving || stale) {
      lastSignature = signature;
      lastDraw = Date.now();
      renderCalls();
    }
  } catch { /* shown on next user action */ }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => { if (!document.hidden) refreshCalls(); }, 4000);
}
function stopPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
}

// --- boot ------------------------------------------------------------------

(async () => {
  try {
    const { signed_in } = await api('GET', '/api/me');
    if (signed_in) await loadHubs(); else renderSignIn();
  } catch (err) {
    if (!(err instanceof SignedOut)) root.replaceChildren(h('main', { class: 'shell' }, h('p', { class: 'empty' }, `Could not reach the server: ${err.message}`)));
  }
})();
