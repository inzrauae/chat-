/* Shared UI helpers for the customer dashboard and the platform admin (no build step). */
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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
    return `<div class="card" style="padding:0;overflow-x:auto"><table class="t" id="${id}"><tr>${cols.map((c) => `<th>${esc(c[0])}</th>`).join('')}</tr>${rows.map((r, i) => `<tr data-i="${i}" ${onClick ? 'class="click"' : ''}>${cols.map((c) => `<td>${typeof c[1] === 'function' ? c[1](r) : esc(r[c[1]])}</td>`).join('')}</tr>`).join('')}</table></div>`;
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
  function timeChart(points, { kind = 'bar', fmt = num, color = 'var(--s1)', height = 220, labelHead = 'Period', valueHead = 'Value' } = {}) {
    const id = `c${Math.random().toString(36).slice(2)}`;
    const W = 720; const H = height; const L = 56; const R = 10; const T = 10; const B = 26;
    const max = niceMax(Math.max(0, ...points.map((p) => p.value)));
    const n = Math.max(points.length, 1); const step = (W - L - R) / n;
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const grid = [0, 0.5, 1].map((f) => `<line x1="${L}" x2="${W - R}" y1="${y(max * f)}" y2="${y(max * f)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(max * f) + 4}" text-anchor="end">${esc(fmt(max * f))}</text>`).join('');
    const every = Math.ceil(n / 8);
    const xl = points.map((p, i) => (i % every === 0 ? `<text x="${L + step * i + step / 2}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>` : '')).join('');
    let marks = '';
    if (kind === 'bar') {
      const bw = Math.max(2, Math.min(40, step - 2)); // 2px surface gap between bars
      marks = points.map((p, i) => {
        const x = L + step * i + (step - bw) / 2; const top = y(p.value); const h = Math.max(0, H - B - top); const r = Math.min(4, bw / 2, h);
        return h > 0 ? `<path d="M${x},${H - B} V${top + r} q0,-${r} ${r},-${r} H${x + bw - r} q${r},0 ${r},${r} V${H - B} Z" fill="${color}"/>` : '';
      }).join('');
    } else {
      const pts = points.map((p, i) => `${L + step * i + step / 2},${y(p.value)}`).join(' ');
      marks = `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>` +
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

  window.UI = { esc, api, ApiError, toast, fail, modal, formModal, fieldHtml, readForm, table, money, num, date, dt, ago, tag, stat, meter, timeChart, hbars, onUpgrade: null };
})();
