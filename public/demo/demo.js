// OneHook prototype demo: a simulated call, its status bar, and a stored history of triggers.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const el = (tag, attrs = {}, ...kids) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v; else if (k.startsWith('on')) node.addEventListener(k.slice(2), v); else node.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return node;
  };
  const pill = (kind, text) => el('span', { class: `pill ${kind}` }, el('i'), text);
  // A retry that was still pending when the page was closed never ran, so it is shown as failed, not as waiting for ever.
  const outcome = (d, r) => (d.status === 'retrying' && Date.now() - r.at > 20000 && !state.retries.size ? 'failed' : d.status);
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // ---- sample material (made up for the demo) ----
  const TRIGGERS = {
    'estimate.approved': { label: 'Estimate approved', body: { event: 'estimate.approved', job_id: 'SAMPLE-1042', customer: 'Sample Customer', total: 1840.0, approved_by: 'sample.user' } },
    'job.requested': { label: 'New job request', body: { event: 'job.requested', job_id: 'SAMPLE-1043', customer: 'Sample Customer', service: 'Deck repair', photos: 6 } },
    'job.completed': { label: 'Job completed', body: { event: 'job.completed', job_id: 'SAMPLE-1038', customer: 'Sample Customer', hours: 5.5, invoice_ready: true } },
  };
  const START_ROWS = [
    { id: 'r1', name: 'TruBlue app', url: 'https://trublue-app.example/webhooks/in' },
    { id: 'r2', name: 'NextGen webhook', url: 'https://nextgen.example/webhooks/in' },
    { id: 'r3', name: 'Client CRM', url: 'https://client-crm.example/webhooks/in' },
  ];

  // ---- what is kept on this device (rows, and a copy of the history) ----
  const store = {
    get(key, fallback) { try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage is off; the page still works */ } },
  };
  const ROWS_KEY = 'onehook-demo-rows-v1';
  const HISTORY_KEY = 'onehook-demo-triggers-v1';

  // Anything read back from storage is checked before it is shown.
  const text = (v, max) => String(v ?? '').slice(0, max);
  function cleanRecord(raw) {
    if (!raw || typeof raw !== 'object' || !raw.id) return null;
    const results = Array.isArray(raw.results) ? raw.results.slice(0, 12).map((r) => ({
      name: text(r && r.name, 60), url: text(r && r.url, 200),
      status: ['delivered', 'retrying', 'failed'].includes(r && r.status) ? r.status : 'failed',
      code: Number(r && r.code) || 0, ms: Number(r && r.ms) || 0, tries: Number(r && r.tries) || 1,
    })) : [];
    return { id: text(raw.id, 40), at: Number(raw.at) || 0, key: text(raw.key, 40), trigger: text(raw.trigger, 60), bytes: Number(raw.bytes) || 0, ms: Number(raw.ms) || 0, results, s: raw.s ? 1 : 0 };
  }

  const state = {
    rows: (() => {
      const saved = store.get(ROWS_KEY, null);
      const rows = Array.isArray(saved) ? saved.filter((r) => r && r.id && r.name).slice(0, 8).map((r) => ({ id: text(r.id, 20), name: text(r.name, 40), url: text(r.url, 200) })) : [];
      return rows.length ? rows : START_ROWS.map((r) => ({ ...r }));
    })(),
    down: new Set(), // rows with "Simulate outage" on
    live: new Map(), // row id -> { kind, text, pct } for the call on screen
    local: new Map(), // history kept on this device
    shared: null, // history kept with the demo, once it answers
    open: new Set(),
    fresh: new Set(),
    running: false,
    db: null,
    sharedWritable: true,
    sharedLate: false,
    retries: new Map(), // `${recordId} ${rowName}` -> timer
  };
  for (const raw of store.get(HISTORY_KEY, [])) { const r = cleanRecord(raw); if (r) state.local.set(r.id, r); }

  // ---- rows ----
  const fan = $('fan');
  const rowParts = new Map();
  function renderRows() {
    rowParts.clear();
    fan.replaceChildren(
      ...state.rows.map((r, i) => {
        const fill = el('div', { class: 'rfill' });
        const slot = el('div');
        const row = el('div', { class: 'row' },
          el('div', { class: 'num' }, String(i + 1).padStart(2, '0')),
          el('div', { class: 'name' }, r.name),
          el('div', { class: 'dest' }, r.url),
          el('div', { class: 'rstat' }, slot, el('div', { class: 'rtrack' }, fill)),
          el('div', { class: 'racts' },
            el('label', { class: 'switch' },
              el('input', { type: 'checkbox', id: `down-${r.id}`, checked: state.down.has(r.id), onchange: (e) => { e.target.checked ? state.down.add(r.id) : state.down.delete(r.id); } }),
              el('i'), el('span', {}, 'Simulate outage')),
            state.rows.length > 1 ? el('button', { class: 'btn quiet', type: 'button', 'aria-label': `Remove ${r.name}`, onclick: () => { if (state.running) return; state.rows = state.rows.filter((x) => x.id !== r.id); state.down.delete(r.id); state.live.delete(r.id); store.set(ROWS_KEY, state.rows); renderRows(); } }, 'Remove') : null));
        rowParts.set(r.id, { row, fill, slot });
        return el('li', { 'data-id': r.id }, row);
      }),
      addRow());
    for (const r of state.rows) paintRow(r.id);
  }
  function addRow() {
    const name = el('input', { type: 'text', id: 'new-name', placeholder: 'Company name', maxlength: 40, 'aria-label': 'Company name' });
    const url = el('input', { type: 'text', id: 'new-url', placeholder: 'Its webhook URL', maxlength: 200, 'aria-label': 'Webhook URL' });
    const add = () => {
      const n = name.value.trim();
      if (!n || state.running || state.rows.length >= 8) { name.focus(); return; }
      const slug = n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'company';
      state.rows.push({ id: 'r' + newId(), name: n, url: url.value.trim() || `https://${slug}.example/webhooks/in` });
      store.set(ROWS_KEY, state.rows);
      renderRows();
    };
    for (const input of [name, url]) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    return el('li', { class: 'addrow' }, el('div', { class: 'row' },
      el('div', { class: 'num' }, String(state.rows.length + 1).padStart(2, '0')),
      el('div', { class: 'c1' }, name), el('div', {}, url),
      el('button', { class: 'btn', type: 'button', onclick: add }, 'Add company')));
  }
  function paintRow(id) {
    const parts = rowParts.get(id);
    if (!parts) return;
    const live = state.live.get(id) || { kind: 'none', text: 'Waiting for a call', pct: 0 };
    parts.row.className = `row s-${live.kind}`;
    parts.fill.style.width = live.pct + '%';
    parts.slot.replaceChildren(pill(live.kind === 'none' ? '' : live.kind, live.text));
  }
  function setRow(id, kind, textValue, pct) { state.live.set(id, { kind, text: textValue, pct }); paintRow(id); }

  // A bead of light runs from the link down the strand to one row.
  function bead(id) {
    const li = fan.querySelector(`li[data-id="${id}"]`);
    if (!li || calm.matches) return Promise.resolve();
    const across = parseFloat(getComputedStyle(fan).paddingLeft) - parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--strand'));
    const down = li.offsetTop + 34;
    const total = down + across;
    const end = `translate(${across}px, ${down}px)`;
    const dot = el('i', { class: 'bead' });
    fan.append(dot);
    return dot.animate([
      { transform: 'translate(0,0) scale(.4)', opacity: 0, offset: 0 },
      { transform: `translate(0, ${Math.min(10, down / 4)}px)`, opacity: 1, offset: 0.06 },
      { transform: `translate(0, ${down}px)`, opacity: 1, offset: Math.min(0.9, Math.max(0.1, down / total)) },
      { transform: end, opacity: 1, offset: 0.96 },
      { transform: `${end} scale(2.4)`, opacity: 0, offset: 1 },
    ], { duration: Math.min(900, 300 + total * 1.2), easing: 'cubic-bezier(.45,.05,.3,1)' }).finished.catch(() => {}).then(() => {
      dot.remove();
      const row = rowParts.get(id) && rowParts.get(id).row;
      if (row) { row.classList.remove('hit'); void row.offsetWidth; row.classList.add('hit'); }
    });
  }

  // ---- the status bar ----
  const status = $('status');
  function setStatus({ pct, step, label, mode, time }) {
    if (pct != null) { $('fill').style.width = pct + '%'; $('track').setAttribute('aria-valuenow', String(Math.round(pct))); }
    if (step != null) [...$('steps').children].forEach((li, i) => li.classList.toggle('on', i < step));
    if (label != null) $('status-text').textContent = label;
    if (mode != null) status.className = `status ${mode}`;
    if (time != null) $('status-time').textContent = time;
  }
  const seconds = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);

  async function sendCall() {
    if (state.running) return;
    state.running = true;
    $('send').disabled = true;
    const key = $('trigger').value;
    const trigger = TRIGGERS[key];
    const body = JSON.stringify(trigger.body);
    const rows = state.rows.map((r) => ({ ...r, down: state.down.has(r.id) }));
    const record = { id: newId(), at: Date.now(), key, trigger: trigger.label, bytes: body.length, ms: 0, results: [] };
    const started = performance.now();
    const clock = setInterval(() => { $('status-time').textContent = seconds(performance.now() - started); }, 50);
    for (const r of rows) setRow(r.id, 'none', 'Waiting for a call', 0);

    const card = $('linkcard');
    card.classList.remove('hit'); void card.offsetWidth; card.classList.add('hit');
    setStatus({ pct: 10, step: 1, mode: 'run', label: `Call received: ${trigger.label}` });
    await wait(380);
    setStatus({ pct: 24, step: 2, label: 'Stored. The sender has its answer.' });
    $('answer').replaceChildren(el('b', {}, '200 OK'), `  {"ok":true,"event_id":"evt_${record.id}","destinations":${rows.length}}`);
    await wait(420);
    setStatus({ step: 3, label: `Passing it on to ${rows.length} ${rows.length === 1 ? 'company' : 'companies'}` });

    let finished = 0;
    await Promise.all(rows.map(async (r, i) => {
      await wait(i * 90);
      setRow(r.id, 'wait', 'Sending', 35);
      await bead(r.id);
      const took = r.down ? 1100 + Math.random() * 300 : 170 + Math.random() * 330;
      setRow(r.id, 'wait', 'Sending', 70);
      await wait(took);
      const result = r.down
        ? { name: r.name, url: r.url, status: 'retrying', code: 503, ms: Math.round(took), tries: 1 }
        : { name: r.name, url: r.url, status: 'delivered', code: 200, ms: Math.round(took), tries: 1 };
      record.results[i] = result;
      if (r.down) setRow(r.id, 'bad', 'No answer (503). Retry in 10 s', 100);
      else setRow(r.id, 'ok', `Delivered, 200 OK in ${result.ms} ms`, 100);
      finished += 1;
      setStatus({ pct: 24 + 76 * (finished / rows.length) });
    }));

    clearInterval(clock);
    record.ms = Math.round(performance.now() - started);
    const good = record.results.filter((r) => r.status === 'delivered').length;
    const all = good === rows.length;
    const failedNames = record.results.filter((r) => r.status !== 'delivered').map((r) => r.name).join(', ');
    setStatus({
      pct: 100, step: all ? 4 : 3, mode: all ? 'done' : 'part', time: seconds(record.ms),
      label: all ? `Delivered to all ${rows.length} ${rows.length === 1 ? 'company' : 'companies'}` : `Delivered to ${good} of ${rows.length}. ${failedNames} will be tried again.`,
    });
    state.fresh.add(record.id);
    await keep(record);
    for (const r of rows) if (r.down) scheduleRetry(record.id, r);
    state.running = false;
    $('send').disabled = false;
  }

  // One retry, ten seconds later. If the outage has been switched off by then, the row catches up.
  function scheduleRetry(recordId, row) {
    const key = `${recordId} ${row.id}`;
    let left = 10;
    const tick = setInterval(async () => {
      left -= 1;
      const current = state.live.get(row.id);
      const onScreen = current && current.kind === 'bad' && rowParts.has(row.id);
      if (left > 0) { if (onScreen) setRow(row.id, 'bad', `No answer (503). Retry in ${left} s`, 100); return; }
      clearInterval(tick);
      state.retries.delete(key);
      const record = merged().find((r) => r.id === recordId);
      if (!record) return;
      const result = record.results.find((r) => r.name === row.name);
      if (!result || result.status !== 'retrying') return;
      const updated = { ...record, results: record.results.map((r) => ({ ...r })) };
      const mine = updated.results.find((r) => r.name === row.name);
      mine.tries = 2;
      if (state.down.has(row.id)) {
        mine.status = 'failed'; mine.code = 503;
        if (onScreen) setRow(row.id, 'bad', 'Still down after 2 tries. Next try in 1 min', 100);
      } else {
        mine.status = 'delivered'; mine.code = 200; mine.ms = Math.round(180 + Math.random() * 200);
        if (onScreen) { await bead(row.id); setRow(row.id, 'ok', `Delivered on try 2, 200 OK in ${mine.ms} ms`, 100); }
      }
      await keep(updated);
    }, 1000);
    state.retries.set(key, tick);
  }

  // ---- history: kept on this device, and with the demo itself when that store is available ----
  function merged() {
    const all = new Map(state.local);
    if (state.shared) for (const [id, r] of state.shared) all.set(id, r);
    return [...all.values()].sort((a, b) => b.at - a.at).slice(0, 100);
  }
  async function keep(record) {
    state.local.set(record.id, record);
    store.set(HISTORY_KEY, [...state.local.values()].sort((a, b) => b.at - a.at).slice(0, 100));
    if (state.shared) state.shared.set(record.id, record);
    renderHistory();
    if (state.db && state.sharedWritable) {
      try {
        const { s: _local, ...body } = record;
        await state.db.collection('triggers').doc(record.id).set({ ...body, results: record.results.map((r) => ({ ...r })) });
        // Remember on this device that the demo's own store has it, so a later clear there removes it here too.
        const mine = state.local.get(record.id);
        if (mine) { mine.s = 1; store.set(HISTORY_KEY, [...state.local.values()].sort((a, b) => b.at - a.at).slice(0, 100)); }
      } catch (err) {
        if (err && err.code === 'invalid_argument') state.sharedWritable = false;
        renderStoreNote(err && err.code === 'quota_exceeded' ? 'The shared history is full. Clear it to store more calls there.' : null);
      }
    }
  }

  function renderStoreNote(override) {
    const note = $('store');
    if (override) { note.textContent = override; return; }
    if (state.db && state.shared && state.sharedWritable) note.textContent = 'Every call is stored with this demo when it finishes. Everyone who opens the demo sees the same history, and it is still here after the page is closed.';
    else if (state.db && state.shared) note.textContent = 'You are reading the history stored with this demo. Calls you send from this view are kept on this device only.';
    else if (state.sharedLate) note.textContent = 'The history stored with this demo cannot be reached yet. Showing the copy kept on this device.';
    else note.textContent = 'Every call is stored when it finishes and is still here after the page is closed. This view keeps it on this device.';
  }

  function historyItem(r) {
    const isOpen = state.open.has(r.id);
    const when = new Date(r.at);
    const summary = el('button', {
      class: 'hsum', type: 'button', 'aria-expanded': String(isOpen),
      onclick: () => { isOpen ? state.open.delete(r.id) : state.open.add(r.id); renderHistory(); },
    },
    el('span', {}, el('span', { class: 'hwhen' }, when.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })),
      el('span', { class: 'hmeta' }, `${r.trigger}, POST, ${r.bytes} B`)),
    el('span', { class: 'chips' }, r.results.map((d) => { const o = outcome(d, r); return pill(o === 'delivered' ? 'ok' : o === 'retrying' ? 'wait' : 'bad',
      `${d.name}: ${o === 'delivered' ? 'Delivered' : o === 'retrying' ? 'Retrying' : 'Failed'}`); })),
    el('span', { class: 'more' }, isOpen ? 'Hide' : 'Details'));
    const item = el('li', { class: state.fresh.delete(r.id) ? 'fresh' : '' }, summary);
    if (isOpen) {
      const sample = TRIGGERS[r.key];
      item.append(el('div', { class: 'hdet' },
        el('div', { class: 'scroll' }, el('table', {},
          el('thead', {}, el('tr', {}, ['Company', 'Sent to', 'Result', 'Answer', 'Tries'].map((h) => el('th', { scope: 'col' }, h)))),
          el('tbody', {}, r.results.map((d) => el('tr', {},
            el('td', {}, d.name), el('td', { class: 'm' }, d.url),
            el('td', {}, outcome(d, r) === 'delivered' ? 'Delivered' : outcome(d, r) === 'retrying' ? 'Waiting to retry' : 'Failed'),
            el('td', { class: 'm' }, `${d.code || 'none'}${d.status === 'delivered' ? ` in ${d.ms} ms` : ''}`),
            el('td', { class: 'm' }, String(d.tries))))))),
        el('p', { class: 'store' }, `Whole call: ${seconds(r.ms)}. What was sent:`),
        el('pre', {}, sample ? JSON.stringify(sample.body, null, 2) : 'Sample body not available for this entry.')));
    }
    return item;
  }

  function renderHistory() {
    const list = merged();
    const outcomes = list.flatMap((r) => r.results.map((d) => outcome(d, r)));
    $('n-calls').textContent = list.length;
    $('n-ok').textContent = outcomes.filter((o) => o === 'delivered').length;
    const waiting = outcomes.filter((o) => o === 'retrying').length;
    $('n-retry').textContent = waiting;
    $('stat-retry').className = waiting ? 'stat wait' : 'stat';
    $('clear').hidden = list.length === 0;
    $('history').replaceChildren(list.length
      ? el('ol', { class: 'hist' }, list.map(historyItem))
      : el('div', { class: 'empty' }, 'No calls stored yet. Press Send webhook call and the first one appears here.'));
  }

  // Clearing takes two presses, since the page cannot ask "are you sure?" in a dialog.
  let armed = null;
  $('clear').addEventListener('click', async () => {
    const button = $('clear');
    if (!armed) {
      button.textContent = `Clear all ${merged().length} stored calls?`;
      armed = setTimeout(() => { armed = null; button.textContent = 'Clear history'; }, 4000);
      return;
    }
    clearTimeout(armed); armed = null; button.textContent = 'Clear history';
    for (const timer of state.retries.values()) clearInterval(timer);
    state.retries.clear();
    const ids = merged().map((r) => r.id);
    state.local.clear(); store.set(HISTORY_KEY, []);
    if (state.shared) state.shared.clear();
    renderHistory();
    if (state.db && state.sharedWritable) {
      for (const id of ids) { try { await state.db.collection('triggers').doc(id).delete(); } catch (err) { if (err && err.code === 'invalid_argument') { state.sharedWritable = false; break; } } }
    }
    renderStoreNote();
  });

  $('send').addEventListener('click', sendCall);
  renderRows();
  renderHistory();
  renderStoreNote();

  // The history kept with the demo. It can answer late or not at all, so the page never waits for it.
  (async () => {
    if (!window.claude || typeof window.claude.use !== 'function') return;
    const late = setTimeout(() => { if (!state.shared) { state.sharedLate = true; renderStoreNote(); } }, 10000);
    let db = null;
    try { db = await window.claude.use('db'); } catch { db = null; }
    if (!db) { clearTimeout(late); return; }
    state.db = db;
    try {
      const user = await window.claude.use('user');
      const may = user && typeof user.can === 'function' ? await user.can('data.write') : null;
      if (may === false) state.sharedWritable = false;
    } catch { /* unknown: keep trying to write, and stop if a write is refused */ }
    db.collection('triggers').orderBy('at', 'desc').limit(100).onSnapshot((snap) => {
      const next = new Map();
      for (const doc of snap.docs) { const r = cleanRecord(doc.data()); if (r) next.set(r.id, r); }
      // A call that has just finished here may not have reached the store yet; keep it on screen meanwhile.
      if (state.shared) for (const [id, r] of state.shared) if (!next.has(id) && Date.now() - r.at < 15000 && state.local.has(id)) next.set(id, r);
      state.shared = next;
      if (!snap.metadata.fromCache) {
        clearTimeout(late); state.sharedLate = false;
        // Calls that were stored with the demo and have since been cleared there are dropped here as well.
        let dropped = false;
        for (const [id, r] of state.local) if (r.s && !next.has(id) && Date.now() - r.at > 15000) { state.local.delete(id); dropped = true; }
        if (dropped) store.set(HISTORY_KEY, [...state.local.values()]);
      }
      renderHistory();
      renderStoreNote();
    }, () => { clearTimeout(late); state.db = null; state.shared = null; renderHistory(); renderStoreNote(); });
  })();
})();
