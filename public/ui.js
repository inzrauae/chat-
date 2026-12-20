/* Shared UI helpers for the customer dashboard and the platform admin (no build step). */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));


  // Line icons (24×24, stroke = currentColor) used across the dashboards instead of emoji.
  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    chart: '<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/>',
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
    flow: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v4a3 3 0 0 0 3 3H14"/>',
    zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    quote: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 8h8M8 12h5"/>',
    bot: '<rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 4v4"/><circle cx="12" cy="3" r="1"/><path d="M9 13v2M15 13v2"/>',
    card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    help: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="m5.6 5.6 3.6 3.6M14.8 14.8l3.6 3.6M14.8 9.2l3.6-3.6M5.6 18.4l3.6-3.6"/>',
    gift: '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 0 1 0 5"/>',
    settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/>',
    building: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4M8 6h.01M12 6h.01M16 6h.01M8 10h.01M12 10h.01M16 10h.01M8 14h.01M12 14h.01M16 14h.01"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
    kanban: '<rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="10" rx="1.5"/><rect x="17" y="4" width="4" height="13" rx="1.5"/>',
    task: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
    doc: '<path d="M6 2.5h8.5L19 7v14.5H6z"/><path d="M14 2.5V7.5h5M9 12h7M9 15.5h7M9 8.5h2"/>',
    video: '<rect x="2" y="6" width="13" height="12" rx="2"/><path d="m15 10.5 6-3.5v10l-6-3.5z"/>',
    clip: '<path d="M21.4 11.1l-8.5 8.5a5.5 5.5 0 01-7.8-7.8l8.5-8.5a3.7 3.7 0 015.2 5.2l-8.5 8.5a1.8 1.8 0 01-2.6-2.6l7.8-7.8"/>',
    plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/>',
    code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
    palette: '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2a10 10 0 0 0 0 20c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16a6 6 0 0 0 6-6c0-4.9-4.5-8.6-10-8.6z"/>',
    store: '<path d="M3 9l1.5-5h15L21 9"/><path d="M3 9h18v2a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z"/><path d="M5 13v8h14v-8"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"/>',
    volume: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
    mute: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6M16 9l6 6"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
    phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    chat: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    plus: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
    download: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
    timer: '<circle cx="12" cy="14" r="8"/><path d="M12 10v4l2 2M10 2h4"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    headset: '<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><path d="M21 16a2 2 0 0 1-2 2h-1v-6h1a2 2 0 0 1 2 2zM3 16a2 2 0 0 0 2 2h1v-6H5a2 2 0 0 0-2 2z"/><path d="M18 18a4 4 0 0 1-4 3h-2"/>',
    send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
    whatsapp: '<path d="M3 21l1.65-4.5A8.5 8.5 0 1 1 7.5 19.35z"/><path d="M9.2 8.6c.3-.4.8-.4 1 0l.7 1.5c.1.3 0 .6-.2.8l-.5.5a5 5 0 0 0 2.4 2.4l.5-.5c.2-.2.5-.3.8-.2l1.5.7c.4.2.4.7 0 1-.6.6-1.5 1-2.4.7a7.6 7.6 0 0 1-4.5-4.5c-.3-.9.1-1.8.7-2.4z"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    flame: '<path d="M12 22a7 7 0 0 0 7-7c0-4-3-6-4-9-1.5 2-2.5 3-3 5-1-1-1.5-2-1.5-3.5C8 9.5 5 12 5 15a7 7 0 0 0 7 7z"/>',
    messenger: '<path d="M12 2.5C6.6 2.5 2.5 6.4 2.5 11.6c0 2.8 1.2 5.2 3.2 6.9v3l2.9-1.6c1.1.3 2.2.5 3.4.5 5.4 0 9.5-3.9 9.5-9.1S17.4 2.5 12 2.5z"/><path d="m6.5 14 3.8-4 2.2 2.3 4.1-2.3-3.8 4-2.2-2.3z"/>',
    instagram: '<rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><path d="M17.5 6.5h.01"/>',
    star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  };
  const ic = (name, size = 16) => `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

  class ApiError extends Error { constructor(status, body) { super(body?.error?.details?.[0]?.message ? `${body.error.message}: ${body.error.details[0].path ? `${body.error.details[0].path} — ` : ''}${body.error.details[0].message}` : body?.error?.message || `HTTP ${status}`); this.status = status; this.code = body?.error?.code; this.details = body?.error?.details; } }
  async function api(path, opts = {}) {
    const res = await fetch(path, { method: opts.method || 'GET', headers: opts.body ? { 'content-type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: 'same-origin' });
    const body = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    if (res.status === 401 && !opts.allow401) { location.href = `/login?next=${encodeURIComponent(location.pathname + location.hash)}`; throw new ApiError(401, body); }
    if (!res.ok) throw new ApiError(res.status, body);
    return body;
  }

  function toast(msg, err) {
    const t = document.createElement('div'); t.className = `toast${err ? ' err' : ''}`; t.textContent = msg; document.body.appendChild(t);
    setTimeout(() => t.remove(), err ? 6000 : 3000);
  }
  /** Shows API errors; 402 entitlement errors get an upgrade action. */
  function fail(e) {
    if (e.status === 402 && window.UI.onUpgrade) { window.UI.onUpgrade(e); return; }
    toast(e.message || String(e), true);
  }

  function modal(title, html, onMount) {
    const m = document.createElement('div'); m.className = 'modal';
    m.innerHTML = `<div class="card"><div class="row"><h3 style="margin:0">${esc(title)}</h3><button class="btn ghost sm right" data-x>✕</button></div><div style="margin-top:14px" data-b>${html}</div></div>`;
    document.body.appendChild(m);
    const close = () => m.remove();
    m.querySelector('[data-x]').onclick = close;
    m.addEventListener('click', (e) => { if (e.target === m) close(); });
    onMount?.(m.querySelector('[data-b]'), close);
    return close;
  }

  /** fields: [{ name, label, type: text|email|number|textarea|select|checkbox|json|color, options:[[v,l]], value, required, help }] */
  function fieldHtml(f) {
    const v = f.value ?? '';
    const req = f.required ? 'required' : '';
    let input;
    if (f.type === 'textarea' || f.type === 'json') input = `<textarea name="${f.name}" rows="${f.rows || 4}" ${req}>${esc(f.type === 'json' && typeof v !== 'string' ? JSON.stringify(v, null, 2) : v)}</textarea>`;
    else if (f.type === 'select') input = `<select name="${f.name}" ${req}>${f.options.map(([ov, ol]) => `<option value="${esc(ov)}" ${String(ov) === String(v) ? 'selected' : ''}>${esc(ol)}</option>`).join('')}</select>`;
    else if (f.type === 'checkbox') return `<label class="inline"><input type="checkbox" name="${f.name}" ${v ? 'checked' : ''}> ${esc(f.label)}</label>`;
    else input = `<input name="${f.name}" type="${f.type || 'text'}" value="${esc(v)}" ${req} ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.step ? `step="${f.step}"` : ''} placeholder="${esc(f.placeholder || '')}">`;
    return `<label>${esc(f.label)}${input}${f.help ? `<span class="muted small" style="font-weight:400">${esc(f.help)}</span>` : ''}</label>`;
  }
  function readForm(form, fields) {
    const out = {};
    for (const f of fields) {
      const el = form.elements[f.name]; if (!el) continue;
      if (f.type === 'checkbox') out[f.name] = el.checked;
      else if (f.type === 'number') { if (el.value !== '') out[f.name] = Number(el.value); else if (f.nullable) out[f.name] = null; }
      else if (f.type === 'json') { try { out[f.name] = el.value.trim() ? JSON.parse(el.value) : undefined; } catch { throw new Error(`${f.label}: invalid JSON`); } }
      else if (el.value !== '' || f.allowEmpty) out[f.name] = el.value;
      else if (f.nullable) out[f.name] = null;
    }
    return out;
  }
  function formModal(title, fields, onSubmit, submitLabel = 'Save') {
    modal(title, `<form>${fields.map(fieldHtml).join('')}<div class="row"><button class="btn">${esc(submitLabel)}</button></div></form>`, (body, close) => {
      const form = body.querySelector('form');
      form.onsubmit = async (e) => {
        e.preventDefault(); const b = form.querySelector('button'); b.disabled = true;
        try { await onSubmit(readForm(form, fields)); close(); } catch (x) { fail(x); } finally { b.disabled = false; }
      };
    });
  }

  function table(cols, rows, { onClick, empty = 'Nothing here yet.' } = {}) {
    if (!rows.length) return `<div class="card muted">${esc(empty)}</div>`;
    const id = `t${Math.random().toString(36).slice(2)}`;
    setTimeout(() => {
      if (!onClick) return;
      document.querySelectorAll(`#${id} tr[data-i]`).forEach((tr) => { tr.onclick = (e) => { if (!e.target.closest('button,a,input,select')) onClick(rows[tr.dataset.i]); }; });
    });
    return `<div class="card" style="padding:0;overflow-x:auto"><table class="t" id="${id}"><tr>${cols.map((c) => `<th>${esc(c[0])}</th>`).join('')}</tr>${rows.map((r, i) => `<tr data-i="${i}" ${onClick ? 'class="click"' : ''}>${cols.map((c) => `<td data-label="${esc(c[0])}">${typeof c[1] === 'function' ? c[1](r) : esc(r[c[1]])}</td>`).join('')}</tr>`).join('')}</table></div>`;
  }

  const money = (minor, cur = 'USD') => `${cur} ${(Number(minor || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const num = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString());
  const date = (s) => (s ? new Date(s).toLocaleDateString() : '—');
  const dt = (s) => (s ? new Date(s).toLocaleString() : '—');
  const ago = (s) => { if (!s) return ''; const d = (Date.now() - new Date(s)) / 1000; return d < 60 ? 'just now' : d < 3600 ? `${Math.floor(d / 60)}m` : d < 86400 ? `${Math.floor(d / 3600)}h` : `${Math.floor(d / 86400)}d`; };
  const tag = (s, kind) => `<span class="tag ${kind || ({ active: 'ok', subscription_active: 'ok', paid: 'ok', succeeded: 'ok', open: 'info', trialing: 'info', trial_active: 'info', past_due: 'warn', grace: 'warn', grace_period: 'warn', payment_overdue: 'warn', pending: 'warn', suspended: 'bad', failed: 'bad', cancelled: 'bad', expired: 'bad', refunded: 'warn', closed: '', approved: 'ok', rejected: 'bad' }[s] ?? '')}">${esc(String(s ?? '').replace(/_/g, ' '))}</span>`;
  const stat = (label, value, sub) => `<div class="stat"><span>${esc(label)}</span><b>${value}</b>${sub ? `<span>${sub}</span>` : ''}</div>`;
  function meter(used, limit) {
    if (limit === null || limit === undefined) return `<span class="muted small">${num(used)} used · unlimited</span>`;
    const p = limit ? Math.min(100, Math.round((used / limit) * 100)) : 100;
    return `<div class="meter"><i class="${p >= 100 ? 'b' : p >= 75 ? 'w' : ''}" style="width:${p}%"></i></div><span class="muted small">${num(used)} / ${num(limit)} (${p}%)</span>`;
  }

  // ------------------------------------------------------------------ charts (single-series, inline SVG, hover tooltip + table view)
  let tipEl;
  function tip(e, html) {
    if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'tip'; document.body.appendChild(tipEl); }
    if (!html) { tipEl.style.display = 'none'; return; }
    tipEl.innerHTML = html; tipEl.style.display = 'block';
    tipEl.style.left = `${Math.min(e.clientX + 12, innerWidth - tipEl.offsetWidth - 8)}px`; tipEl.style.top = `${e.clientY - 34}px`;
  }
  const niceMax = (v) => { if (v <= 0) return 1; const p = 10 ** Math.floor(Math.log10(v)); const n = v / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; };
  function tableView(points, fmt, labelHead, valueHead) {
    return `<details class="small"><summary class="muted">Show data table</summary><table class="t"><tr><th>${esc(labelHead)}</th><th>${esc(valueHead)}</th></tr>${points.map((p) => `<tr><td>${esc(p.label)}</td><td>${esc(fmt(p.value))}</td></tr>`).join('')}</table></details>`;
  }
  /**
   * Vertical bar (default) or line chart over time. points: [{ label, value }]
   * kind: 'bar' | 'line'. One series, one hue (--s1); title names it, so no legend.
   */
  function timeChart(points, { kind = 'bar', fmt = num, color = 'var(--s1)', height = 220, labelHead = 'Period', valueHead = 'Value', values = false, highlight = -1, muted = null } = {}) {
    // values: write each bar's number above it (then the scale numbers are left out). highlight: index of the bar drawn in full colour (others use `muted`).
    const id = `c${Math.random().toString(36).slice(2)}`;
    const W = 720; const H = height; const L = values ? 10 : 56; const R = 10; const T = values ? 24 : 10; const B = 26;
    const max = niceMax(Math.max(0, ...points.map((p) => p.value)));
    const n = Math.max(points.length, 1); const step = (W - L - R) / n;
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const grid = values ? `<line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="var(--line-2)"/>`
      : [0, 0.5, 1].map((f) => `<line x1="${L}" x2="${W - R}" y1="${y(max * f)}" y2="${y(max * f)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(max * f) + 4}" text-anchor="end">${esc(fmt(max * f))}</text>`).join('');
    const every = Math.ceil(n / 8);
    const xl = points.map((p, i) => (i % every === 0 ? `<text class="${i === highlight ? 'hl' : ''}" x="${L + step * i + step / 2}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>` : '')).join('');
    let marks = '';
    if (kind === 'bar') {
      const bw = Math.max(2, Math.min(40, step - 2)); // 2px surface gap between bars
      marks = points.map((p, i) => {
        const x = L + step * i + (step - bw) / 2; const top = y(p.value); const h = Math.max(0, H - B - top); const r = Math.min(4, bw / 2, h);
        const fill = highlight >= 0 && i !== highlight && muted ? muted : color;
        const label = values ? `<text class="val${i === highlight ? ' hl' : ''}" x="${x + bw / 2}" y="${(h > 0 ? top : H - B) - 7}" text-anchor="middle">${esc(fmt(p.value))}</text>` : '';
        return (h > 0 ? `<path d="M${x},${H - B} V${top + r} q0,-${r} ${r},-${r} H${x + bw - r} q${r},0 ${r},${r} V${H - B} Z" fill="${fill}"/>` : '') + label;
      }).join('');
    } else {
      const pts = points.map((p, i) => `${L + step * i + step / 2},${y(p.value)}`).join(' ');
      marks = (points.length ? `<defs><linearGradient id="${id}-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity=".24"/><stop offset="100%" stop-color="${color}" stop-opacity=".02"/></linearGradient></defs><polygon points="${L + step / 2},${H - B} ${pts} ${L + step * (n - 1) + step / 2},${H - B}" fill="url(#${id}-fill)"/>` : '') + `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"/>` +
        (points.length ? `<circle cx="${L + step * (n - 1) + step / 2}" cy="${y(points[n - 1].value)}" r="4" fill="${color}" stroke="var(--surface)" stroke-width="2"/>` : '');
    }
    const hits = points.map((p, i) => `<rect data-i="${i}" x="${L + step * i}" y="${T}" width="${step}" height="${H - T - B}" fill="transparent"/>`).join('');
    setTimeout(() => {
      const svg = document.getElementById(id); if (!svg) return;
      const cross = svg.querySelector('.x');
      svg.querySelectorAll('rect[data-i]').forEach((rc) => {
        rc.onmousemove = (e) => { const p = points[rc.dataset.i]; tip(e, `<b>${esc(fmt(p.value))}</b> · ${esc(p.label)}`); if (cross) { const cx = L + step * Number(rc.dataset.i) + step / 2; cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.display = ''; } };
        rc.onmouseleave = () => { tip(null); if (cross) cross.style.display = 'none'; };
      });
    });
    return `<svg id="${id}" class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(valueHead)} by ${esc(labelHead)}">${grid}${xl}${marks}${kind === 'line' ? `<line class="x" y1="${T}" y2="${H - B}" stroke="var(--muted)" stroke-dasharray="3 3" style="display:none"/>` : ''}${hits}</svg>${tableView(points, fmt, labelHead, valueHead)}`;
  }
  /** Horizontal ranked bars for categorical breakdowns (plan, country, provider). Direct value labels. */
  function hbars(points, { fmt = num, color = 'var(--s1)', labelHead = 'Category', valueHead = 'Value' } = {}) {
    if (!points.length) return '<p class="muted">No data for this period.</p>';
    const sorted = [...points].sort((a, b) => b.value - a.value).slice(0, 10);
    const max = Math.max(...sorted.map((p) => p.value), 1);
    const W = 520; const rowH = 26; const L = 110; const H = sorted.length * rowH + 4;
    const id = `h${Math.random().toString(36).slice(2)}`;
    const rows = sorted.map((p, i) => {
      const w = Math.max(0, (W - L - 90) * (p.value / max)); const y = i * rowH + 4; const r = Math.min(4, w / 2);
      return `<text x="${L - 8}" y="${y + 14}" text-anchor="end">${esc(p.label)}</text>${w > 0 ? `<path d="M${L},${y} H${L + w - r} q${r},0 ${r},${r} V${y + 18 - r} q0,${r} -${r},${r} H${L} Z" fill="${color}"/>` : ''}<text x="${L + w + 6}" y="${y + 14}">${esc(fmt(p.value))}</text><rect data-i="${i}" x="0" y="${y - 2}" width="${W}" height="${rowH}" fill="transparent"/>`;
    }).join('');
    setTimeout(() => document.querySelectorAll(`#${id} rect[data-i]`).forEach((rc) => { const p = sorted[rc.dataset.i]; rc.onmousemove = (e) => tip(e, `<b>${esc(p.label)}</b>: ${esc(fmt(p.value))}`); rc.onmouseleave = () => tip(null); }));
    return `<svg id="${id}" class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(valueHead)} by ${esc(labelHead)}">${rows}</svg>${tableView(sorted, fmt, labelHead, valueHead)}`;
  }

  window.UI = { esc, ic, api, ApiError, toast, fail, modal, formModal, fieldHtml, readForm, table, money, num, date, dt, ago, tag, stat, meter, timeChart, hbars, onUpgrade: null };
})();
