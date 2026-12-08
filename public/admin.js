/* Application 3 — Platform Super Admin. */
(function () {
  const { esc, api, toast, fail, modal, formModal, table, money, num, date, dt, tag, stat, timeChart, hbars } = UI;
  const root = document.getElementById('root');
  const A = (p) => `/api/admin${p}`;
  let me = null; let view = 'overview';

  const NAV = [['Business', [['overview', '📊 Revenue & SaaS metrics'], ['organizations', '🏢 Customer organisations'], ['payments', '💳 Payments & invoices'], ['expenses', '🧾 Expenses & margin']]],
    ['Catalogue', [['plans', '📦 Plans & features'], ['addons', '➕ Add-ons'], ['coupons', '🏷️ Coupons']]],
    ['Operations', [['resources', '📈 Resource usage'], ['servers', '🖥️ Server monitoring'], ['tickets', '🛟 Customer support'], ['content', '📝 Website content'], ['status', '🚦 Status page'], ['leads', '📨 Sales leads']]],
    ['Partners', [['affiliates', '🤝 Affiliates']]],
    ['System', [['users', '🔐 Staff & security'], ['settings', '⚙️ Configuration'], ['audit', '📜 Audit logs']]]];

  function shell(html) {
    root.innerHTML = `<div class="shell"><aside class="side"><div class="brand"><i></i>Platform Admin</div>${NAV.map(([h, items]) => `<h6>${h}</h6>${items.map(([k, l]) => `<a href="#/${k}" class="${view === k ? 'on' : ''}">${l}</a>`).join('')}`).join('')}
<h6>Links</h6><a href="/app">Customer dashboard</a><a href="/" target="_blank">Marketing site</a></aside><div class="main"><div class="top"><b>${esc(me.name)}</b> ${tag(me.platform_role, 'info')}<div class="sp" style="flex:1"></div><a href="#" id="lo">Log out</a></div><div class="content">${html}</div></div></div>`;
    document.getElementById('lo').onclick = async (e) => { e.preventDefault(); await api('/api/auth/logout', { method: 'POST' }); location.href = '/login'; };
  }
  const V = {};
  function route() {
    const [v = 'overview', p] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
    view = V[v] ? v : 'overview';
    Promise.resolve(V[view](p)).catch((e) => { shell(`<div class="card">${esc(e.message)}</div>`); });
  }

  // ------------------------------------------------------------------ revenue analytics
  V.overview = async () => {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const g = q.get('g') || 'day';
    const span = { day: 30, week: 120, month: 365, year: 365 * 4 }[g];
    const from = q.get('from') || new Date(Date.now() - span * 86400000).toISOString().slice(0, 10);
    const to = q.get('to') || new Date().toISOString().slice(0, 10);
    const m = await api(A(`/metrics?granularity=${g}&from=${from}&to=${to}T23:59:59Z`));
    const usd = (c) => money(c, 'USD');
    const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
    const label = (p) => (g === 'day' || g === 'week' ? p.slice(5) : p);
    shell(`<div class="row"><h1>Revenue & SaaS metrics</h1><form class="right row" id="flt"><div class="row">${['day', 'week', 'month', 'year'].map((x) => `<a class="btn sm ${x === g ? '' : 'ghost'}" href="#/overview?g=${x}">${x[0].toUpperCase() + x.slice(1)}</a>`).join('')}</div>
<input type="date" name="from" value="${from}" style="width:auto"><input type="date" name="to" value="${to}" style="width:auto"><button class="btn ghost sm">Apply</button></form></div>
<p class="muted small">Commercial accounts only — internal and demonstration organisations are excluded. Amounts normalised to USD using the configured exchange rates.</p>
<div class="grid g4">${stat('MRR', usd(m.mrr_usd))}${stat('ARR', usd(m.arr_usd))}${stat('Revenue (period)', usd(m.total_revenue_usd), `gross ${usd(m.gross_revenue_usd)} · refunds ${usd(m.refunds_usd)}`)}${stat('Gross margin', pct(m.gross_margin_pct), `expenses ${usd(m.expenses_usd.total)}`)}</div>
<div class="grid g4" style="margin-top:12px">${stat('Active subscriptions', num(m.active_subscriptions), `${num(m.paying_customers)} paying`)}${stat('New subscriptions', num(m.new_subscriptions))}${stat('Cancelled / expired', `${num(m.cancelled_subscriptions)} / ${num(m.expired_subscriptions)}`)}${stat('Free trials', num(m.trial_customers), `${num(m.trials_started)} started all-time`)}</div>
<div class="grid g4" style="margin-top:12px">${stat('Free → paid', pct(m.free_to_paid_conversion_pct))}${stat('Trial → paid', pct(m.trial_to_paid_conversion_pct))}${stat('Customer churn', pct(m.customer_churn_pct))}${stat('Revenue churn', pct(m.revenue_churn_pct))}</div>
<div class="grid g4" style="margin-top:12px">${stat('ARPA (monthly)', usd(m.arpa_usd))}${stat('Est. lifetime value', m.ltv_usd === null ? '—' : usd(m.ltv_usd), m.ltv_usd === null ? 'no churn observed yet' : 'ARPA ÷ monthly churn')}${stat('Failed payments', num(m.failed_payments.count), usd(m.failed_payments.amount_usd))}${stat('Outstanding', usd(m.outstanding_usd), `${m.outstanding_invoices} open invoices`)}</div>
<div class="card" style="margin-top:16px"><h3>Revenue per ${g}</h3>${timeChart(m.series.map((s) => ({ label: label(s.period), value: s.revenue_usd })), { fmt: (v) => usd(v), labelHead: 'Period', valueHead: 'Revenue (USD)' })}</div>
<div class="grid g2"><div class="card"><h3>New subscriptions per ${g}</h3>${timeChart(m.series.map((s) => ({ label: label(s.period), value: s.new_subscriptions })), { labelHead: 'Period', valueHead: 'New subscriptions' })}</div>
<div class="card"><h3>Net MRR movement per ${g}</h3>${timeChart(m.series.map((s) => ({ label: label(s.period), value: s.mrr_change_usd })), { kind: 'line', fmt: (v) => usd(v), labelHead: 'Period', valueHead: 'Net MRR change (USD)' })}<p class="muted small">Sum of upgrades, new and expansion MRR minus churn and downgrades.</p></div></div>
<div class="grid g3"><div class="card"><h3>MRR by plan</h3>${hbars(m.revenue_by_plan.map((p) => ({ label: p.plan, value: p.mrr_usd })), { fmt: usd, labelHead: 'Plan', valueHead: 'MRR (USD)' })}</div>
<div class="card"><h3>Revenue by country</h3>${hbars(Object.entries(m.revenue_by_country).map(([k, v]) => ({ label: k, value: v })), { fmt: usd, labelHead: 'Country', valueHead: 'Revenue (USD)' })}</div>
<div class="card"><h3>Revenue by provider</h3>${hbars(Object.entries(m.revenue_by_provider).map(([k, v]) => ({ label: k, value: v })), { fmt: usd, labelHead: 'Provider', valueHead: 'Revenue (USD)' })}</div></div>
<div class="card"><h3>Expenditure (period)</h3><div class="grid g4">${stat('Infrastructure', usd(m.expenses_usd.infrastructure))}${stat('AI providers', usd(m.expenses_usd.ai))}${stat('WhatsApp', usd(m.expenses_usd.whatsapp))}${stat('Email & other', usd(m.expenses_usd.email + m.expenses_usd.other))}</div><p><a href="#/expenses">Record expenses →</a></p></div>`);
    document.getElementById('flt').onsubmit = (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); location.hash = `#/overview?g=${g}&from=${f.from}&to=${f.to}`; };
  };

  // ------------------------------------------------------------------ organisations
  V.organizations = async (id) => {
    if (id) return orgDetail(id);
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const d = await api(A(`/organizations?${q}`));
    shell(`<h1>Customer organisations</h1><form class="row card" id="f"><input name="q" placeholder="Name, slug or owner email" value="${esc(q.get('q') || '')}" style="flex:1"><select name="status" style="width:auto"><option value="">All statuses</option>${d.lifecycle_statuses.map((s) => `<option ${q.get('status') === s ? 'selected' : ''}>${s}</option>`).join('')}</select><input name="plan" placeholder="plan code" value="${esc(q.get('plan') || '')}" style="width:140px"><button class="btn">Filter</button></form>
${table([['Organisation', (o) => `<b>${esc(o.name)}</b><br><span class="muted small">${esc(o.slug)}</span>`], ['Owner', 'owner_email'], ['Plan', (o) => `${esc(o.plan_name || '—')} ${o.subscription_status ? tag(o.subscription_status) : ''}`], ['Lifecycle', (o) => tag(o.lifecycle_status)],
      ['Flags', (o) => [o.is_internal && tag('internal', 'info'), o.is_demo && tag('demo'), o.is_agency && tag('agency', 'info'), o.parent_org_id && tag('client')].filter(Boolean).join(' ')], ['Country', 'country'], ['Created', (o) => date(o.created_at)]], d.organizations, { onClick: (o) => location.hash = `#/organizations/${o.id}` })}`);
    document.getElementById('f').onsubmit = (e) => { e.preventDefault(); const p = new URLSearchParams(Object.entries(Object.fromEntries(new FormData(e.target))).filter(([, v]) => v)); location.hash = `#/organizations?${p}`; };
  };
  async function orgDetail(id) {
    const d = await api(A(`/organizations/${id}`)); const o = d.organization; const e = d.entitlements;
    const plans = (await api(A('/plans'))).plans;
    shell(`<a href="#/organizations">← Organisations</a><div class="row"><h1>${esc(o.name)}</h1>${tag(o.lifecycle_status)} ${o.is_internal ? tag('internal', 'info') : ''} ${o.is_demo ? tag('demo') : ''} ${o.is_agency ? tag('agency', 'info') : ''}</div>
<div class="grid g4">${stat('Plan', esc(e.plan?.name || '—'), e.subscription ? tag(e.subscription.status) : '')}${stat('Websites', d.websites.length)}${stat('Members', d.members.length)}${stat('Live visitors', d.live_visitors)}</div>
<div class="row" style="margin:14px 0"><button class="btn" id="assign">Assign / change plan</button><button class="btn ghost" id="inv">Issue invoice</button><button class="btn ghost" id="flags">Flags & reseller</button><button class="btn ghost" id="life">Change lifecycle</button></div>
<div class="grid g2"><div class="card"><h3>Effective limits</h3><table class="t">${Object.entries(e.limits).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v === null ? 'unlimited' : num(v)}</td><td class="muted">${d.usage[k] !== undefined ? `used ${num(d.usage[k])}` : ''}</td></tr>`).join('')}</table></div>
<div><div class="card"><h3>Features</h3>${e.features.map((f) => tag(f)).join(' ')}</div>
<div class="card"><h3>Members</h3>${table([['Name', 'name'], ['Email', 'email'], ['Role', 'role']], d.members)}</div>
<div class="card"><h3>Websites</h3>${table([['Name', 'name'], ['URL', 'url'], ['Installed', (w) => (w.installed_at ? '✓' : '—')], ['Last seen', (w) => dt(w.last_seen_at)]], d.websites)}</div>
${d.clients.length ? `<div class="card"><h3>Agency clients</h3>${table([['Name', 'name'], ['Status', (c) => tag(c.lifecycle_status)]], d.clients, { onClick: (c) => location.hash = `#/organizations/${c.id}` })}</div>` : ''}</div></div>
<div class="card"><h3>Subscriptions</h3>${table([['Plan', 'plan_code'], ['Status', (s) => tag(s.status)], ['Current', (s) => (s.is_current ? '✓' : '')], ['Amount', (s) => money(s.custom_amount ?? s.unit_amount, s.currency)], ['Interval', 'interval'], ['Period end', (s) => date(s.current_period_end)], ['Contract', 'contract_ref']], d.subscriptions)}</div>
<div class="grid g2"><div class="card"><h3>Invoices</h3>${table([['Number', 'number'], ['Total', (i) => money(i.total, i.currency)], ['Status', (i) => tag(i.status)], ['Date', (i) => date(i.created_at)]], d.invoices)}</div>
<div class="card"><h3>Subscription events</h3>${table([['When', (x) => dt(x.occurred_at)], ['Type', 'type'], ['Plan', 'plan_code'], ['MRR', (x) => `${money(x.mrr_before_usd)} → ${money(x.mrr_after_usd)}`]], d.events)}</div></div>`);
    document.getElementById('assign').onclick = () => formModal('Assign plan', [{ name: 'plan_code', label: 'Plan', type: 'select', options: plans.map((p) => [p.code, `${p.name}${p.is_internal ? ' (internal — super admin only)' : ''}${!p.is_active ? ' (inactive)' : ''}`]) },
      { name: 'interval', label: 'Interval', type: 'select', options: [['month', 'Monthly'], ['year', 'Annual'], ['lifetime', 'Lifetime']] }, { name: 'currency', label: 'Currency', type: 'select', options: [['USD', 'USD'], ['LKR', 'LKR']] },
      { name: 'custom_amount', label: 'Negotiated amount per interval (minor units, optional)', type: 'number' }, { name: 'contract_ref', label: 'Contract reference (enterprise)' }, { name: 'period_days', label: 'Custom period length in days (optional)', type: 'number' },
      { name: 'custom_limits', label: 'Custom limits (JSON, optional)', type: 'json', value: '', help: 'e.g. {"max_websites": 40, "max_agents": 120}' }, { name: 'custom_features', label: 'Extra features (JSON array, optional)', type: 'json', value: '' }],
    (b) => api(A(`/organizations/${id}/subscription`), { method: 'POST', body: b }).then(() => { toast('Plan assigned'); orgDetail(id); }));
    document.getElementById('inv').onclick = () => formModal('Issue invoice', [{ name: 'description', label: 'Description', required: true }, { name: 'amount', label: 'Amount (minor units, e.g. 10000 = 100.00)', type: 'number', required: true }, { name: 'currency', label: 'Currency', type: 'select', options: [['USD', 'USD'], ['LKR', 'LKR']] }, { name: 'due_days', label: 'Due in days', type: 'number', value: 14 }],
      (b) => api(A(`/organizations/${id}/invoices`), { method: 'POST', body: b }).then(() => orgDetail(id)));
    document.getElementById('flags').onclick = () => formModal('Flags & reseller permissions', [{ name: 'is_demo', label: 'Demonstration account (excluded from revenue)', type: 'checkbox', value: o.is_demo }, { name: 'is_internal', label: 'Internal account (super admin only)', type: 'checkbox', value: o.is_internal }, { name: 'is_agency', label: 'Agency / reseller', type: 'checkbox', value: o.is_agency },
      { name: 'reseller_settings', label: 'Reseller settings (JSON)', type: 'json', value: o.reseller_settings || { enabled: true, max_clients: null, allowed_plan_codes: [] } }],
    (b) => { if (me.platform_role !== 'super_admin') delete b.is_internal; return api(A(`/organizations/${id}`), { method: 'PATCH', body: b }).then(() => orgDetail(id)); });
    document.getElementById('life').onclick = () => formModal('Change lifecycle status', [{ name: 'lifecycle_status', label: 'Status', type: 'select', value: o.lifecycle_status, options: ['onboarding', 'trial_active', 'subscription_active', 'payment_overdue', 'grace_period', 'suspended', 'cancelled', 'expired', 'scheduled_for_deletion'].map((s) => [s, s]) }],
      (b) => api(A(`/organizations/${id}`), { method: 'PATCH', body: b }).then(() => orgDetail(id)));
  }

  // ------------------------------------------------------------------ plans (dynamic entitlement engine)
  V.plans = async () => {
    const { plans, features, limits } = await api(A('/plans'));
    shell(`<div class="row"><h1>Plans & features</h1><button class="btn right" id="add">New plan</button></div><p class="muted">Every limit and feature is data — controllers only ask the entitlement engine. Changes apply to all subscribers on the plan immediately (enterprise overrides still win).</p>
${table([['Plan', (p) => `<b>${esc(p.name)}</b> <span class="muted small">${esc(p.code)}</span>`], ['Prices', (p) => p.prices.map((x) => `${money(x.amount, x.currency)}/${x.interval}`).join('<br>') || '—'], ['Subscribers', 'subscribers'],
      ['Flags', (p) => [p.is_active ? tag('active') : tag('inactive', 'bad'), p.is_public ? tag('public', 'info') : tag('private'), p.is_internal && tag('internal', 'info'), p.is_free && tag('free'), p.contact_sales && tag('sales')].filter(Boolean).join(' ')],
      ['', (p) => `<button class="btn ghost sm" data-e="${p.id}">Edit</button> <button class="btn ghost sm" data-dup="${p.id}">Duplicate</button> <button class="btn ghost sm" data-tg="${p.id}">${p.is_active ? 'Deactivate' : 'Activate'}</button>`]], plans)}`);
    const editor = (p = {}) => {
      modal(p.id ? `Edit plan — ${p.name}` : 'New plan', `<form id="pf"><div class="grid g2">${[{ name: 'code', label: 'Code', value: p.code, required: true }, { name: 'name', label: 'Name', value: p.name, required: true }].map(UI.fieldHtml).join('')}</div>
${UI.fieldHtml({ name: 'description', label: 'Description', type: 'textarea', rows: 2, value: p.description })}
<div class="grid g2">${UI.fieldHtml({ name: 'pricing_model', label: 'Pricing model', type: 'select', value: p.pricing_model || 'flat', options: [['flat', 'Organisation-based (flat)'], ['per_agent', 'Per agent']] })}${UI.fieldHtml({ name: 'trial_days', label: 'Trial days', type: 'number', value: p.trial_days ?? 14 })}</div>
<div class="row">${['is_active', 'is_public', 'is_free', 'contact_sales', 'is_internal'].map((k) => UI.fieldHtml({ name: k, label: k.replace('is_', '').replace('_', ' '), type: 'checkbox', value: p[k] ?? (k === 'is_active' || k === 'is_public') })).join('')}</div>
<h3>Prices (minor units, e.g. 4900 = 49.00)</h3><div class="grid g4">${['USD', 'LKR'].flatMap((c) => ['month', 'year', 'lifetime'].map((i) => UI.fieldHtml({ name: `price_${c}_${i}`, label: `${c} / ${i}`, type: 'number', value: p.prices?.find((x) => x.currency === c && x.interval === i)?.amount ?? '' }))).join('')}</div>
<h3>Limits (empty = unlimited)</h3><div class="grid g3">${Object.entries(limits).map(([k, l]) => UI.fieldHtml({ name: `lim_${k}`, label: l.label, type: 'number', value: p.limits?.[k] ?? '' })).join('')}</div>
<h3>Features</h3><div class="grid g3">${Object.entries(features).map(([k, l]) => UI.fieldHtml({ name: `feat_${k}`, label: l, type: 'checkbox', value: p.features?.includes(k) })).join('')}</div>
${UI.fieldHtml({ name: 'highlights', label: 'Marketing bullet points (one per line)', type: 'textarea', value: (p.highlights || []).join('\n') })}<button class="btn">Save plan</button></form>`, (b, close) => {
        const f = b.querySelector('#pf');
        f.onsubmit = async (ev) => {
          ev.preventDefault();
          const v = (n) => f.elements[n];
          const body = { code: v('code').value, name: v('name').value, description: v('description').value, pricing_model: v('pricing_model').value, trial_days: Number(v('trial_days').value || 0),
            highlights: v('highlights').value.split('\n').map((s) => s.trim()).filter(Boolean), features: Object.keys(features).filter((k) => v(`feat_${k}`).checked),
            limits: Object.fromEntries(Object.keys(limits).map((k) => [k, v(`lim_${k}`).value === '' ? null : Number(v(`lim_${k}`).value)])), prices: [] };
          for (const k of ['is_active', 'is_public', 'is_free', 'contact_sales', 'is_internal']) body[k] = v(k).checked;
          for (const c of ['USD', 'LKR']) for (const i of ['month', 'year', 'lifetime']) { const x = v(`price_${c}_${i}`).value; if (x !== '') body.prices.push({ currency: c, interval: i, amount: Number(x) }); }
          try { await api(p.id ? A(`/plans/${p.id}`) : A('/plans'), { method: p.id ? 'PATCH' : 'POST', body }); close(); toast('Plan saved'); V.plans(); } catch (x) { fail(x); }
        };
      });
    };
    document.getElementById('add').onclick = () => editor();
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => editor(plans.find((p) => p.id === x.dataset.e)));
    document.querySelectorAll('[data-dup]').forEach((x) => x.onclick = () => api(A(`/plans/${x.dataset.dup}/duplicate`), { method: 'POST' }).then(() => V.plans()).catch(fail));
    document.querySelectorAll('[data-tg]').forEach((x) => x.onclick = () => { const p = plans.find((y) => y.id === x.dataset.tg); api(A(`/plans/${p.id}`), { method: 'PATCH', body: { is_active: !p.is_active } }).then(() => V.plans()).catch(fail); });
  };
  V.addons = async () => {
    const { addons } = await api(A('/addons'));
    shell(`<div class="row"><h1>Add-ons</h1><button class="btn right" id="add">New add-on</button></div>${table([['Code', 'code'], ['Name', 'name'], ['Kind', 'kind'], ['Prices', (a) => Object.entries(a.prices).map(([c, v]) => money(v, c)).join(', ')], ['Increments', (a) => esc(JSON.stringify(a.limit_increments))], ['', (a) => `<button class="btn ghost sm" data-e="${a.code}">Edit</button>`]], addons)}`);
    const ed = (a = {}) => formModal('Add-on', [{ name: 'code', label: 'Code', value: a.code, required: true }, { name: 'name', label: 'Name', value: a.name, required: true }, { name: 'kind', label: 'Kind', type: 'select', value: a.kind, options: [['recurring', 'Recurring (per month)'], ['one_time', 'One-time (current month)']] }, { name: 'prices', label: 'Prices per unit (JSON)', type: 'json', value: a.prices || { USD: 1000, LKR: 300000 } }, { name: 'limit_increments', label: 'Limit increments per unit (JSON)', type: 'json', value: a.limit_increments || { max_agents: 1 } }, { name: 'is_active', label: 'Active', type: 'checkbox', value: a.is_active ?? true }],
      ({ code, ...b }) => api(A(`/addons/${code}`), { method: 'PUT', body: b }).then(() => V.addons()));
    document.getElementById('add').onclick = () => ed();
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => ed(addons.find((a) => a.code === x.dataset.e)));
  };
  V.coupons = async () => {
    const { coupons } = await api(A('/coupons'));
    shell(`<div class="row"><h1>Coupons & promotions</h1><button class="btn right" id="add">New coupon</button></div>${table([['Code', 'code'], ['Discount', (c) => (c.percent_off ? `${c.percent_off}%` : money(c.amount_off, c.currency))], ['Duration', (c) => `${c.duration}${c.duration_months ? ` (${c.duration_months} mo)` : ''}`], ['Redeemed', (c) => `${c.redeemed_count}${c.max_redemptions ? ` / ${c.max_redemptions}` : ''}`], ['Valid until', (c) => date(c.valid_until)], ['Active', (c) => (c.is_active ? tag('active') : tag('inactive', 'bad'))], ['', (c) => `<button class="btn ghost sm" data-t="${c.id}" data-a="${c.is_active ? 0 : 1}">${c.is_active ? 'Disable' : 'Enable'}</button>`]], coupons)}`);
    document.getElementById('add').onclick = () => formModal('New coupon', [{ name: 'code', label: 'Code', required: true }, { name: 'percent_off', label: 'Percent off', type: 'number' }, { name: 'amount_off', label: 'Amount off (minor units)', type: 'number' }, { name: 'currency', label: 'Currency (for amount off)' }, { name: 'duration', label: 'Duration', type: 'select', options: [['once', 'Once'], ['repeating', 'Repeating'], ['forever', 'Forever']] }, { name: 'duration_months', label: 'Months (repeating)', type: 'number' }, { name: 'max_redemptions', label: 'Max redemptions', type: 'number' }, { name: 'valid_until', label: 'Valid until', type: 'date' }, { name: 'plan_codes', label: 'Limit to plan codes (JSON array, optional)', type: 'json', value: '' }, { name: 'affiliate_id', label: 'Attribute to affiliate id (optional)' }],
      (b) => api(A('/coupons'), { method: 'POST', body: b }).then(() => V.coupons()));
    document.querySelectorAll('[data-t]').forEach((x) => x.onclick = () => api(A(`/coupons/${x.dataset.t}`), { method: 'PATCH', body: { is_active: x.dataset.a === '1' } }).then(() => V.coupons()));
  };

  // ------------------------------------------------------------------ payments
  V.payments = async () => {
    const [p, i] = await Promise.all([api(A('/payments')), api(A('/invoices'))]);
    shell(`<h1>Payments & invoices</h1><div class="card"><h3>Payment providers</h3>${table([['Provider', 'label'], ['Code', 'code'], ['Enabled', (x) => (x.enabled ? tag('enabled', 'ok') : tag('not configured'))], ['Currencies', (x) => x.currencies.join(', ')]], p.providers)}</div>
<h3>Payments</h3>${table([['Date', (x) => dt(x.created_at)], ['Organisation', (x) => `${esc(x.org_name)} ${x.is_internal ? tag('internal', 'info') : ''}${x.is_demo ? tag('demo') : ''}`], ['Invoice', 'invoice_number'], ['Amount', (x) => money(x.amount, x.currency)], ['Provider', 'provider'], ['Status', (x) => tag(x.status)], ['', (x) => (['succeeded', 'partially_refunded'].includes(x.status) && x.amount > 0 ? `<button class="btn ghost sm" data-r="${x.id}">Refund</button>` : esc(x.failure_reason || ''))]], p.payments)}
<h3>Invoices</h3>${table([['Number', 'number'], ['Organisation', 'org_name'], ['Total', (x) => money(x.total, x.currency)], ['Status', (x) => tag(x.status)], ['Due', (x) => date(x.due_at)], ['Reminders', 'reminders_sent'], ['', (x) => (x.status === 'open' ? `<button class="btn ghost sm" data-m="${x.id}">Mark paid</button> <button class="btn ghost sm" data-v="${x.id}">Void</button>` : '')]], i.invoices)}`);
    document.querySelectorAll('[data-r]').forEach((x) => x.onclick = () => formModal('Refund payment', [{ name: 'amount', label: 'Amount (minor units, empty = full)', type: 'number' }], (b) => api(A(`/payments/${x.dataset.r}/refund`), { method: 'POST', body: b }).then(() => V.payments()), 'Refund'));
    document.querySelectorAll('[data-m]').forEach((x) => x.onclick = () => formModal('Record offline payment', [{ name: 'reference', label: 'Bank / transfer reference', required: true }], (b) => api(A(`/invoices/${x.dataset.m}/mark-paid`), { method: 'POST', body: b }).then(() => V.payments()), 'Mark paid'));
    document.querySelectorAll('[data-v]').forEach((x) => x.onclick = () => confirm('Void invoice?') && api(A(`/invoices/${x.dataset.v}/void`), { method: 'POST' }).then(() => V.payments()));
  };
  V.expenses = async () => {
    const { expenses } = await api(A('/expenses'));
    shell(`<div class="row"><h1>Expenses</h1><button class="btn right" id="add">Record expense</button></div><p class="muted">Used to calculate gross margin on the revenue dashboard.</p>${table([['Date', 'incurred_on'], ['Category', (e) => tag(e.category)], ['Amount', (e) => money(e.amount, e.currency)], ['USD', (e) => money(e.amount_usd)], ['Note', 'note'], ['', (e) => `<button class="btn ghost sm" data-d="${e.id}">Delete</button>`]], expenses)}`);
    document.getElementById('add').onclick = () => formModal('Record expense', [{ name: 'category', label: 'Category', type: 'select', options: [['infrastructure', 'Infrastructure'], ['ai', 'AI provider'], ['whatsapp', 'WhatsApp'], ['email', 'Email'], ['other', 'Other']] }, { name: 'amount', label: 'Amount (minor units)', type: 'number', required: true }, { name: 'currency', label: 'Currency', type: 'select', options: [['USD', 'USD'], ['LKR', 'LKR']] }, { name: 'incurred_on', label: 'Date', type: 'date', value: new Date().toISOString().slice(0, 10) }, { name: 'note', label: 'Note' }], (b) => api(A('/expenses'), { method: 'POST', body: b }).then(() => V.expenses()));
    document.querySelectorAll('[data-d]').forEach((x) => x.onclick = () => api(A(`/expenses/${x.dataset.d}`), { method: 'DELETE' }).then(() => V.expenses()));
  };

  // ------------------------------------------------------------------ operations
  V.resources = async () => {
    const r = await api(A('/resources'));
    const keys = ['conversations', 'api_calls', 'ai_conversations', 'ai_tokens', 'automation_runs', 'storage_bytes'];
    shell(`<h1>Resource consumption — ${esc(r.period)}</h1><div class="grid g4">${stat('Live visitors', num(r.presence.visitors))}${stat('Agent sockets', num(r.presence.agent_sockets))}${keys.slice(0, 2).map((k) => stat(k.replace('_', ' '), num(r.totals[k] || 0))).join('')}</div>
<div class="card" style="margin-top:16px"><h3>Top consumers</h3>${table([['Organisation', 'name'], ['Live visitors', 'live_visitors'], ...keys.map((k) => [k.replace('_', ' '), (o) => num(o[k] || 0)])], r.top_consumers, { onClick: (o) => location.hash = `#/organizations/${o.org_id}` })}</div>`);
  };
  V.servers = async () => {
    const s = await api(A('/servers'));
    shell(`<div class="row"><h1>Server monitoring</h1><button class="btn ghost right" id="rf">Refresh</button></div>
<div class="grid g4">${stat('Uptime', `${Math.floor(s.node.uptime_s / 3600)}h ${Math.floor((s.node.uptime_s % 3600) / 60)}m`)}${stat('Memory (RSS)', `${s.node.rss_mb} MB`, `heap ${s.node.heap_used_mb} MB`)}${stat('Event loop lag', `${s.node.event_loop_lag_ms} ms`)}${stat('Database', s.database.ok ? `OK · ${s.database.latency_ms} ms` : 'DOWN', esc(s.database.client))}</div>
<div class="grid g4" style="margin-top:12px">${stat('Host', esc(s.host.hostname), `${s.host.cpus} CPUs · load ${s.host.load_avg.map((x) => x.toFixed(2)).join(' ')}`)}${stat('Free memory', `${s.host.free_mem_mb} / ${s.host.total_mem_mb} MB`)}${stat('Live visitors', num(s.realtime.visitors))}${stat('Agent connections', num(s.realtime.agent_sockets))}</div>
<div class="card" style="margin-top:16px"><h3>Data volume</h3><div class="grid g4">${Object.entries(s.counts).map(([k, v]) => stat(k, num(v))).join('')}</div></div>
<p class="muted small">This node only. For multi-node deployments, scrape /healthz and these endpoints per instance (see docs/ARCHITECTURE.md).</p>`);
    document.getElementById('rf').onclick = () => V.servers();
  };
  V.tickets = async (id) => {
    if (id) {
      const { ticket: t } = await api(A(`/tickets/${id}`));
      shell(`<a href="#/tickets">← Tickets</a><h1>${esc(t.subject)} <span class="muted small">${esc(t.number)}</span></h1><div class="row"><select id="st" style="width:auto">${['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'].map((s) => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}</select><select id="pr" style="width:auto">${['low', 'normal', 'high', 'urgent'].map((s) => `<option ${s === t.priority ? 'selected' : ''}>${s}</option>`).join('')}</select><button class="btn ghost sm" id="mine">Assign to me</button>${tag(t.category)}</div>
${t.messages.map((m) => `<div class="card" style="${m.is_staff ? 'border-left:3px solid var(--brand)' : ''}"><b>${esc(m.author_name)}${m.is_staff ? ' (staff)' : ''}</b> <span class="muted small">${dt(m.created_at)}</span><p style="white-space:pre-wrap">${esc(m.body)}</p></div>`).join('')}
<div class="card"><textarea id="rb" rows="4"></textarea><p><button class="btn" id="rp">Reply to customer</button></p></div>`);
      const patch = (b) => api(A(`/tickets/${id}`), { method: 'PATCH', body: b }).then(() => toast('Updated'));
      document.getElementById('st').onchange = (e) => patch({ status: e.target.value });
      document.getElementById('pr').onchange = (e) => patch({ priority: e.target.value });
      document.getElementById('mine').onclick = () => patch({ assigned_admin_id: me.id });
      document.getElementById('rp').onclick = () => api(A(`/tickets/${id}/replies`), { method: 'POST', body: { body: document.getElementById('rb').value } }).then(() => V.tickets(id)).catch(fail);
      return;
    }
    const { tickets } = await api(A('/tickets'));
    shell(`<h1>Customer support tickets</h1>${table([['Ticket', 'number'], ['Organisation', 'org_name'], ['From', 'user_email'], ['Subject', 'subject'], ['Category', (t) => tag(t.category)], ['Priority', (t) => tag(t.priority, t.priority === 'urgent' ? 'bad' : t.priority === 'high' ? 'warn' : '')], ['Status', (t) => tag(t.status)], ['Created', (t) => date(t.created_at)]], tickets, { onClick: (t) => location.hash = `#/tickets/${t.id}` })}`);
  };
  V.content = async () => {
    const { items } = await api(A('/content'));
    shell(`<div class="row"><h1>Website content</h1><button class="btn right" id="add">New item</button></div><p class="muted">Blog posts, knowledge base, FAQ, documentation, integration pages and product announcements shown on the marketing site.</p>${table([['Type', (c) => tag(c.type)], ['Title', 'title'], ['Slug', 'slug'], ['Category', 'category'], ['Published', (c) => (c.is_published ? '✓' : '—')], ['', (c) => `<button class="btn ghost sm" data-e="${c.id}">Edit</button> <button class="btn ghost sm" data-d="${c.id}">Delete</button>`]], items)}`);
    const ed = (c = {}) => formModal('Content', [{ name: 'type', label: 'Type', type: 'select', value: c.type, options: ['blog', 'help', 'faq', 'doc', 'announcement', 'integration'].map((x) => [x, x]) }, { name: 'slug', label: 'Slug', value: c.slug, required: true }, { name: 'title', label: 'Title', value: c.title, required: true }, { name: 'category', label: 'Category', value: c.category }, { name: 'excerpt', label: 'Excerpt', value: c.excerpt }, { name: 'body', label: 'Body (blank line = paragraph, "## " = heading, "- " = list)', type: 'textarea', rows: 12, value: c.body }, { name: 'is_published', label: 'Published', type: 'checkbox', value: c.is_published ?? true }],
      (b) => api(A('/content'), { method: 'POST', body: b }).then(() => V.content()));
    document.getElementById('add').onclick = () => ed();
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => ed(items.find((c) => c.id === x.dataset.e)));
    document.querySelectorAll('[data-d]').forEach((x) => x.onclick = () => confirm('Delete?') && api(A(`/content/${x.dataset.d}`), { method: 'DELETE' }).then(() => V.content()));
  };
  V.status = async () => {
    const { components } = await api(A('/status-components'));
    shell(`<div class="row"><h1>Service status page</h1><button class="btn right" id="add">Add component</button><a class="btn ghost" href="/status" target="_blank">View public page</a></div>${table([['Component', 'name'], ['Status', (c) => tag(c.status, c.status === 'operational' ? 'ok' : c.status === 'major_outage' ? 'bad' : 'warn')], ['Message', 'message'], ['', (c) => `<button class="btn ghost sm" data-e="${c.id}">Update</button>`]], components)}`);
    const ed = (c = {}) => formModal('Component status', [{ name: 'name', label: 'Name', value: c.name, required: true }, { name: 'status', label: 'Status', type: 'select', value: c.status, options: ['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance'].map((s) => [s, s]) }, { name: 'message', label: 'Public message', type: 'textarea', value: c.message, nullable: true }],
      (b) => api(A(`/status-components/${c.id || 'new'}`), { method: 'PUT', body: b }).then(() => V.status()));
    document.getElementById('add').onclick = () => ed();
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => ed(components.find((c) => c.id === x.dataset.e)));
  };
  V.leads = async () => {
    const { leads } = await api(A('/leads'));
    shell(`<h1>Sales & partner leads</h1>${table([['Date', (l) => date(l.created_at)], ['Type', (l) => tag(l.kind)], ['Name', 'name'], ['Email', 'email'], ['Company', 'company'], ['Message', (l) => esc((l.message || '').slice(0, 140))], ['Status', (l) => tag(l.status)], ['', (l) => (l.status === 'new' ? `<button class="btn ghost sm" data-c="${l.id}">Mark contacted</button>` : '')]], leads)}`);
    document.querySelectorAll('[data-c]').forEach((x) => x.onclick = () => api(A(`/leads/${x.dataset.c}`), { method: 'PATCH', body: { status: 'contacted' } }).then(() => V.leads()));
  };

  // ------------------------------------------------------------------ affiliates
  V.affiliates = async () => {
    const [a, c, p] = await Promise.all([api(A('/affiliates')), api(A('/commissions')), api(A('/payouts'))]);
    shell(`<h1>Affiliate programme</h1><p class="muted">Default commission rules are in <a href="#/settings">Configuration → affiliate</a>; override per affiliate below.</p>
${table([['Affiliate', (x) => `${esc(x.name)}<br><span class="muted small">${esc(x.email)}</span>`], ['Code', 'code'], ['Status', (x) => tag(x.status)], ['Rate', (x) => (x.commission_percent !== null ? `${x.commission_percent}%` : 'default')], ['Referrals', (x) => `${x.referrals}${x.flagged_referrals ? ` (${x.flagged_referrals} flagged)` : ''}`], ['Earned', (x) => money(x.earned_usd)], ['', (x) => `<button class="btn ghost sm" data-e="${x.id}">Manage</button>`]], a.affiliates)}
<h3>Commissions</h3>${table([['Date', (x) => date(x.created_at)], ['Affiliate', 'code'], ['Amount', (x) => money(x.amount_usd)], ['Status', (x) => tag(x.status)], ['', (x) => (x.status === 'pending' ? `<button class="btn sm" data-ap="${x.id}">Approve</button> <button class="btn ghost sm" data-rj="${x.id}">Reject</button>` : '')]], c.commissions)}
<h3>Payout requests</h3>${table([['Date', (x) => date(x.created_at)], ['Affiliate', 'email'], ['Amount', (x) => money(x.amount_usd)], ['Details', (x) => esc(x.payout_details || '')], ['Status', (x) => tag(x.status)], ['', (x) => (x.status === 'requested' ? `<button class="btn sm" data-pd="${x.id}">Mark paid</button>` : esc(x.reference || ''))]], p.payouts)}`);
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => { const f = a.affiliates.find((y) => y.id === x.dataset.e); formModal(`Affiliate ${f.code}`, [{ name: 'status', label: 'Status', type: 'select', value: f.status, options: ['pending', 'approved', 'rejected', 'suspended'].map((s) => [s, s]) }, { name: 'commission_percent', label: 'Commission % (empty = default)', type: 'number', value: f.commission_percent ?? '', nullable: true }, { name: 'recurring_months', label: 'Recurring months (empty = default)', type: 'number', value: f.recurring_months ?? '', nullable: true }], (b) => api(A(`/affiliates/${f.id}`), { method: 'PATCH', body: b }).then(() => V.affiliates())); });
    document.querySelectorAll('[data-ap]').forEach((x) => x.onclick = () => api(A(`/commissions/${x.dataset.ap}`), { method: 'PATCH', body: { status: 'approved' } }).then(() => V.affiliates()));
    document.querySelectorAll('[data-rj]').forEach((x) => x.onclick = () => api(A(`/commissions/${x.dataset.rj}`), { method: 'PATCH', body: { status: 'rejected' } }).then(() => V.affiliates()));
    document.querySelectorAll('[data-pd]').forEach((x) => x.onclick = () => formModal('Mark payout paid', [{ name: 'reference', label: 'Payment reference', required: true }], (b) => api(A(`/payouts/${x.dataset.pd}/paid`), { method: 'POST', body: b }).then(() => V.affiliates())));
  };

  // ------------------------------------------------------------------ system
  V.users = async () => {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const { users } = await api(A(`/users?${q}`));
    shell(`<h1>Staff & security</h1><form class="row card" id="f"><input name="q" placeholder="Search users" value="${esc(q.get('q') || '')}" style="flex:1"><label class="inline" style="margin:0"><input type="checkbox" name="staff" ${q.get('staff') ? 'checked' : ''}> Staff only</label><button class="btn">Search</button></form>
${table([['Name', 'name'], ['Email', 'email'], ['Platform role', (u) => (u.platform_role ? tag(u.platform_role, 'info') : '—')], ['Verified', (u) => (u.email_verified_at ? '✓' : '—')], ['Disabled', (u) => (u.disabled ? tag('disabled', 'bad') : '')], ['Last login', (u) => dt(u.last_login_at)], ['', (u) => (me.platform_role === 'super_admin' && u.id !== me.id ? `<button class="btn ghost sm" data-e="${u.id}">Edit</button>` : '')]], users)}
<p class="muted small">Roles: super_admin (everything, incl. internal plans & settings), admin (customers, plans, content), finance (revenue, payments, refunds, payouts), support (tickets, status page).</p>`);
    document.getElementById('f').onsubmit = (e) => { e.preventDefault(); const f = new FormData(e.target); location.hash = `#/users?${new URLSearchParams({ ...(f.get('q') ? { q: f.get('q') } : {}), ...(f.get('staff') ? { staff: '1' } : {}) })}`; };
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => { const u = users.find((y) => y.id === x.dataset.e); formModal(`Edit ${u.email}`, [{ name: 'platform_role', label: 'Platform role', type: 'select', value: u.platform_role || '', options: [['', 'None (customer)'], ['super_admin', 'Super admin'], ['admin', 'Admin'], ['finance', 'Finance'], ['support', 'Support']], nullable: true }, { name: 'disabled', label: 'Disable account', type: 'checkbox', value: u.disabled }], (b) => api(A(`/users/${u.id}`), { method: 'PATCH', body: b }).then(() => V.users())); });
  };
  V.settings = async () => {
    const { settings } = await api(A('/settings'));
    shell(`<h1>System configuration</h1><p class="muted">Changes apply immediately. Only super admins can save.</p>${Object.entries(settings).map(([k, v]) => `<div class="card"><div class="row"><b>${esc(k)}</b><button class="btn ghost sm right" data-k="${esc(k)}">Save</button></div><textarea rows="${typeof v === 'object' && v ? 4 : 1}" id="s-${esc(k)}">${esc(JSON.stringify(v, null, typeof v === 'object' ? 2 : 0))}</textarea></div>`).join('')}`);
    document.querySelectorAll('[data-k]').forEach((x) => x.onclick = async () => { let value; try { value = JSON.parse(document.getElementById(`s-${x.dataset.k}`).value); } catch { return toast('Invalid JSON', true); } await api(A(`/settings/${x.dataset.k}`), { method: 'PUT', body: { value } }).then(() => toast('Saved')).catch(fail); });
  };
  V.audit = async () => {
    const { logs } = await api(A('/audit-logs'));
    shell(`<h1>Audit logs</h1>${table([['When', (l) => dt(l.created_at)], ['Actor', (l) => esc(l.actor_email || l.actor_type)], ['Organisation', 'org_name'], ['Action', 'action'], ['Target', (l) => esc(`${l.target_type || ''} ${l.target_id ? l.target_id.slice(0, 8) : ''}`)], ['Details', (l) => `<code class="small">${esc(JSON.stringify(l.meta || {})).slice(0, 160)}</code>`]], logs)}`);
  };

  (async () => {
    try { me = (await api(A('/me'))).user; window.addEventListener('hashchange', route); route(); } catch (e) { root.innerHTML = `<div class="boot">${esc(e.message)}</div>`; }
  })();
})();
