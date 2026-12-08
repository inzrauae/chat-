(function () {
  const el = document.getElementById('auth'); const page = el.dataset.page; const q = new URLSearchParams(location.search);
  const post = async (url, body) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error?.details?.[0]?.message || j.error?.message || 'Something went wrong'); return j; };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const form = (html, onSubmit) => {
    el.innerHTML = html + '<p class="err" id="err"></p>';
    const f = el.querySelector('form');
    if (f) f.after(el.querySelector('#err')); // show errors right under the form, above the footer links
    el.querySelectorAll('.pw-toggle').forEach((t) => { t.onclick = () => { const i = t.previousElementSibling; const show = i.type === 'password'; i.type = show ? 'text' : 'password'; t.textContent = show ? 'Hide' : 'Show'; t.setAttribute('aria-pressed', String(show)); }; });
    if (f) f.onsubmit = async (e) => {
      e.preventDefault(); const b = f.querySelector('button[type=submit],button:not(.pw-toggle)'); const label = b.innerHTML;
      b.disabled = true; b.innerHTML = '<span class="spin"></span>Please wait…'; el.querySelector('#err').textContent = '';
      try { await onSubmit(Object.fromEntries(new FormData(f))); } catch (x) { el.querySelector('#err').textContent = x.message; }
      b.disabled = false; b.innerHTML = label;
    };
    const first = el.querySelector('input:not([readonly])'); if (first) first.focus();
  };
  const pw = (name, auto, extra = '') => `<div class="pw-wrap"><input name="${name}" type="password" required autocomplete="${auto}" ${extra}><button type="button" class="pw-toggle" aria-label="Show password" aria-pressed="false">Show</button></div>`;
  fetch('/api/public/config').then((r) => r.json()).then(async (cfg) => {
    const google = cfg.google_enabled ? '<a class="btn ghost" href="/api/auth/google">Continue with Google</a><div class="or">or continue with email</div>' : '';
    if (page === 'signup') {
      const invite = q.get('invite'); let inv = null;
      if (invite) { try { inv = await (await fetch(`/api/auth/invitations/${encodeURIComponent(invite)}`)).json(); } catch {} }
      form(`<h1>${inv?.org_name ? `Join ${esc(inv.org_name)}` : 'Start your free trial'}</h1><p class="sub">${inv?.org_name ? 'Create your account to accept the invitation.' : 'Create your workspace in under a minute. No credit card required.'}</p>${inv ? '' : google}
        <form class="form"><label>Full name<input name="name" required autocomplete="name" placeholder="Jane Perera"></label><label>Business email<input name="email" type="email" required value="${esc(inv?.email || '')}" ${inv?.email ? 'readonly' : ''} autocomplete="email" placeholder="you@company.com"></label>
        ${inv ? '' : '<label>Company name<input name="company_name" placeholder="Optional"></label>'}<label>Password${pw('password', 'new-password', 'minlength="8" placeholder="At least 8 characters"')}</label>
        <button type="submit" class="btn">Create account</button><p class="small muted">By signing up you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy policy</a>.</p></form>
        <p class="switch">Already have an account? <a href="/login">Log in</a></p>`,
      async (d) => { await post('/api/auth/register', { ...d, invite_token: invite || undefined, coupon_code: q.get('coupon') || undefined }); location.href = invite ? '/app' : `/app#/onboarding${q.get('plan') ? `?plan=${q.get('plan')}` : ''}`; });
    } else if (page === 'login') {
      form(`<h1>Welcome back 👋</h1><p class="sub">Log in to your ${esc(cfg.platform_name || 'Applantics')} dashboard.</p>${q.get('error') ? '<p class="err">Sign-in failed. Please try again.</p>' : ''}${google}<form class="form"><label>Email<input name="email" type="email" required autocomplete="email" placeholder="you@company.com"></label>
        <label><span class="label-row">Password<a href="/forgot-password">Forgot password?</a></span>${pw('password', 'current-password', 'placeholder="Your password"')}</label><button type="submit" class="btn">Log in</button></form>
        ${cfg.signup_enabled === false ? '' : '<p class="switch">New here? <a href="/signup">Create an account</a></p>'}`,
      async (d) => { const r = await post('/api/auth/login', d); location.href = q.get('next') || (r.user.platform_role && !r.user.last_org_id ? '/admin' : '/app'); });
    } else if (page === 'verify-email') {
      try { await post('/api/auth/verify-email', { token: q.get('token') }); el.innerHTML = '<h1>Email verified ✓</h1><p class="sub">Your workspace is ready.</p><a class="btn" href="/app#/onboarding">Continue setup</a>'; }
      catch (e) { el.innerHTML = `<h1>Verification failed</h1><p class="err">${esc(e.message)}</p><a href="/app">Go to dashboard</a> to request a new link.`; }
    } else if (page === 'accept-invite') {
      const token = q.get('token');
      try {
        const inv = await (await fetch(`/api/auth/invitations/${encodeURIComponent(token)}`)).json();
        if (inv.error) throw new Error(inv.error.message);
        const me = await fetch('/api/auth/me');
        if (me.ok) { await post(`/api/auth/invitations/${encodeURIComponent(token)}/accept`, {}); location.href = '/app'; return; }
        if (inv.account_exists) location.href = `/login?next=${encodeURIComponent(`/accept-invite?token=${token}`)}`; else location.href = `/signup?invite=${encodeURIComponent(token)}`;
      } catch (e) { el.innerHTML = `<h1>Invitation</h1><p class="err">${esc(e.message)}</p>`; }
    } else if (page === 'forgot-password') {
      form('<h1>Reset your password</h1><p class="sub">Enter your email and we will send you a reset link.</p><form class="form"><label>Email<input name="email" type="email" required placeholder="you@company.com"></label><button type="submit" class="btn">Send reset link</button></form><p class="switch"><a href="/login">← Back to login</a></p>', async (d) => { await post('/api/auth/forgot-password', d); el.innerHTML = '<h1>Check your email 📬</h1><p class="sub">If an account exists for that address, a reset link is on its way.</p><a class="btn ghost" href="/login">Back to login</a>'; });
    } else if (page === 'reset-password') {
      form(`<h1>Choose a new password</h1><p class="sub">Use at least 8 characters.</p><form class="form"><label>New password${pw('password', 'new-password', 'minlength="8"')}</label><button type="submit" class="btn">Save password</button></form>`, async (d) => { await post('/api/auth/reset-password', { token: q.get('token'), password: d.password }); el.innerHTML = '<h1>Password updated ✓</h1><p class="sub">You can now log in with your new password.</p><a class="btn" href="/login">Log in</a>'; });
    }
  });
})();
