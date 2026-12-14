/* Optional features: compliance, security and sales. Each part only shows when the salon has it switched on. */
(function () {
  'use strict';
  var T = window.TTC;
  if (!T) return;
  var esc = T.esc, api = T.api, toast = T.toast, fail = T.fail, money = T.money, ukDate = T.ukDate;
  var X = window.TTCX = {};
  var questions = null;

  function has(f) { return T.has(f); }
  function today() { return T.isoDate(new Date()); }
  function shopOptions(selected, withAll) {
    return (withAll ? '<option value="all">All salons</option>' : '') + T.shops().map(function (s) {
      return '<option' + (s === selected ? ' selected' : '') + '>' + esc(s) + '</option>';
    }).join('');
  }
  function ukDateTime(s) { if (!s) return ''; return ukDate(s.slice(0, 10)) + ' ' + s.slice(11, 16); }
  function hours(h) { return (Number(h) || 0).toLocaleString('en-GB', { maximumFractionDigits: 1 }) + ' h'; }
  function refreshCustomer() { if (T.state.customer) T.openCustomer(T.state.customer.id); }
  // Call `onGone` once if the modal is closed some other way (Esc, clicking outside)
  function watchClose(modal, onGone) {
    var t = setInterval(function () { if (!document.body.contains(modal)) { clearInterval(t); onGone(); } }, 300);
  }

  // ===================================================================== customer profile
  X.profileExtra = function (p) {
    var out = [];
    if (has('consultation')) {
      var ci = p.contraindications || [];
      out.push('<div class="x-box"><div class="section-label">Consultation</div>' +
        (p.consultation_at
          ? '<div class="small">Last passed ' + T.fmtDate(p.consultation_at) + (p.consultation_by ? ' by ' + esc(p.consultation_by) : '') + '</div>'
          : '<div class="small error-text">No passed consultation on file – one is needed before the next session.</div>') +
        (p.consultation_due && p.consultation_at ? '<div class="small error-text">Due again – it\'s over 12 months old.</div>' : '') +
        (p.medications ? '<div class="small">Medication: ' + esc(p.medications) + '</div>' : '') +
        (ci.length ? '<div class="small error-text">Health flags: ' + ci.map(esc).join('; ') + '</div>' : '') + '</div>');
    }
    if (has('session_limit') && p.sessions_last_year != null) {
      var n = p.sessions_last_year;
      out.push('<div class="x-box"><div class="section-label">Sessions in the last 12 months</div><div class="small' +
        (n >= 60 ? ' error-text' : n >= 50 ? ' warn-text' : '') + '"><b>' + n + '</b> of 60' +
        (p.session_warning_at ? ' · advised ' + T.fmtDate(p.session_warning_at) : '') + '</div></div>');
    }
    if (has('online_booking') && p.bookings && p.bookings.length) {
      out.push('<div class="x-box"><div class="section-label">Bookings</div>' + p.bookings.map(function (b) {
        return '<div class="small">' + ukDateTime(b.start_at) + ' · ' + esc(b.shop) + (b.bed_type ? ' · ' + esc(b.bed_type) : '') +
          ' · ' + b.minutes + ' min · ' + esc(statusLabel(b.status)) + '</div>';
      }).join('') + '</div>');
    }
    return out.length ? '<div class="x-boxes">' + out.join('') + '</div>' : '';
  };

  X.profileButtons = function (p) {
    var b = '';
    if (has('consultation')) b += '<button class="btn btn-ghost" data-action="x-consult">Consultation</button>';
    if (has('online_booking')) b += '<button class="btn btn-ghost" data-action="x-book-customer">Book a bed</button>';
    if (has('gift_vouchers')) b += '<button class="btn btn-ghost" data-action="x-redeem-start">Use a gift voucher</button>';
    if (has('refusals')) b += '<button class="btn btn-ghost" data-action="refusal-new" data-customer="' + p.id + '">Refuse &amp; log</button>';
    return b;
  };

  // ===================================================================== consultation
  async function loadQuestions() {
    if (!questions) questions = await api('/api/consultations/questions');
    return questions;
  }

  function consultationForm(info) {
    var q = questions;
    var skin = T.skin;
    var ticked = info.contraindications || [];
    return '<form data-form="x-consultation" data-customer="' + info.customer_id + '">' +
      '<p class="muted mb">Go through these questions with <b>' + esc(info.name) + '</b>. Explain that sunbeds give out UV, which ' +
      'increases the risk of skin cancer, and that they must wear the goggles. Asked before the first session and every 12 months.</p>' +
      '<label class="field"><span>Skin type (check it with the customer – don\'t just take the sign-up answer)</span><select name="skin_type" required><option value="">Choose…</option>' +
      Object.keys(skin).map(function (k) { return '<option value="' + k + '"' + (info.skin_type === k ? ' selected' : '') + '>' + esc(skin[k]) + '</option>'; }).join('') +
      '</select></label>' +
      '<div class="section-label">Does any of this apply to the customer?</div>' +
      q.contraindications.map(function (c, i) {
        return '<label class="check"><input type="checkbox" name="ci" value="' + i + '"' + (ticked.indexOf(c) >= 0 ? ' checked' : '') + '> <span>' + esc(c) + '</span></label>';
      }).join('') +
      '<label class="field mt"><span>Medication they take (or "none")</span><input type="text" name="medications" maxlength="500" value="' + esc(info.medications || '') + '"></label>' +
      '<label class="field"><span>Notes (optional)</span><input type="text" name="notes" maxlength="500"></label>' +
      '<label class="check"><input type="checkbox" name="confirmed" required> <span><b>The customer confirms their answers are true</b> and has been told about the risks of UV and to tell staff if anything changes.</span></label>' +
      '<div class="alert bad hidden" data-x-flag>The customer has a reason not to use a sunbed. Choose <b>Refuse</b> or <b>See GP first</b>.</div>' +
      '<div class="error-text" data-error></div>' +
      '<div class="form-actions"><button type="submit" class="btn btn-danger" data-outcome="refused">Refuse</button>' +
      '<button type="submit" class="btn btn-ghost" data-outcome="gp_advice">See GP first</button>' +
      '<button type="submit" class="btn" data-outcome="ok">Passed – OK to tan</button></div></form>';
  }

  var consultResolve = null;
  X.consultation = async function (info) {
    await loadQuestions();
    return new Promise(function (resolve) {
      consultResolve = resolve;
      var m = T.openModal('Consultation – ' + info.name, consultationForm(info), { wide: true, noFocus: true });
      watchClose(m, function () { if (consultResolve === resolve) { consultResolve = null; resolve(false); } });
      flagCheck(m.querySelector('form'));
    });
  };

  function flagCheck(f) {
    if (!f) return;
    var any = !!f.querySelector('input[name=ci]:checked') || f.skin_type.value === '1';
    f.querySelector('[data-x-flag]').classList.toggle('hidden', !any);
    f.querySelector('[data-outcome=ok]').disabled = any;
  }

  var lastOutcome = 'ok';
  // Enter must never submit the consultation (the first button is Refuse) - staff press a button
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target.closest('form[data-form=x-consultation]') && e.target.tagName === 'INPUT') e.preventDefault();
  });
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-outcome]');
    if (b) lastOutcome = b.dataset.outcome;
  }, true);
  document.addEventListener('change', function (e) {
    var f = e.target.closest('form[data-form=x-consultation]');
    if (f) flagCheck(f);
  });

  T.forms['x-consultation'] = async function (f) {
    var ticks = Array.prototype.map.call(f.querySelectorAll('input[name=ci]:checked'), function (c) { return questions.contraindications[Number(c.value)]; });
    var r = await api('/api/consultations/' + f.dataset.customer, { body: {
      skin_type: f.skin_type.value, medications: f.medications.value, notes: f.notes.value,
      contraindications: ticks, customer_confirmed: f.confirmed.checked, outcome: lastOutcome } });
    T.closeModal();
    toast(r.message, r.outcome !== 'ok');
    if (consultResolve) { var res = consultResolve; consultResolve = null; res(r.outcome === 'ok'); }
    else refreshCustomer();
  };

  T.actions['x-consult'] = async function () {
    var c = T.state.customer;
    try {
      await X.consultation({ customer_id: c.id, name: c.name, skin_type: c.skin_type, medications: c.medications, contraindications: c.contraindications });
    } catch (e) { fail(e); }
  };

  // ===================================================================== 60 sessions a year
  X.sessionLimit = function (info) {
    return new Promise(function (resolve) {
      var m = T.openModal('60 sessions in 12 months',
        '<div class="alert warn"><b>' + esc(info.name) + '</b> has had <b>' + info.count + '</b> sunbed sessions in the last 12 months.</div>' +
        '<p class="mb">Before carrying on, tell the customer that frequent sunbed use increases the risk of skin cancer and ' +
        'skin damage, and suggest they cut down. Ask if they still want to continue.</p>' +
        '<p class="muted small mb">Their answer is recorded with your name. You won\'t be asked again for this customer for 12 months.</p>' +
        '<div class="form-actions"><button class="btn btn-ghost" data-x-limit="no">Customer chose not to tan</button>' +
        '<button class="btn" data-x-limit="yes">Advised – customer wants to continue</button></div>', { noFocus: true });
      var answered = false;
      watchClose(m, function () { if (!answered) { answered = true; resolve(false); } });
      m.addEventListener('click', function (e) {
        var b = e.target.closest('[data-x-limit]');
        if (!b && !e.target.closest('[data-action=close-modal]')) return;
        e.stopPropagation();
        answered = true;
        T.closeModal();
        var yes = !!b && b.dataset.xLimit === 'yes';
        if (b && !yes && has('refusals')) api('/api/refusals', { body: { reason: 'Over 60 sessions - declined', customer_id: info.customer_id } }).catch(function () {});
        resolve(yes);
      });
    });
  };

  // ===================================================================== refusals
  function refusalForm(customer) {
    return '<form data-form="x-refusal"' + (customer ? ' data-customer="' + customer.id + '"' : '') + '>' +
      '<p class="muted mb">Record every time you refuse someone a sunbed – it shows the council the salon follows the law.</p>' +
      (customer ? '<p class="mb">Customer: <b>' + esc(customer.name) + '</b></p>'
                : '<label class="field"><span>Name (or a description if they wouldn\'t give one)</span><input type="text" name="customer_name" maxlength="80"></label>') +
      '<div class="form-grid"><label class="field"><span>Reason</span><select name="reason">' +
      ['No photo ID', 'Under 18', 'Skin type 1', 'Health / medication', 'Sunburnt or skin damage', 'Over 60 sessions - declined', 'Under the influence', 'Other']
        .map(function (r) { return '<option>' + esc(r) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Salon</span><select name="shop">' + shopOptions(T.shopForNew() || (customer && customer.shop)) + '</select></label></div>' +
      '<label class="field"><span>What happened (optional)</span><input type="text" name="detail" maxlength="300" placeholder="e.g. looked under 18, no ID, left"></label>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Log refusal</button></div></form>';
  }
  T.actions['refusal-new'] = function (el) {
    var c = el && el.dataset.customer && T.state.customer && T.state.customer.id === Number(el.dataset.customer) ? T.state.customer : null;
    T.openModal('Log a refusal', refusalForm(c));
  };
  T.forms['x-refusal'] = async function (f) {
    var r = await api('/api/refusals', { body: { reason: f.reason.value, detail: f.detail.value, shop: f.shop.value,
      customer_id: f.dataset.customer ? Number(f.dataset.customer) : null, customer_name: f.customer_name ? f.customer_name.value : '' } });
    T.closeModal(); toast(r.message);
  };
  T.actions['refusals'] = async function () {
    try {
      var r = await api('/api/refusals?days=365');
      T.closeAllModals();
      T.openModal('Refusals log', '<div class="row-inline mb"><span class="muted small">The last 12 months. Councils may ask to see this.</span><span class="spacer"></span>' +
        '<button class="btn btn-sm" data-action="refusal-new">Log a refusal</button>' +
        (T.isAdmin() ? '<a class="btn btn-sm btn-ghost" href="/api/refusals/export" download>Download (Excel)</a>' : '') + '</div>' +
        (r.refusals.length ? '<div class="scroll"><table class="data"><thead><tr><th>When</th><th>Salon</th><th>Customer</th><th>Reason</th><th>Details</th><th>Staff</th></tr></thead><tbody>' +
          r.refusals.map(function (x) {
            return '<tr><td class="nowrap">' + T.fmtDateTime(x.at) + '</td><td>' + esc(x.shop || '') + '</td><td>' + esc(x.customer_name || '') + '</td>' +
              '<td><span class="tag bad">' + esc(x.reason) + '</span></td><td class="muted">' + esc(x.detail || '') + '</td><td>' + esc(x.staff || '') + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '<div class="empty">No refusals logged.</div>'), { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  };

  // ===================================================================== bed hours and tubes
  T.actions['bed-hours'] = async function () {
    try {
      var r = await api('/api/bed-hours');
      T.closeAllModals();
      var shops = [];
      r.beds.forEach(function (b) { if (shops.indexOf(b.shop) < 0) shops.push(b.shop); });
      T.openModal('Bed hours & tubes',
        '<p class="muted mb">Hours are added up from finished sessions. When tubes are changed, record it here and the count starts again. ' +
        'Tubes are due at <b>' + r.tube_life_hours + ' hours</b> unless a bed has its own setting – check the manufacturer\'s guide.</p>' +
        shops.map(function (s) {
          return '<div class="section-label">' + esc(s || '') + '</div><div class="scroll"><table class="data"><thead><tr><th>Bed</th><th class="num">Since tube change</th><th>Tube life</th><th>Last change</th><th class="num">All time</th><th></th></tr></thead><tbody>' +
            r.beds.filter(function (b) { return b.shop === s; }).map(function (b) {
              var cls = b.status === 'due' ? 'bad' : b.status === 'soon' ? 'warn' : 'ok';
              return '<tr><td>' + esc(T.shortBed(b.name)) + '</td>' +
                '<td class="num"><b>' + hours(b.hours_since_change) + '</b> <span class="tag ' + cls + '">' + (b.status === 'due' ? 'Due' : b.status === 'soon' ? 'Soon' : b.percent + '%') + '</span></td>' +
                '<td>' + b.tube_life_hours + ' h' + (b.custom_life ? ' <span class="muted small">(own)</span>' : '') + '</td>' +
                '<td>' + (b.last_change ? ukDate(b.last_change) : '<span class="muted">Not recorded</span>') + '</td>' +
                '<td class="num muted">' + hours(b.total_hours) + '</td>' +
                '<td class="nowrap"><button class="btn btn-sm" data-action="x-tube-change" data-id="' + b.room_id + '" data-name="' + esc(b.name) + '">Tubes changed</button>' +
                (T.isAdmin() ? ' <button class="btn btn-sm btn-ghost" data-action="x-tube-life" data-id="' + b.room_id + '" data-name="' + esc(b.name) + '" data-life="' + b.tube_life_hours + '">Life</button>' : '') + '</td></tr>';
            }).join('') + '</tbody></table></div>';
        }).join('') +
        (T.isAdmin() ? '<div class="form-actions start mt"><button class="btn btn-ghost btn-sm" data-action="x-tube-life" data-life="' + r.tube_life_hours + '">Tube life for all beds</button></div>' : '') +
        '<div class="section-label">Tube changes</div>' +
        (r.changes.length ? '<div class="scroll"><table class="data"><thead><tr><th>Date</th><th>Bed</th><th class="num">Hours then</th><th>Tubes</th><th>By</th><th>Notes</th></tr></thead><tbody>' +
          r.changes.map(function (c) {
            return '<tr><td>' + ukDate(c.changed_on) + '</td><td>' + esc(c.room_name) + '</td><td class="num">' + (c.hours_at_change != null ? hours(c.hours_at_change) : '') + '</td>' +
              '<td>' + esc(c.tube_type || '') + '</td><td>' + esc(c.changed_by || '') + '</td><td class="muted">' + esc(c.notes || '') + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '<div class="empty">No tube changes recorded yet.</div>'),
        { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  };
  T.actions['x-tube-change'] = function (el) {
    T.openModal('Tubes changed – ' + el.dataset.name, '<form data-form="x-tube-change" data-id="' + el.dataset.id + '">' +
      '<div class="form-grid"><label class="field"><span>Date changed</span><input type="date" name="changed_on" value="' + today() + '" max="' + today() + '" required></label>' +
      '<label class="field"><span>Tubes fitted (make / type)</span><input type="text" name="tube_type" maxlength="80"></label></div>' +
      '<label class="field"><span>Notes</span><input type="text" name="notes" maxlength="300" placeholder="e.g. engineer, starters replaced"></label>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Record tube change</button></div></form>');
  };
  T.forms['x-tube-change'] = async function (f) {
    var r = await api('/api/bed-hours/' + f.dataset.id + '/tube-change', { body: { changed_on: f.changed_on.value, tube_type: f.tube_type.value, notes: f.notes.value } });
    toast(r.message); T.actions['bed-hours']();
  };
  T.actions['x-tube-life'] = function (el) {
    T.openModal(el.dataset.id ? 'Tube life – ' + el.dataset.name : 'Tube life for all beds', '<form data-form="x-tube-life"' + (el.dataset.id ? ' data-id="' + el.dataset.id + '"' : '') + '>' +
      '<label class="field"><span>Hours before tubes are due</span><input type="number" name="hours" min="50" max="5000" value="' + esc(el.dataset.life) + '" required></label>' +
      '<p class="muted small">Use the hours from the tube or bed manufacturer.</p>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>');
  };
  T.forms['x-tube-life'] = async function (f) {
    await api('/api/bed-hours/settings', { method: 'PUT', body: { tube_life_hours: Number(f.hours.value), room_id: f.dataset.id ? Number(f.dataset.id) : null } });
    toast('Saved'); T.actions['bed-hours']();
  };

  // ===================================================================== data clean-up
  T.actions['retention'] = async function () {
    try {
      var r = await api('/api/retention');
      T.closeAllModals();
      T.openModal('Data clean-up',
        '<p class="muted mb">Data protection law says you shouldn\'t keep people\'s details longer than you need them. These customers haven\'t ' +
        'visited or bought anything for <b>' + r.years + ' years</b> and have no minutes or package left. Removing them deletes their name, phone, email, ' +
        'address, date of birth and health answers, but keeps the anonymous session and sales records (for your accounts and council checks).</p>' +
        '<form data-form="x-retention-years" class="row-inline mb"><label class="field"><span>Keep details for (years)</span>' +
        '<input type="number" name="years" min="3" max="10" value="' + r.years + '"></label><button class="btn btn-ghost" type="submit">Save</button></form>' +
        '<p class="small mb">' + r.count + ' customer(s) can be removed · ' + r.already_removed + ' removed so far.</p>' +
        (r.customers.length ? '<form data-form="x-anonymise"><div class="scroll"><table class="data"><thead><tr><th><input type="checkbox" data-x-all></th><th>Customer</th><th>Phone</th><th>Salon</th><th>Last seen</th></tr></thead><tbody>' +
          r.customers.map(function (c) {
            return '<tr><td><input type="checkbox" name="cid" value="' + c.id + '"></td><td>#' + esc(c.customer_number || c.id) + ' ' + esc(c.name) + '</td>' +
              '<td>' + esc(c.phone || '') + '</td><td>' + esc(c.shop || '') + '</td><td>' + (c.last_seen ? T.fmtDate(c.last_seen) : '') + '</td></tr>';
          }).join('') + '</tbody></table></div><div class="error-text" data-error></div>' +
          '<div class="form-actions"><button class="btn btn-danger" type="submit">Remove details of ticked customers</button></div></form>'
          : '<div class="empty">Nobody to remove.</div>'), { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  };
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-x-all]')) {
      e.target.closest('form').querySelectorAll('input[name=cid]').forEach(function (c) { c.checked = e.target.checked; });
    }
  });
  T.forms['x-retention-years'] = async function (f) {
    await api('/api/retention/settings', { method: 'PUT', body: { years: Number(f.years.value) } });
    toast('Saved'); T.actions['retention']();
  };
  T.forms['x-anonymise'] = async function (f) {
    var ids = Array.prototype.map.call(f.querySelectorAll('input[name=cid]:checked'), function (c) { return Number(c.value); });
    if (!ids.length) throw new Error('Tick the customers to remove');
    if (!await T.confirmBox('Remove personal details', 'Remove the personal details of <b>' + ids.length + '</b> customer(s)? This can\'t be undone.', 'Remove', true)) return;
    var r = await api('/api/retention/anonymise', { body: { customer_ids: ids } });
    toast(r.message); T.actions['retention']();
  };

  // ===================================================================== 2-step sign-in
  async function open2fa(forced) {
    var s = await api('/api/2fa');
    T.closeAllModals();
    if (s.enabled) {
      T.openModal('2-step sign-in', '<p class="ok-text mb"><b>2-step sign-in is on</b> for your account.</p>' +
        '<p class="muted small mb">You have ' + s.recovery_left + ' recovery code(s) left. If you lose your phone, use a recovery code instead of the 6-digit code, ' +
        'or ask a manager to reset it.</p>' +
        (s.required && s.role === 'admin' ? '<p class="muted small">It\'s compulsory for managers at your salon.</p>' :
          '<form data-form="x-2fa-off"><label class="field"><span>To turn it off, enter your password</span><input type="password" name="password" required autocomplete="current-password"></label>' +
          '<div class="error-text" data-error></div><div class="form-actions"><button class="btn btn-danger" type="submit">Turn off</button></div></form>'), { noFocus: true });
      return;
    }
    var start = await api('/api/2fa/start', { method: 'POST' });
    T.openModal('Set up 2-step sign-in',
      (forced ? '<div class="alert warn">Your salon asks managers to use 2-step sign-in. Please set it up to carry on.</div>' : '') +
      '<p class="mb">Signing in will need your password <b>and</b> a 6-digit code from an app on your phone, so a stolen password isn\'t enough.</p>' +
      '<ol class="steps small mb"><li>Install an authenticator app (Google Authenticator, Microsoft Authenticator or Authy).</li>' +
      '<li>In the app, add an account and scan this code:</li></ol>' +
      (start.qr ? '<div class="x-qr"><img src="' + start.qr + '" alt="QR code for the authenticator app"></div>' : '') +
      '<p class="muted small center">Can\'t scan? Type this key into the app: <b class="x-key">' + esc(start.secret) + '</b></p>' +
      '<form data-form="x-2fa-confirm"><label class="field"><span>3. Type the 6-digit code the app shows</span>' +
      '<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required></label>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Turn on</button></div></form>', { noFocus: !!start.qr });
    if (forced) { var close = T.topModal().querySelector('.modal-close'); if (close) close.classList.add('hidden'); }
  }
  T.actions['my-2fa'] = function () { open2fa(false).catch(fail); };
  T.forms['x-2fa-confirm'] = async function (f) {
    var r = await api('/api/2fa/confirm', { body: { code: f.code.value } });
    T.closeAllModals();
    T.openModal('Recovery codes', '<p class="ok-text mb"><b>2-step sign-in is on.</b></p>' +
      '<p class="mb">Write these recovery codes down and keep them somewhere safe. Each one works once if you lose your phone. They won\'t be shown again.</p>' +
      '<div class="x-codes">' + r.recovery_codes.map(function (c) { return '<code>' + esc(c) + '</code>'; }).join('') + '</div>' +
      '<div class="form-actions"><button class="btn" data-action="x-reload">I\'ve saved them</button></div>', { noFocus: true });
  };
  T.actions['x-reload'] = function () { window.location.reload(); };
  T.forms['x-2fa-off'] = async function (f) {
    var r = await api('/api/2fa/disable', { body: { password: f.password.value } });
    T.closeAllModals(); toast(r.message);
  };
  T.actions['twofa-reset'] = async function (el) {
    if (!await T.confirmBox('Reset 2-step sign-in', 'Turn off 2-step sign-in for <b>' + esc(el.dataset.name) + '</b> (for example if they lost their phone)? They\'ll be signed out.', 'Reset', true)) return;
    try { var r = await api('/api/2fa/reset/' + el.dataset.id, { method: 'POST' }); toast(r.message); T.closeAllModals(); }
    catch (e) { fail(e); }
  };
  T.actions['security-settings'] = async function () {
    try {
      var s = await api('/api/2fa');
      T.closeAllModals();
      T.openModal('Sign-in security', '<form data-form="x-2fa-require">' +
        '<label class="check"><input type="checkbox" name="require"' + (s.required ? ' checked' : '') + '> <span><b>Managers must use 2-step sign-in</b><br>' +
        '<span class="muted small">Managers can see all customer data and change settings, so this is strongly recommended. ' +
        'Staff can turn it on for themselves from their name menu.</span></span></label>' +
        (s.enabled ? '' : '<div class="alert warn">Turn it on for your own account first (your name → 2-step sign-in).</div>') +
        '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>', { noFocus: true });
    } catch (e) { fail(e); }
  };
  T.forms['x-2fa-require'] = async function (f) {
    await api('/api/2fa/settings', { method: 'PUT', body: { require_managers: f.require.checked } });
    T.closeModal(); toast('Saved');
  };

  // ===================================================================== bookings
  function statusLabel(s) { return { booked: 'Booked', arrived: 'Arrived', no_show: 'No-show', cancelled: 'Cancelled' }[s] || s; }
  function statusTag(s) { return '<span class="tag ' + ({ booked: '', arrived: 'ok', no_show: 'bad', cancelled: 'muted' }[s] || '') + '">' + statusLabel(s) + '</span>'; }

  async function loadTodayBookings() {
    if (!has('online_booking')) return;
    try {
      var site = T.state.site;
      var r = await api('/api/bookings?day=' + today() + (site && site !== 'all' ? '&shop=' + encodeURIComponent(site) : ''));
      var now = new Date(), hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      var list = r.bookings.filter(function (b) { return b.status === 'booked'; });
      document.getElementById('bookingCount').textContent = list.length;
      document.getElementById('bookingList').innerHTML = list.length ? list.map(function (b) {
        var late = b.start_at.slice(11, 16) < hm;
        return '<div class="list-item' + (late ? ' ready' : '') + '"><div class="row"><b>' + esc(b.start_at.slice(11, 16)) + ' ' + esc(b.customer_name || '') + '</b>' +
          '<span class="muted small">' + b.minutes + ' min</span></div>' +
          '<div class="muted small">' + esc(b.shop) + (b.bed_type ? ' · ' + esc(b.bed_type) : '') + (b.source === 'online' ? ' · booked online' : '') + '</div>' +
          '<div class="actions"><button class="btn btn-sm" data-action="x-booking-status" data-id="' + b.id + '" data-status="arrived">Arrived</button>' +
          '<button class="btn btn-sm btn-ghost" data-action="x-booking-status" data-id="' + b.id + '" data-status="no_show">No-show</button>' +
          (b.customer_id ? '<button class="btn btn-sm btn-ghost" data-action="open-customer" data-id="' + b.customer_id + '">Open</button>' : '') + '</div></div>';
      }).join('') : '<div class="empty">No more bookings today</div>';
    } catch (e) { /* ignore blips */ }
  }

  async function openBookings(day) {
    day = day || today();
    var r = await api('/api/bookings?day=' + day);
    T.closeAllModals();
    var shops = T.shops();
    T.openModal('Bookings', '<div class="row-inline mb"><input type="date" value="' + day + '" data-x-booking-day>' +
      '<button class="btn" data-action="x-book-customer" data-pick="1">New booking</button></div>' +
      shops.map(function (s) {
        var list = r.bookings.filter(function (b) { return b.shop === s; });
        return '<div class="section-label">' + esc(s) + '</div>' + (list.length ? '<table class="data"><tbody>' + list.map(function (b) {
          return '<tr><td class="nowrap"><b>' + esc(b.start_at.slice(11, 16)) + '</b></td><td>' + esc(b.customer_name || '') + (b.customer_number ? ' <span class="muted small">#' + esc(b.customer_number) + '</span>' : '') + '</td>' +
            '<td>' + esc(b.bed_type || 'Any bed') + ' · ' + b.minutes + ' min</td><td>' + statusTag(b.status) + (b.source === 'online' ? ' <span class="muted small">online</span>' : '') + '</td>' +
            '<td class="nowrap">' + (b.status === 'booked'
              ? '<button class="btn btn-sm" data-action="x-booking-status" data-id="' + b.id + '" data-status="arrived" data-day="' + day + '">Arrived</button> ' +
                '<button class="btn btn-sm btn-ghost" data-action="x-booking-status" data-id="' + b.id + '" data-status="no_show" data-day="' + day + '">No-show</button> ' +
                '<button class="btn btn-sm btn-danger" data-action="x-booking-status" data-id="' + b.id + '" data-status="cancelled" data-day="' + day + '">Cancel</button>'
              : '<button class="btn btn-sm btn-ghost" data-action="x-booking-status" data-id="' + b.id + '" data-status="booked" data-day="' + day + '">Undo</button>') + '</td></tr>';
        }).join('') + '</tbody></table>' : '<div class="empty">No bookings</div>');
      }).join(''), { wide: true, noFocus: true });
  }
  T.actions['bookings'] = function () { openBookings().catch(fail); };
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-x-booking-day]')) openBookings(e.target.value).catch(fail);
  });
  T.actions['x-booking-status'] = async function (el) {
    try {
      var r = await api('/api/bookings/' + el.dataset.id + '/status', { body: { status: el.dataset.status } });
      toast(r.message);
      if (el.dataset.day) openBookings(el.dataset.day).catch(fail);
      loadTodayBookings(); T.loadWaitlist(true);
    } catch (e) { fail(e); }
  };

  function bookingForm(customer) {
    var shop = T.shopForNew() || (customer && customer.shop) || T.shops()[0];
    return '<form data-form="x-book">' +
      (customer ? '<input type="hidden" name="customer_id" value="' + customer.id + '"><p class="mb">Customer: <b>' + esc(customer.name) + '</b></p>'
        : '<input type="hidden" name="customer_id"><label class="field"><span>Customer</span><input type="search" data-x-cust-search placeholder="Name, phone or number" autocomplete="off"></label>' +
          '<div data-x-cust-results class="mb"></div>') +
      '<div class="form-grid"><label class="field"><span>Salon</span><select name="shop">' + shopOptions(shop) + '</select></label>' +
      '<label class="field"><span>Date</span><input type="date" name="day" value="' + today() + '" min="' + today() + '"></label>' +
      '<label class="field"><span>Bed</span><select name="bed_type"><option value="">Any bed</option><option>Stand-up</option><option>Lay-down</option></select></label>' +
      '<label class="field"><span>Minutes</span><input type="number" name="minutes" min="1" max="' + T.rules().max_session_minutes + '" value="12"></label></div>' +
      '<input type="hidden" name="time"><div class="section-label">Free times</div><div class="x-slots" data-x-slots><span class="muted small">Loading…</span></div>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Book</button></div></form>';
  }
  async function loadSlots(f) {
    var box = f.querySelector('[data-x-slots]');
    f.time.value = '';
    try {
      var r = await api('/api/public/booking-slots?shop=' + encodeURIComponent(f.shop.value) + '&day=' + f.day.value +
        '&minutes=' + (Number(f.minutes.value) || 12) + '&bed_type=' + encodeURIComponent(f.bed_type.value));
      box.innerHTML = r.slots.length ? r.slots.map(function (t) {
        return '<button type="button" class="btn btn-sm btn-ghost" data-action="x-slot" data-time="' + t + '">' + t + '</button>';
      }).join('') : '<span class="muted small">No free times that day (closed, or fully booked).</span>';
    } catch (e) { box.innerHTML = '<span class="error-text">' + esc(e.message) + '</span>'; }
  }
  T.actions['x-book-customer'] = function (el) {
    var c = el && el.dataset.pick ? null : T.state.customer;
    var m = T.openModal('Book a bed', bookingForm(c), { noFocus: !!c });
    loadSlots(m.querySelector('form'));
  };
  T.actions['x-slot'] = function (el) {
    var f = el.closest('form');
    f.querySelectorAll('[data-action=x-slot]').forEach(function (b) { b.classList.add('btn-ghost'); });
    el.classList.remove('btn-ghost');
    f.time.value = el.dataset.time;
  };
  T.actions['x-pick-cust'] = function (el) {
    var f = el.closest('form');
    f.customer_id.value = el.dataset.id;
    f.querySelector('[data-x-cust-search]').value = el.dataset.name;
    f.querySelector('[data-x-cust-results]').innerHTML = '<span class="ok-text small">' + esc(el.dataset.name) + ' chosen</span>';
  };
  document.addEventListener('change', function (e) {
    var f = e.target.closest('form[data-form=x-book]');
    if (f && ['shop', 'day', 'bed_type', 'minutes'].indexOf(e.target.name) >= 0) loadSlots(f);
  });
  var custTimer = null;
  document.addEventListener('input', function (e) {
    if (!e.target.matches('[data-x-cust-search]')) return;
    var q = e.target.value.trim(), f = e.target.closest('form'), box = f.querySelector('[data-x-cust-results]');
    f.customer_id.value = '';
    clearTimeout(custTimer);
    if (q.length < 2) { box.innerHTML = ''; return; }
    custTimer = setTimeout(async function () {
      try {
        var list = await api('/api/customers?q=' + encodeURIComponent(q));
        box.innerHTML = list.length ? list.slice(0, 6).map(function (c) {
          return '<button type="button" class="btn btn-sm btn-ghost" data-action="x-pick-cust" data-id="' + c.id + '" data-name="' + esc(c.name) + '">' +
            esc(c.name) + ' <span class="muted small">' + esc(c.phone || '') + '</span></button>';
        }).join(' ') : '<span class="muted small">No customer found</span>';
      } catch (err) { box.innerHTML = ''; }
    }, 250);
  });
  T.forms['x-book'] = async function (f) {
    if (!f.customer_id.value) throw new Error('Choose the customer');
    if (!f.time.value) throw new Error('Pick a time');
    var r = await api('/api/bookings', { body: { customer_id: Number(f.customer_id.value), shop: f.shop.value, day: f.day.value,
      time: f.time.value, minutes: Number(f.minutes.value), bed_type: f.bed_type.value || null } });
    T.closeModal(); toast(r.message); loadTodayBookings();
  };

  T.actions['booking-settings'] = async function () {
    try {
      var r = await api('/api/bookings?day=' + today());
      var s = r.settings, days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      T.closeAllModals();
      T.openModal('Online booking settings', '<form data-form="x-booking-settings">' +
        '<p class="muted mb">Customers book from "Check my minutes" on the customer page. A booking holds a bed of the chosen type; walk-ins still use any free bed.</p>' +
        '<div class="form-grid"><label class="field"><span>Times every (minutes)</span><input type="number" name="slot_minutes" min="5" max="60" value="' + s.slot_minutes + '"></label>' +
        '<label class="field"><span>Book up to (days ahead)</span><input type="number" name="days_ahead" min="1" max="60" value="' + s.days_ahead + '"></label>' +
        '<label class="field"><span>Cleaning time after each session (minutes)</span><input type="number" name="clean_minutes" min="0" max="30" value="' + s.clean_minutes + '"></label>' +
        '<label class="field"><span>Shortest notice (minutes)</span><input type="number" name="min_notice_minutes" min="0" max="1440" value="' + s.min_notice_minutes + '"></label></div>' +
        r.shops.map(function (sh) {
          return '<div class="section-label">' + esc(sh.name) + ' – opening times (leave blank if closed)</div><div class="x-hours">' +
            days.map(function (d, i) {
              var v = (sh.open_times || {})[String(i)] || ['', ''];
              return '<label>' + d + '</label><input type="time" data-shop="' + esc(sh.name) + '" data-day="' + i + '" data-end="0" value="' + esc(v[0] || '') + '">' +
                '<input type="time" data-shop="' + esc(sh.name) + '" data-day="' + i + '" data-end="1" value="' + esc(v[1] || '') + '">';
            }).join('') + '</div>';
        }).join('') +
        '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>', { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  };
  T.forms['x-booking-settings'] = async function (f) {
    var open = {};
    f.querySelectorAll('input[data-shop]').forEach(function (i) {
      var s = i.dataset.shop, d = i.dataset.day;
      open[s] = open[s] || {};
      open[s][d] = open[s][d] || ['', ''];
      open[s][d][Number(i.dataset.end)] = i.value;
    });
    Object.keys(open).forEach(function (s) { Object.keys(open[s]).forEach(function (d) { if (!open[s][d][0] || !open[s][d][1]) open[s][d] = null; }); });
    await api('/api/bookings/settings', { method: 'PUT', body: { slot_minutes: Number(f.slot_minutes.value), days_ahead: Number(f.days_ahead.value),
      clean_minutes: Number(f.clean_minutes.value), min_notice_minutes: Number(f.min_notice_minutes.value), open_times: open } });
    T.closeModal(); toast('Booking settings saved');
  };

  // ===================================================================== gift vouchers
  function voucherStatus(v) {
    var cls = { active: 'ok', used: 'muted', void: 'bad', expired: 'warn' }[v.status] || '';
    return '<span class="tag ' + cls + '">' + esc(v.status.charAt(0).toUpperCase() + v.status.slice(1)) + '</span>';
  }
  async function openVouchers(q) {
    var r = await api('/api/vouchers' + (q ? '?q=' + encodeURIComponent(q) : ''));
    T.closeAllModals();
    T.openModal('Gift vouchers',
      '<div class="row-inline mb"><button class="btn" data-action="x-voucher-sell">Sell a voucher</button>' +
      '<form data-form="x-voucher-find" class="row-inline"><input type="search" name="q" value="' + esc(q || '') + '" placeholder="Code or name"><button class="btn btn-ghost" type="submit">Find</button></form></div>' +
      '<p class="muted small mb">Not yet used: <b>' + money(r.outstanding_value) + '</b> on ' + r.outstanding_count + ' voucher(s). ' +
      'To use a voucher, open the customer and press <b>Use a gift voucher</b>.</p>' +
      (r.vouchers.length ? '<div class="scroll"><table class="data"><thead><tr><th>Code</th><th class="num">Value</th><th class="num">Left</th><th>Status</th><th>For</th><th>Sold</th><th>Expires</th><th></th></tr></thead><tbody>' +
        r.vouchers.map(function (v) {
          return '<tr><td class="nowrap"><b>' + esc(v.code) + '</b></td><td class="num">' + money(v.value) + '</td><td class="num">' + money(v.balance) + '</td><td>' + voucherStatus(v) + '</td>' +
            '<td>' + esc(v.recipient || v.bought_by || '') + '</td><td>' + T.fmtDate(v.sold_at) + '</td><td>' + (v.expires_on ? ukDate(v.expires_on) : '') + '</td>' +
            '<td class="nowrap"><a class="btn btn-sm btn-ghost" href="/api/vouchers/' + encodeURIComponent(v.code) + '/print" target="_blank" rel="noopener">Print</a>' +
            (T.isAdmin() && v.status === 'active' ? ' <button class="btn btn-sm btn-danger" data-action="x-voucher-void" data-code="' + esc(v.code) + '">Cancel</button>' : '') + '</td></tr>';
        }).join('') + '</tbody></table></div>' : '<div class="empty">No vouchers yet.</div>'), { wide: true, noFocus: true });
  }
  T.actions['vouchers'] = function () { openVouchers().catch(fail); };
  T.forms['x-voucher-find'] = async function (f) { await openVouchers(f.q.value.trim()); };
  T.actions['x-voucher-sell'] = function () {
    T.openModal('Sell a gift voucher', '<form data-form="x-voucher-sell"><div class="form-grid">' +
      '<label class="field"><span>Value (£)</span><input type="number" name="value" min="1" max="1000" step="0.01" required></label>' +
      '<label class="field"><span>Paid by</span><select name="payment_method"><option>Card</option><option>Cash</option></select></label>' +
      '<label class="field"><span>Bought by</span><input type="text" name="bought_by" maxlength="80"></label>' +
      '<label class="field"><span>For (name on voucher)</span><input type="text" name="recipient" maxlength="80"></label>' +
      '<label class="field"><span>Salon</span><select name="shop">' + shopOptions(T.shopForNew()) + '</select></label>' +
      '<label class="field"><span>Valid for (months)</span><input type="number" name="expires_months" min="6" max="60" value="12"></label></div>' +
      '<p class="muted small">The money counts as a sale today. Using the voucher later adds courses without counting the money again.</p>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Sell voucher</button></div></form>');
  };
  T.forms['x-voucher-sell'] = async function (f) {
    var r = await api('/api/vouchers', { body: { value: Number(f.value.value), payment_method: f.payment_method.value, bought_by: f.bought_by.value,
      recipient: f.recipient.value, shop: f.shop.value, expires_months: Number(f.expires_months.value) } });
    T.closeAllModals();
    T.openModal('Voucher sold', '<p class="mb">' + esc(r.message) + '</p><p class="x-big-code">' + esc(r.code) + '</p>' +
      '<p class="muted small mb">Valid until ' + ukDate(r.expires_on) + '.</p><div class="form-actions">' +
      '<a class="btn" href="/api/vouchers/' + encodeURIComponent(r.code) + '/print" target="_blank" rel="noopener">Print voucher</a></div>', { noFocus: true });
  };
  T.actions['x-voucher-void'] = async function (el) {
    if (!await T.confirmBox('Cancel voucher', 'Cancel voucher <b>' + esc(el.dataset.code) + '</b>? It can\'t be used afterwards.', 'Cancel voucher', true)) return;
    try { var r = await api('/api/vouchers/' + encodeURIComponent(el.dataset.code) + '/void', { method: 'POST' }); toast(r.message); openVouchers(); }
    catch (e) { fail(e); }
  };
  T.actions['x-redeem-start'] = function () {
    var c = T.state.customer;
    var prods = (T.state.products || []).filter(function (p) { return p.active !== 0; });
    T.openModal('Use a gift voucher – ' + c.name, '<form data-form="x-voucher-redeem">' +
      '<label class="field"><span>Voucher code</span><input type="text" name="code" required placeholder="GV-XXXX-XXXX" autocapitalize="characters"></label>' +
      '<div data-x-voucher-info class="small mb"></div>' +
      '<label class="field"><span>Add this to their account</span><select name="product_id" required>' +
      prods.map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + ' – ' + money(p.price) + '</option>'; }).join('') + '</select></label>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Use voucher</button></div></form>');
  };
  document.addEventListener('change', async function (e) {
    var f = e.target.closest('form[data-form=x-voucher-redeem]');
    if (!f || e.target.name !== 'code' || !e.target.value.trim()) return;
    var box = f.querySelector('[data-x-voucher-info]');
    try {
      var v = await api('/api/vouchers/' + encodeURIComponent(e.target.value.trim()));
      box.innerHTML = voucherStatus(v) + ' ' + money(v.balance) + ' left of ' + money(v.value) + (v.expires_on ? ' · expires ' + ukDate(v.expires_on) : '');
    } catch (err) { box.innerHTML = '<span class="error-text">' + esc(err.message) + '</span>'; }
  });
  T.forms['x-voucher-redeem'] = async function (f) {
    var c = T.state.customer;
    var r = await api('/api/vouchers/' + encodeURIComponent(f.code.value.trim()) + '/redeem', { body: { customer_id: c.id, product_id: Number(f.product_id.value), shop: T.shopForNew() || c.shop } });
    toast(r.message); T.openCustomer(c.id);
  };

  // ===================================================================== unused minutes report
  T.actions['minutes-report'] = async function () {
    try {
      var r = await api('/api/reports/minutes');
      T.closeAllModals();
      T.openModal('Unused minutes', '<p class="muted mb">Minutes customers have paid for but not used yet. You still owe them this tanning, so it isn\'t ' +
        'all profit until it\'s used or expires. ' + (r.price_per_minute ? 'Value is estimated at what a minute has sold for over the last year (' + money(r.price_per_minute) + ' a minute).' : 'The value shows once there are paid sales from the last year to work it out from.') + '</p>' +
        '<div class="stats"><div class="stat"><div class="k">Unused minutes</div><div class="v gold">' + r.minutes.toLocaleString('en-GB') + '</div><div class="muted small">' + r.customers + ' customers</div></div>' +
        '<div class="stat"><div class="k">Worth about</div><div class="v">' + (r.price_per_minute ? money(r.value) : '—') + '</div></div>' +
        '<div class="stat"><div class="k">Electricity to provide them</div><div class="v">' + (r.electricity.total != null ? (r.electricity.complete ? '' : '~') + money(r.electricity.total) : '—') + '</div>' +
          (r.electricity.total != null && r.price_per_minute ? '<div class="muted small">' + money(r.value - r.electricity.total) + ' after electricity</div>' : '<div class="muted small">Add your unit rate below</div>') + '</div>' +
        '<div class="stat"><div class="k">Unlimited packages running</div><div class="v">' + r.active_packages + '</div></div>' +
        '<div class="stat"><div class="k">Owed (minus balances)</div><div class="v">' + r.owed_minutes + '</div><div class="muted small">' + r.owed_customers + ' customers</div></div></div>' +
        (r.vouchers ? '<p class="mb">Gift vouchers not yet used: <b>' + money(r.vouchers.value) + '</b> (' + r.vouchers.count + ')</p>' : '') +
        '<div class="section-label">Expiring soon</div><table class="data"><tbody>' + r.expiring.map(function (x) {
          return '<tr><td>Next ' + x.days + ' days</td><td class="num"><b>' + x.minutes + '</b> min</td><td class="muted">' + x.customers + ' customers</td></tr>';
        }).join('') + '<tr><td>Expired in the last year</td><td class="num">' + r.expired_last_year + ' min</td><td></td></tr></tbody></table>' +
        '<div class="section-label">By salon</div><table class="data"><tbody>' + r.by_shop.map(function (s) {
          return '<tr><td>' + esc(s.shop) + '</td><td class="num"><b>' + s.minutes + '</b> min</td><td class="num">' + money(s.minutes * r.price_per_minute) + '</td>' +
            '<td class="num muted">' + (s.electricity != null ? money(s.electricity) + ' electricity' : '') + '</td><td class="muted">' + s.customers + ' customers</td></tr>';
        }).join('') + '</tbody></table>' + electricitySection(r) +
        '<div class="section-label">Most minutes left</div><div class="scroll"><table class="data"><tbody>' + r.top.map(function (c) {
          return '<tr><td><button class="link-btn" data-action="open-customer" data-id="' + c.id + '">' + esc(c.name) + '</button></td><td>' + esc(c.shop || '') + '</td>' +
            '<td class="num"><b>' + c.minutes + '</b> min</td><td class="muted">next expiry ' + ukDate(c.next_expiry) + '</td></tr>';
        }).join('') + '</tbody></table></div>', { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  };

  // Electricity: each salon's unit rate (what it's paying now) and its beds' average power
  function pence(x) { return (Math.round(x * 10000) / 100).toLocaleString('en-GB', { maximumFractionDigits: 2 }) + 'p'; }
  function electricitySection(r) {
    var e = r.electricity;
    return '<div class="section-label">Electricity</div>' +
      '<p class="muted small mb">Enter the unit rate each salon is paying now (from the latest electricity bill or contract) and the average power of its beds. ' +
      'The report then shows what a minute of tanning costs you in electricity and what the unused minutes will cost to provide.</p>' +
      '<div class="scroll"><table class="data"><thead><tr><th>Salon</th><th class="num">Unit rate</th><th class="num">Bed power</th>' +
      '<th class="num">Per tanning minute</th><th class="num">Beds, last 30 days</th><th></th></tr></thead><tbody>' +
      e.salons.map(function (p) {
        var margin = (p.cost_per_minute != null && r.price_per_minute) ? '<div class="muted small">sells for ' + pence(r.price_per_minute) + '</div>' : '';
        return '<tr><td>' + esc(p.name) + '</td>' +
          '<td class="num">' + (p.unit_rate_p != null ? '<b>' + p.unit_rate_p + 'p</b> per kWh' + (p.unit_rate_updated ? '<div class="muted small">since ' + ukDate(p.unit_rate_updated) + '</div>' : '') : '<span class="muted">Not set</span>') + '</td>' +
          '<td class="num">' + (p.bed_kw != null ? p.bed_kw + ' kW' : '<span class="muted">Not set</span>') + '</td>' +
          '<td class="num">' + (p.cost_per_minute != null ? '<b>' + pence(p.cost_per_minute) + '</b>' + margin : '—') + '</td>' +
          '<td class="num">' + (p.cost_last_30_days != null ? money(p.cost_last_30_days) + '<div class="muted small">' + p.minutes_last_30_days.toLocaleString('en-GB') + ' min</div>' : '—') + '</td>' +
          '<td><button class="btn btn-sm" data-action="x-electricity" data-id="' + p.id + '" data-name="' + esc(p.name) + '" data-rate="' + (p.unit_rate_p != null ? p.unit_rate_p : '') + '" data-kw="' + (p.bed_kw != null ? p.bed_kw : '') + '">' +
          (p.unit_rate_p != null ? 'Change' : 'Add unit rate') + '</button></td></tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="muted small">Bed electricity only, worked out from session times – not lighting, heating or the standing charge.</p>';
  }
  T.actions['x-electricity'] = function (el) {
    T.openModal('Electricity – ' + el.dataset.name, '<form data-form="x-electricity" data-id="' + el.dataset.id + '">' +
      '<div class="form-grid"><label class="field"><span>Unit rate you pay now (pence per kWh)</span><input type="number" name="rate" min="0" max="500" step="0.001" inputmode="decimal" value="' + esc(el.dataset.rate) + '" placeholder="e.g. 24.5" required></label>' +
      '<label class="field"><span>Average bed power (kW)</span><input type="number" name="kw" min="0" max="60" step="0.1" inputmode="decimal" value="' + esc(el.dataset.kw) + '" placeholder="e.g. 9"></label></div>' +
      '<p class="muted small">The unit rate is on your electricity bill or supply contract, in pence per kWh (not the standing charge). If you have day and night rates, use the day rate. ' +
      'Bed power is on each bed\'s rating plate or in its manual – add them up and divide by the number of beds.</p>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>', { noFocus: true });
  };
  T.forms['x-electricity'] = async function (f) {
    var r = await api('/api/settings/electricity', { method: 'PUT', body: { shop_id: Number(f.dataset.id),
      unit_rate_p: f.rate.value === '' ? null : Number(f.rate.value), bed_kw: f.kw.value === '' ? null : Number(f.kw.value) } });
    toast(r.message); T.actions['minutes-report']();
  };

  // ===================================================================== Stripe
  T.actions['stripe-settings'] = async function () {
    try {
      var s = await api('/api/stripe/settings');
      T.closeAllModals();
      T.openModal('Card payments (Stripe)', '<p class="mb">Customers can buy courses from "Check my minutes" and pay by card. The money goes straight into ' +
        'your salon\'s own Stripe account and the minutes are added automatically.</p>' +
        '<ol class="steps small mb"><li>Sign up or log in at stripe.com.</li>' +
        '<li>Developers → API keys: copy the <b>Secret key</b>.</li>' +
        '<li>Developers → Webhooks → Add endpoint. Paste this address and choose the event <b>checkout.session.completed</b>:' +
        '<div class="copy-row mt"><input type="text" readonly value="' + esc(s.webhook_url) + '"></div></li>' +
        '<li>Copy the endpoint\'s <b>Signing secret</b> (starts whsec_).</li></ol>' +
        '<form data-form="x-stripe"><div class="form-grid">' +
        '<label class="field"><span>Secret key ' + (s.has_key ? '(saved' + (s.test_mode ? ' – test mode' : '') + ')' : '') + '</span><input type="password" name="secret_key" placeholder="' + (s.has_key ? 'Leave blank to keep' : 'sk_live_…') + '" autocomplete="off"></label>' +
        '<label class="field"><span>Webhook signing secret ' + (s.has_webhook ? '(saved)' : '') + '</span><input type="password" name="webhook_secret" placeholder="' + (s.has_webhook ? 'Leave blank to keep' : 'whsec_…') + '" autocomplete="off"></label></div>' +
        '<p class="muted small">Courses shown to customers: everything on the price list except single sessions. Use a test key (sk_test_) first to try it.</p>' +
        '<div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>', { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  };
  T.forms['x-stripe'] = async function (f) {
    var r = await api('/api/stripe/settings', { body: { secret_key: f.secret_key.value, webhook_secret: f.webhook_secret.value } });
    toast(r.message); T.actions['stripe-settings']();
  };

  // ===================================================================== start-up
  document.addEventListener('ttc:ready', function (e) {
    var me = e.detail || {};
    if (me.needs_2fa_setup) open2fa(true).catch(fail);
    if (has('online_booking')) {
      loadTodayBookings();
      setInterval(loadTodayBookings, 30000);
      document.addEventListener('click', function (ev) { if (ev.target.closest('[data-action=site]')) setTimeout(loadTodayBookings, 50); });
    }
  });
})();
