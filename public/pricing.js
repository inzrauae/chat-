(async function () {
  const { plans, features, addons } = await (await fetch('/api/public/plans')).json();
  const { currencies } = await (await fetch('/api/public/config')).json();
  const st = { cur: (navigator.language || '').endsWith('LK') ? 'LKR' : 'USD', int: 'month' };
  const cur = document.getElementById('cur');
  cur.innerHTML = currencies.map((c) => `<option ${c === st.cur ? 'selected' : ''}>${c}</option>`).join('');
  cur.onchange = () => { st.cur = cur.value; draw(); };
  document.querySelectorAll('.seg button').forEach((b) => b.onclick = () => { document.querySelectorAll('.seg button').forEach((x) => x.classList.remove('on')); b.classList.add('on'); st.int = b.dataset.i; draw(); });
  const money = (m) => (m / 100).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const price = (p) => p.prices.find((x) => x.currency === st.cur && x.interval === st.int);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function draw() {
    document.getElementById('plans').innerHTML = plans.map((p) => {
      const pr = price(p);
      const amount = p.is_free ? `${st.cur} 0` : p.contact_sales ? 'Custom' : pr ? `${st.cur} ${money(st.int === 'year' ? pr.amount / 12 : pr.amount)}<small>/mo${st.int === 'year' ? ', billed yearly' : ''}</small>` : '—';
      const cta = p.contact_sales ? '<a class="btn ghost" href="/contact">Contact sales</a>' : `<a class="btn${p.code === 'professional' ? '' : ' ghost'}" href="/signup?plan=${p.code}">${p.is_free ? 'Start free' : `Start ${p.trial_days}-day trial`}</a>`;
      return `<div class="plan ${p.code === 'professional' ? 'pop' : ''}"><h3>${esc(p.name)}</h3><p class="muted small">${esc(p.description || '')}</p><div class="price">${amount}</div><ul>${p.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>${cta}</div>`;
    }).join('');
    const cp = document.getElementById('cp');
    const sel = cp.value;
    cp.innerHTML = plans.filter((p) => !p.is_free && !p.contact_sales).map((p) => `<option value="${p.code}">${esc(p.name)}</option>`).join('');
    if (sel) cp.value = sel;
    calc();
    const lim = (v) => (v === null || v === undefined ? 'Unlimited' : v === 0 ? '—' : Number(v).toLocaleString());
    const rows = [['Websites', 'max_websites'], ['Businesses', 'max_businesses'], ['Agents', 'max_agents'], ['Concurrent visitors', 'max_concurrent_visitors'], ['Conversations / month', 'monthly_conversations'], ['Chat history (days)', 'history_retention_days'], ['Proactive campaigns', 'max_campaigns'], ['API calls / month', 'monthly_api_calls'], ['AI conversations / month', 'monthly_ai_conversations']];
    document.getElementById('cmp').innerHTML = `<tr><th></th>${plans.map((p) => `<th>${esc(p.name)}</th>`).join('')}</tr>` +
      rows.map(([l, k]) => `<tr><td>${l}</td>${plans.map((p) => `<td class="c">${lim(p.limits[k])}</td>`).join('')}</tr>`).join('') +
      Object.entries(features).map(([k, l]) => `<tr><td>${esc(l)}</td>${plans.map((p) => `<td class="c">${p.features.includes(k) ? '✓' : ''}</td>`).join('')}</tr>`).join('');
  }
  function calc() {
    const p = plans.find((x) => x.code === document.getElementById('cp').value); if (!p) return;
    const pr = price(p); if (!pr) { document.getElementById('ct').textContent = 'Not available'; return; }
    const ad = (code) => (addons.find((a) => a.code === code)?.prices[st.cur] || 0);
    const mult = st.int === 'year' ? 10 : 1;
    const total = pr.amount + (Number(document.getElementById('ca').value) * ad('extra_agent') + Number(document.getElementById('cw').value) * ad('extra_website')) * mult + Number(document.getElementById('cai').value) * ad('ai_credits_1000');
    document.getElementById('ct').textContent = `${st.cur} ${money(total)} / ${st.int === 'year' ? 'year' : 'month'}`;
  }
  ['cp', 'ca', 'cw', 'cai'].forEach((id) => document.getElementById(id).addEventListener('input', calc));
  draw();
})();
