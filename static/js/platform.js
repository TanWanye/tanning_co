/* Platform owner page: add salon businesses and choose which features each has */
(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var FEATURES = [], GROUPS = [], ticket = null;
  // Ready-made plans: tick a set of features in one go (you can still change any box)
  var PLANS = {
    Basic: ['consultation', 'refusals', 'skin1_block', 'session_limit', 'encrypted_backups', 'manager_2fa'],
    Standard: ['consultation', 'refusals', 'skin1_block', 'session_limit', 'bed_hours', 'retention', 'encrypted_backups', 'manager_2fa',
               'minutes_report', 'campaigns'],
    Pro: ['consultation', 'refusals', 'skin1_block', 'session_limit', 'bed_hours', 'retention', 'encrypted_backups', 'manager_2fa',
          'minutes_report', 'campaigns', 'wages', 'online_booking', 'gift_vouchers', 'card_payments']
  };

  async function api(path, opts) {
    opts = opts || {};
    var res = await fetch(path, { method: opts.method || (opts.body ? 'POST' : 'GET'), credentials: 'same-origin',
      headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    var data = await res.json().catch(function () { return null; });
    if (res.status === 401 && path.indexOf('/login') < 0 && path.indexOf('2fa-login') < 0) { showSignin(); throw new Error('Please sign in'); }
    if (!res.ok) {
      var d = data && data.detail;
      if (Array.isArray(d)) d = 'Please check the form';
      if (d && typeof d === 'object') d = d.message;
      throw new Error(d || 'Something went wrong');
    }
    return data;
  }
  function toast(m, bad) { var t = document.createElement('div'); t.className = 'toast' + (bad ? ' error' : ''); t.textContent = m; $('toasts').appendChild(t); setTimeout(function () { t.remove(); }, bad ? 6000 : 3500); }
  function openModal(title, html) {
    var bd = document.createElement('div');
    bd.className = 'modal-backdrop';
    bd.innerHTML = '<div class="modal wide" role="dialog" aria-modal="true"><div class="modal-head"><h2>' + esc(title) + '</h2>' +
      '<button class="modal-close" data-p="close" aria-label="Close">×</button></div><div class="modal-body">' + html + '</div></div>';
    bd.addEventListener('mousedown', function (e) { if (e.target === bd) bd.remove(); });
    $('modalRoot').appendChild(bd);
    return bd;
  }
  function closeModal() { var r = $('modalRoot'); if (r.lastElementChild) r.lastElementChild.remove(); }

  function showSignin() { $('app').classList.add('hidden'); $('signin').classList.remove('hidden'); }

  function featureBoxes(selected, name) {
    return '<div class="feat-groups">' + GROUPS.map(function (g) {
      return '<div><div class="section-label">' + esc(g) + '</div>' + FEATURES.filter(function (f) { return f.group === g; }).map(function (f) {
        return '<label class="check"><input type="checkbox" name="' + name + '" value="' + f.key + '"' + (selected.indexOf(f.key) >= 0 ? ' checked' : '') + '>' +
          '<span>' + esc(f.label) + '<small>' + esc(f.description) + '</small></span></label>';
      }).join('') + '</div>';
    }).join('') + '</div>';
  }
  function planButtons() {
    return '<div class="plan-row"><span class="muted small">Quick pick:</span>' + Object.keys(PLANS).map(function (p) {
      return '<button type="button" class="btn btn-sm btn-ghost" data-p="plan" data-plan="' + p + '">' + p + '</button>';
    }).join('') + '<button type="button" class="btn btn-sm btn-ghost" data-p="plan" data-plan="">None</button></div>';
  }

  async function load() {
    var list = await api('/api/platform/businesses');
    $('list').innerHTML = list.map(function (b) {
      return '<form class="panel biz' + (b.active ? '' : ' paused') + '" data-slug="' + esc(b.slug) + '">' +
        '<div class="biz-head"><div><h2>' + esc(b.name) + ' ' + (b.active ? '' : '<span class="tag bad">Paused</span>') +
        (b.ready ? '' : ' <span class="tag bad">Database problem</span>') + '</h2>' +
        '<div class="biz-meta"><span>Code: <b>' + esc(b.slug) + '</b></span>' + (b.plan ? '<span>Plan: ' + esc(b.plan) + '</span>' : '') +
        '<span>' + (b.customers != null ? b.customers + ' customers' : '') + '</span><span>' + (b.staff != null ? b.staff + ' staff' : '') + '</span>' +
        (b.salons ? '<span>Salons: ' + b.salons.map(esc).join(', ') + '</span>' : '') +
        (b.last_activity ? '<span>Last activity ' + esc(new Date(b.last_activity.replace(' ', 'T') + 'Z').toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })) + '</span>' : '') +
        (b.size_kb != null ? '<span>' + b.size_kb + ' KB</span>' : '') + '</div>' +
        (b.contact_name || b.contact_email ? '<div class="small muted">Contact: ' + esc([b.contact_name, b.contact_email, b.contact_phone].filter(Boolean).join(' · ')) + '</div>' : '') +
        '</div><div class="row-inline">' +
        '<button type="button" class="btn btn-sm btn-ghost" data-p="details" data-slug="' + esc(b.slug) + '">Details</button>' +
        '<button type="button" class="btn btn-sm btn-ghost" data-p="manager" data-slug="' + esc(b.slug) + '" data-name="' + esc(b.name) + '">Manager login help</button>' +
        '<button type="button" class="btn btn-sm ' + (b.active ? 'btn-danger' : '') + '" data-p="toggle" data-slug="' + esc(b.slug) + '" data-active="' + (b.active ? '0' : '1') + '">' + (b.active ? 'Pause' : 'Switch back on') + '</button>' +
        '</div></div>' +
        '<div class="links row-inline mb"><input type="text" readonly value="' + esc(b.staff_link) + '" title="Staff sign-in link">' +
        '<input type="text" readonly value="' + esc(b.customer_link) + '" title="Customer sign-up link"></div>' +
        planButtons() + featureBoxes(b.features, 'f') +
        '<div class="form-actions"><button class="btn" type="submit">Save features</button></div></form>';
    }).join('');
    window.__biz = list;
  }

  document.addEventListener('submit', async function (e) {
    var f = e.target;
    e.preventDefault();
    try {
      if (f.id === 'loginForm') return await signIn();
      if (f.dataset.slug) {
        var feats = Array.prototype.map.call(f.querySelectorAll('input[name=f]:checked'), function (c) { return c.value; });
        var r = await api('/api/platform/businesses/' + encodeURIComponent(f.dataset.slug), { method: 'PUT', body: { features: feats } });
        toast(r.message); load();
      } else if (f.dataset.form === 'add') {
        var body = {
          name: f.name.value, slug: f.slug.value, salons: f.salons.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean),
          manager_username: f.manager_username.value, manager_password: f.manager_password.value, manager_name: f.manager_name.value,
          plan: f.plan.value, contact_name: f.contact_name.value, contact_email: f.contact_email.value, contact_phone: f.contact_phone.value,
          features: Array.prototype.map.call(f.querySelectorAll('input[name=nf]:checked'), function (c) { return c.value; })
        };
        var r2 = await api('/api/platform/businesses', { body: body });
        closeModal(); toast(r2.message);
        openModal('Ready', '<p class="mb">' + esc(r2.message) + '. Send the manager these links:</p>' +
          '<label class="field"><span>Staff sign-in</span><input type="text" readonly value="' + esc(r2.staff_link) + '"></label>' +
          '<label class="field"><span>Customer sign-up (for a QR code or their website)</span><input type="text" readonly value="' + esc(r2.customer_link) + '"></label>' +
          '<p class="muted small">They sign in with the manager username and password you chose, then add beds, prices and staff in Settings.</p>');
        load();
      } else if (f.dataset.form === 'details') {
        var r3 = await api('/api/platform/businesses/' + encodeURIComponent(f.dataset.for), { method: 'PUT', body: {
          name: f.name.value, plan: f.plan.value, domain: f.domain.value, contact_name: f.contact_name.value,
          contact_email: f.contact_email.value, contact_phone: f.contact_phone.value, notes: f.notes.value } });
        closeModal(); toast(r3.message); load();
      } else if (f.dataset.form === 'manager') {
        var r4 = await api('/api/platform/businesses/' + encodeURIComponent(f.dataset.for) + '/manager', { body: {
          username: f.username.value, password: f.password.value, display_name: f.display_name.value } });
        closeModal(); toast(r4.message);
      } else if (f.dataset.form === '2fa') {
        var r5 = await api('/api/platform/2fa/confirm', { body: { code: f.code.value } });
        closeModal(); toast(r5.message); $('twofaBtn').classList.add('hidden');
      }
    } catch (ex) {
      var err = f.querySelector('.error-text');
      if (err) err.textContent = ex.message; else toast(ex.message, true);
    }
  });

  document.addEventListener('click', async function (e) {
    var b = e.target.closest('[data-p]');
    if (!b) return;
    var p = b.dataset.p;
    try {
      if (p === 'close') closeModal();
      else if (p === 'logout') { await api('/api/platform/logout', { method: 'POST' }); location.reload(); }
      else if (p === 'plan') {
        var form = b.closest('form');
        var set = PLANS[b.dataset.plan] || [];
        form.querySelectorAll('input[type=checkbox][name=f], input[type=checkbox][name=nf]').forEach(function (c) { c.checked = set.indexOf(c.value) >= 0; });
        if (form.plan && b.dataset.plan) form.plan.value = b.dataset.plan;
      } else if (p === 'toggle') {
        var on = b.dataset.active === '1';
        if (!on && !window.confirm('Pause this business? Their staff and customers won\'t be able to use the system until you switch it back on. No data is deleted.')) return;
        var r = await api('/api/platform/businesses/' + encodeURIComponent(b.dataset.slug), { method: 'PUT', body: { active: on } });
        toast(r.message); load();
      } else if (p === 'add') {
        openModal('Add a salon business', '<form data-form="add"><div class="form-grid">' +
          '<label class="field"><span>Business name</span><input type="text" name="name" required maxlength="80" placeholder="e.g. Sun Lounge Leicester"></label>' +
          '<label class="field"><span>Salon code (in their links)</span><input type="text" name="slug" maxlength="40" placeholder="made from the name if blank"></label>' +
          '<label class="field full"><span>Salons (comma between each)</span><input type="text" name="salons" placeholder="e.g. City Centre, Oadby"></label>' +
          '<label class="field"><span>Manager\'s name</span><input type="text" name="manager_name" maxlength="60"></label>' +
          '<label class="field"><span>Manager username</span><input type="text" name="manager_username" required autocapitalize="none"></label>' +
          '<label class="field"><span>Manager temporary password (10+)</span><input type="password" name="manager_password" minlength="10" required autocomplete="new-password"></label>' +
          '<label class="field"><span>Plan name</span><input type="text" name="plan" maxlength="40"></label>' +
          '<label class="field"><span>Contact name</span><input type="text" name="contact_name"></label>' +
          '<label class="field"><span>Contact email</span><input type="email" name="contact_email"></label>' +
          '<label class="field"><span>Contact phone</span><input type="tel" name="contact_phone"></label></div>' +
          '<div class="section-label">Features</div>' + planButtons() +
          featureBoxes(FEATURES.filter(function (f) { return f.default; }).map(function (f) { return f.key; }), 'nf') +
          '<p class="muted small mt">Each salon starts with 2 stand-up and 2 lay-down beds and a sample price list – the manager changes these in Settings.</p>' +
          '<div class="error-text"></div><div class="form-actions"><button class="btn" type="submit">Create</button></div></form>');
      } else if (p === 'details') {
        var biz = window.__biz.find(function (x) { return x.slug === b.dataset.slug; });
        openModal(biz.name + ' – details', '<form data-form="details" data-for="' + esc(biz.slug) + '"><div class="form-grid">' +
          '<label class="field"><span>Business name</span><input type="text" name="name" value="' + esc(biz.name) + '" required></label>' +
          '<label class="field"><span>Plan</span><input type="text" name="plan" value="' + esc(biz.plan || '') + '"></label>' +
          '<label class="field full"><span>Own web address (optional – point their domain at this server first)</span><input type="text" name="domain" value="' + esc(biz.domain || '') + '" placeholder="e.g. staff.sunlounge.co.uk"></label>' +
          '<label class="field"><span>Contact name</span><input type="text" name="contact_name" value="' + esc(biz.contact_name || '') + '"></label>' +
          '<label class="field"><span>Contact email</span><input type="email" name="contact_email" value="' + esc(biz.contact_email || '') + '"></label>' +
          '<label class="field"><span>Contact phone</span><input type="tel" name="contact_phone" value="' + esc(biz.contact_phone || '') + '"></label>' +
          '<label class="field full"><span>Notes (only you see these)</span><input type="text" name="notes" value="' + esc(biz.notes || '') + '"></label></div>' +
          '<div class="error-text"></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>');
      } else if (p === 'manager') {
        openModal('Manager login help – ' + b.dataset.name, '<form data-form="manager" data-for="' + esc(b.dataset.slug) + '">' +
          '<p class="muted mb">Sets a new password for a manager (and turns off their 2-step sign-in), or adds a new manager if the username doesn\'t exist. ' +
          'It\'s recorded in their activity log.</p><div class="form-grid">' +
          '<label class="field"><span>Username</span><input type="text" name="username" required autocapitalize="none"></label>' +
          '<label class="field"><span>Name (new managers)</span><input type="text" name="display_name"></label>' +
          '<label class="field"><span>Temporary password (10+)</span><input type="password" name="password" minlength="10" required autocomplete="new-password"></label></div>' +
          '<div class="error-text"></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>');
      } else if (p === 'log') {
        var rows = await api('/api/platform/log');
        openModal('Activity', '<div class="scroll"><table class="data"><tbody>' + rows.map(function (r) {
          return '<tr><td class="nowrap">' + esc(r.at) + '</td><td>' + esc(r.username || '') + '</td><td>' + esc(String(r.action).replace(/_/g, ' ')) + '</td><td class="muted">' + esc(r.detail || '') + '</td></tr>';
        }).join('') + '</tbody></table></div>');
      } else if (p === '2fa') {
        var s = await api('/api/platform/2fa/start', { method: 'POST' });
        openModal('2-step sign-in for the owner account', '<p class="mb">Scan with an authenticator app, then type the 6-digit code.</p>' +
          (s.qr ? '<div class="x-qr"><img src="' + s.qr + '" alt="QR code"></div>' : '') + '<p class="muted small center">Key: <b class="x-key">' + esc(s.secret) + '</b></p>' +
          '<form data-form="2fa"><label class="field"><span>Code</span><input type="text" name="code" inputmode="numeric" maxlength="7" required></label>' +
          '<div class="error-text"></div><div class="form-actions"><button class="btn" type="submit">Turn on</button></div></form>');
      }
    } catch (ex) { toast(ex.message, true); }
  });

  async function signIn() {
    var err = $('loginError');
    err.textContent = '';
    try {
      if (!ticket) {
        var r = await api('/api/platform/login', { body: { username: $('username').value.trim(), password: $('password').value } });
        if (r.needs_code) { ticket = r.ticket; $('pwStep').classList.add('hidden'); $('codeStep').classList.remove('hidden'); $('code').focus(); return; }
      } else {
        await api('/api/platform/2fa-login', { body: { ticket: ticket, code: $('code').value.trim() } });
      }
      location.reload();
    } catch (ex) { err.textContent = ex.message; }
  }

  (async function start() {
    var s = await api('/api/platform/status');
    if (!s.signed_in) {
      showSignin();
      if (s.setup_needed) $('setupNotice').classList.remove('hidden');
      return;
    }
    var f = await api('/api/platform/features');
    FEATURES = f.features; GROUPS = f.groups;
    $('app').classList.remove('hidden');
    if (s.has_2fa) $('twofaBtn').classList.add('hidden');
    await load();
  })().catch(function (e) { toast(e.message, true); });
})();
