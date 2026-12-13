/* Salon staff system - bed board */
(function () {
  'use strict';

  // Salons and rules come from the server (managers change them in Settings)
  var SITES = {};
  var SHOP_NAMES = [];
  var RULES = { max_owed_minutes: 30, package_daily_minutes: 15, minutes_valid_months: 12, max_session_minutes: 30 };
  var SKIN = {
    '1': 'Type 1 – always burns, never tans',
    '2': 'Type 2 – burns easily, tans minimally',
    '3': 'Type 3 – sometimes burns, tans gradually',
    '4': 'Type 4 – rarely burns, tans well',
    '5': 'Type 5 – very rarely burns, tans deeply',
    '6': 'Type 6 – never burns'
  };

  var ID_TYPES = ['Driving licence', 'Passport', 'PASS card', 'Other'];
  function isoDate(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function ukDate(iso) { if (!iso) return ''; var p = String(iso).slice(0, 10).split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }
  function idTypeSelect(name) {
    return '<select name="' + name + '">' + ID_TYPES.map(function (t) { return '<option>' + t + '</option>'; }).join('') + '</select>';
  }

  var state = {
    me: null,
    rooms: [],
    roomsKey: '',
    site: readSite(),
    products: [],
    customer: null,
    waitlist: [],
    waitKey: '',
    searchTimer: null
  };

  // ------------------------------------------------------------------ helpers
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function $(id) { return document.getElementById(id); }
  function money(n) { return '£' + (Number(n) || 0).toFixed(2); }
  function utc(ts) { return ts ? new Date(String(ts).replace(' ', 'T') + 'Z') : null; }
  function fmtDate(ts) { var d = utc(ts); return d ? d.toLocaleDateString('en-GB') : ''; }
  function fmtDateTime(ts) { var d = utc(ts); return d ? d.toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : ''; }
  function shortBed(name) {
    name = String(name);
    var hit = SHOP_NAMES.concat(Object.keys(SITES)).sort(function (a, b) { return b.length - a.length; })
      .find(function (s) { return name.indexOf(s + ' ') === 0; });
    return hit ? name.slice(hit.length + 1) : name;
  }
  function initials(name) { return String(name || '?').replace(/[^A-Za-z\s'-]/g, '').trim().split(/\s+/).filter(Boolean).map(function (p) { return p[0]; }).slice(0, 2).join('').toUpperCase() || '?'; }
  function isAdmin() { return state.me && state.me.role === 'admin'; }
  function readSite() { try { return localStorage.getItem('ttc_site') || 'all'; } catch (e) { return 'all'; } }
  function saveSite(s) { try { localStorage.setItem('ttc_site', s); } catch (e) { /* ignore */ } }
  function shopForNew() { return state.site === 'all' ? null : state.site; }

  async function api(path, opts) {
    opts = opts || {};
    var headers = { 'X-Requested-With': 'fetch' };
    var body;
    if (opts.form) { body = opts.form; }
    else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
    var res = await fetch(path, { method: opts.method || (body ? 'POST' : 'GET'), headers: headers, body: body, credentials: 'same-origin' });
    if (res.status === 401) { window.location.href = '/login'; throw new Error('Please sign in again'); }
    var data = await res.json().catch(function () { return null; });
    if (!res.ok) {
      var d = data && data.detail;
      if (d && typeof d === 'object' && !Array.isArray(d) && d.code) {
        var coded = new Error(d.message || 'Something went wrong'); coded.code = d.code; coded.info = d; throw coded;
      }
      if (Array.isArray(d)) d = 'Please check the form – something is missing or invalid';
      throw new Error(d || 'Something went wrong (' + res.status + ')');
    }
    return data;
  }

  // First session: staff confirm they've seen photo ID showing 18+ (asked once per customer)
  function askIdCheck(info) {
    return new Promise(function (resolve) {
      var age = ageFrom(info.dob);
      var m = openModal('Photo ID – first session',
        '<p class="mb"><b>' + esc(info.name) + '</b> hasn\'t had their ID checked yet. By law they must be <b>18 or over</b> to use a sunbed.</p>' +
        (info.dob ? '<p class="muted mb">Date of birth on file: <b>' + ukDate(info.dob) + '</b> (age ' + age + ') – make sure it matches the ID.</p>'
                  : '<p class="muted mb">No date of birth on file – check the date on the ID shows they\'re 18 or over.</p>') +
        '<label class="field"><span>ID seen</span>' + idTypeSelect('id_type') + '</label>' +
        '<p class="muted small mb">Only needed once – it\'s saved on their profile with your name.</p>' +
        '<div class="form-actions"><button class="btn btn-ghost" data-id-answer="no">No ID – don\'t start</button>' +
        '<button class="btn" data-id-answer="yes">Photo ID seen – 18 or over</button></div>', { noFocus: true });
      m.addEventListener('click', function (e) {
        var b = e.target.closest('[data-id-answer]');
        if (!b && !e.target.closest('[data-action=close-modal]')) return;
        e.stopPropagation();
        var type = m.querySelector('[name=id_type]').value;
        closeModal();
        resolve(b && b.dataset.idAnswer === 'yes' ? type : null);
      });
    });
  }

  function has(feature) { return !!(state.features && state.features.indexOf(feature) >= 0); }
  function stopped(msg) { var s = new Error(msg); s.cancelled = true; return s; }

  // Start a session. The server may ask for checks first (photo ID on a first visit, a consultation,
  // the 60-sessions-a-year advice); each is answered here and the start is tried again.
  async function startWithIdCheck(path, body) {
    var extra = {};
    for (var tries = 0; tries < 6; tries++) {
      try {
        return await api(path, { body: Object.assign({}, body, extra) });
      } catch (e) {
        if (e.code === 'id_check_needed') {
          var type = await askIdCheck(e.info);
          if (!type) {
            if (has('refusals')) api('/api/refusals', { body: { reason: 'No photo ID', customer_id: e.info.customer_id, detail: 'Session not started - no ID shown' } }).catch(function () {});
            throw stopped('Session not started – photo ID is needed first');
          }
          extra.id_type = type;
        } else if (e.code === 'consultation_needed' && window.TTCX) {
          var passed = await window.TTCX.consultation(e.info);
          if (!passed) throw stopped('Session not started – the consultation must be completed and passed first');
        } else if (e.code === 'session_limit' && window.TTCX) {
          var go = await window.TTCX.sessionLimit(e.info);
          if (!go) throw stopped('Session not started');
          extra.limit_ok = true;
        } else {
          throw e;
        }
      }
    }
    throw new Error('Could not start the session – please try again');
  }

  function toast(msg, isError) {
    var t = document.createElement('div');
    t.className = 'toast' + (isError ? ' error' : '');
    t.textContent = msg;
    $('toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, isError ? 6000 : 3500);
  }
  function fail(e) { toast(e.message || String(e), true); }

  // ------------------------------------------------------------------ modals
  function openModal(title, html, opts) {
    opts = opts || {};
    var bd = document.createElement('div');
    bd.className = 'modal-backdrop';
    bd.innerHTML = '<div class="modal' + (opts.wide ? ' wide' : '') + '" role="dialog" aria-modal="true">' +
      '<div class="modal-head"><h2>' + esc(title) + '</h2><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div>' +
      '<div class="modal-body">' + html + '</div></div>';
    bd.addEventListener('mousedown', function (e) { if (e.target === bd) closeModal(); });
    $('modalRoot').appendChild(bd);
    var first = bd.querySelector('input:not([type=hidden]):not([type=checkbox]), select, textarea');
    if (first && !opts.noFocus) setTimeout(function () { first.focus(); }, 30);
    return bd;
  }
  function closeModal() { var root = $('modalRoot'); if (root.lastElementChild) root.lastElementChild.remove(); }
  function closeAllModals() { $('modalRoot').innerHTML = ''; }
  function topModal() { return $('modalRoot').lastElementChild; }

  function confirmBox(title, message, okLabel, danger) {
    return new Promise(function (resolve) {
      var m = openModal(title, '<p>' + message + '</p><div class="form-actions">' +
        '<button class="btn btn-ghost" data-confirm="no">Cancel</button>' +
        '<button class="btn' + (danger ? ' btn-danger' : '') + '" data-confirm="yes">' + esc(okLabel || 'OK') + '</button></div>', { noFocus: true });
      m.addEventListener('click', function (e) {
        var b = e.target.closest('[data-confirm]');
        if (!b && !e.target.closest('[data-action=close-modal]')) return;
        e.stopPropagation();
        closeModal();
        resolve(!!b && b.dataset.confirm === 'yes');
      });
      m.querySelector('[data-confirm=yes]').focus();
    });
  }

  // ------------------------------------------------------------------ board
  async function loadRooms(force) {
    try {
      var rooms = await api('/api/rooms');
      var key = JSON.stringify(rooms);
      if (!force && key === state.roomsKey) return;
      state.rooms = rooms; state.roomsKey = key;
      renderBoard();
    } catch (e) { /* keep last view; connection blips are common */ }
  }

  function visibleSites() { return state.site === 'all' ? SHOP_NAMES : [state.site]; }

  async function loadConfig() {
    var cfg = await api('/api/config');
    SITES = {}; SHOP_NAMES = [];
    cfg.shops.forEach(function (s) { SITES[s.name] = s; SHOP_NAMES.push(s.name); });
    RULES = cfg.rules;
    state.autoApprove = !!cfg.auto_approve_signups;
    state.features = cfg.features || [];
    state.business = cfg.business || '';
    if (cfg.business) {
      var b = document.querySelector('.topbar .brand div');
      if (b) b.innerHTML = esc(cfg.business) + '<small>Staff</small>';
      document.title = 'Bed board | ' + cfg.business;
    }
    document.querySelectorAll('[data-feature]').forEach(function (el) {
      el.classList.toggle('hidden', el.dataset.feature.split(' ').every(function (f) { return !has(f); }));
    });
    if (state.site !== 'all' && SHOP_NAMES.indexOf(state.site) < 0) { state.site = 'all'; saveSite('all'); }
    $('siteSwitch').innerHTML = (SHOP_NAMES.length > 1 ? SHOP_NAMES : []).map(function (n) {
      return '<button data-action="site" data-site="' + esc(n) + '">' + esc(n) + '</button>';
    }).join('') + '<button data-action="site" data-site="all">' + (SHOP_NAMES.length === 2 ? 'Both' : 'All') + '</button>';
  }

  function renderBoard() {
    document.querySelectorAll('#siteSwitch button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.site === state.site);
    });
    $('board').innerHTML = visibleSites().map(function (site) {
      var beds = state.rooms.filter(function (r) { return r.shop === site; });
      var c = { available: 0, occupied: 0 };
      beds.forEach(function (b) { c[b.status] = (c[b.status] || 0) + 1; });
      var info = SITES[site] || {};
      return '<div class="site">' +
        '<div class="site-head"><h2>' + esc(site) + '</h2><div class="counts">' +
          '<span><i class="dot free"></i><b>' + c.available + '</b> free</span>' +
          '<span><i class="dot busy"></i><b>' + c.occupied + '</b> in use</span></div></div>' +
        '<div class="site-info">' + [info.address, info.phone, info.hours].filter(Boolean).map(esc).join(' · ') + '</div>' +
        '<div class="beds">' + beds.map(bedTile).join('') + '</div></div>';
    }).join('');
    tick();
  }

  function bedTile(r) {
    var label = { available: 'Free', occupied: 'In use' }[r.status] || r.status;
    var body = '', actions = '';
    if (r.status === 'occupied') {
      var start = utc(r.started_at);
      var end = start ? start.getTime() + (r.remaining_minutes || 0) * 60000 : Date.now();
      body = '<div class="bed-who" title="' + esc(r.customer_name) + '">' + esc(r.customer_name || 'Customer') + '</div>' +
        '<div class="countdown" data-end="' + end + '" data-room="' + r.id + '">--:--</div>';
      actions = occupiedActions(r.id, end <= Date.now());
    } else {
      var next = nextWaiting(r);
      if (next) {
        body = '<div class="bed-free-note">Next: <b>' + esc(next.customer_name) + '</b> · ' + next.minutes + ' min</div>';
        actions = '<button class="btn btn-sm" data-action="wl-start" data-id="' + next.id + '" data-room="' + r.id + '">Start ' + esc(firstName(next.customer_name)) + '</button>' +
          '<button class="btn btn-sm btn-ghost" data-action="start-bed" data-room="' + r.id + '">Someone else</button>';
      } else {
        body = '<div class="bed-free-note">Ready</div>';
        actions = '<button class="btn btn-sm" data-action="start-bed" data-room="' + r.id + '">Start session</button>';
      }
    }
    var waiting = state.waitlist.filter(function (w) { return w.room_id === r.id; }).length;
    return '<div class="bed ' + esc(r.status) + '">' +
      '<div class="bed-top"><div class="bed-name">' + esc(shortBed(r.name)) + '</div>' +
      '<span class="pill ' + esc(r.status) + '">' + esc(label) + '</span></div>' +
      body + (waiting ? '<div class="waiting-badge">' + waiting + ' waiting</div>' : '') +
      '<div class="bed-actions">' + actions + '</div></div>';
  }

  // While the timer runs: Finish (to end early or fix a mistake). When the time is up the bed needs cleaning.
  function occupiedActions(roomId, timeUp) {
    return (timeUp ? '<button class="btn btn-sm" data-action="clean" data-room="' + roomId + '">Cleaned – bed ready</button>'
                   : '<button class="btn btn-sm" data-action="finish" data-room="' + roomId + '">Finish</button>') +
      '<button class="btn btn-sm btn-ghost" data-action="waitlist" data-room="' + roomId + '">Waiting list</button>';
  }

  function firstName(n) { return String(n || '').trim().split(/\s+/)[0]; }

  // The person waiting longest for this bed, or for any bed at this salon, who is ready for a one-press start
  function nextWaiting(r) {
    var ready = state.waitlist.filter(function (w) { return w.customer_id && w.minutes; });
    return ready.find(function (w) { return w.room_id === r.id; }) ||
           ready.find(function (w) { return !w.room_id && w.shop === r.shop; }) || null;
  }

  function payLabel(w) { return w.use_package ? 'package' : 'minutes'; }

  function tick() {
    var now = new Date();
    $('clock').textContent = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    document.querySelectorAll('.countdown[data-end]').forEach(function (el) {
      var left = Math.round((Number(el.dataset.end) - now.getTime()) / 1000);
      var bed = el.closest('.bed');
      var pill = bed.querySelector('.pill');
      if (left <= 0) {
        el.textContent = 'Time up';
        if (!bed.classList.contains('timeup')) {
          bed.classList.add('timeup');
          pill.className = 'pill timeup'; pill.textContent = 'Clean bed';
          bed.querySelector('.bed-actions').innerHTML = occupiedActions(el.dataset.room, true);
        }
      } else {
        var m = Math.floor(left / 60), s = left % 60;
        el.textContent = m + ':' + (s < 10 ? '0' : '') + s;
        bed.classList.remove('timeup');
      }
    });
  }

  // ------------------------------------------------------------------ side panels
  async function loadQueue() {
    try {
      var q = await api('/api/queue');
      $('queueCount').textContent = q.length;
      $('queueList').innerHTML = q.length ? q.map(function (item) {
        return '<div class="list-item"><div class="row"><b>' + esc(item.customer_name) + '</b><span class="muted small">' + money(item.total) + '</span></div>' +
          '<div class="muted small">' + esc(item.items) + '</div>' +
          '<div class="actions"><button class="btn btn-sm" data-action="queue-assign" data-id="' + item.id + '">Assign bed</button>' +
          '<button class="btn btn-sm btn-danger" data-action="queue-remove" data-id="' + item.id + '">Remove</button></div></div>';
      }).join('') : '<div class="empty">No one waiting</div>';
    } catch (e) { /* ignore */ }
  }

  function minsLeft(r) {
    var st = utc(r.started_at);
    if (!st) return null;
    return Math.max(0, Math.ceil((st.getTime() + (r.remaining_minutes || 0) * 60000 - Date.now()) / 60000));
  }

  async function loadWaitlist(force) {
    try {
      var list = await api('/api/waitlist');
      var key = JSON.stringify(list) + state.roomsKey;
      if (!force && key === state.waitKey) return;
      state.waitlist = list; state.waitKey = key;
      renderWaitlist();
      renderBoard();
    } catch (e) { /* ignore */ }
  }

  function renderWaitlist() {
    var list = state.waitlist.filter(function (w) { return state.site === 'all' || w.shop === state.site; });
    $('waitCount').textContent = list.length;
    $('waitList').innerHTML = list.length ? list.map(function (w) {
      var target, freeBed = null;
      if (w.room_id) {
        target = 'for ' + shortBed(w.room_name || '') + ' (' + w.shop + ')';
        var room = state.rooms.find(function (r) { return r.id === w.room_id; });
        if (room && room.status === 'available') freeBed = room.id;
      } else {
        target = 'next free bed · ' + w.shop;
        var any = state.rooms.find(function (r) { return r.status === 'available' && r.shop === w.shop; });
        if (any) freeBed = any.id;
      }
      var mins = Math.max(0, Math.round((Date.now() - utc(w.created_at)) / 60000));
      var oneTouch = w.customer_id && w.minutes;
      return '<div class="list-item' + (freeBed ? ' ready' : '') + '"><div class="row"><b>' + esc(w.customer_name) + '</b>' +
        '<span class="muted small">waiting ' + mins + ' min</span></div>' +
        '<div class="muted small">' + esc(target) + (oneTouch ? ' · <b>' + w.minutes + ' min</b> (' + payLabel(w) + ')' : '') + '</div>' +
        (freeBed ? '<div class="ready-text">Bed free now</div>' : '') +
        '<div class="actions">' +
        (oneTouch && freeBed ? '<button class="btn btn-sm" data-action="wl-start" data-id="' + w.id + '" data-room="' + freeBed + '">Start</button>' : '') +
        '<button class="btn btn-sm btn-danger" data-action="waitlist-remove" data-id="' + w.id + '">Remove</button></div></div>';
    }).join('') : '<div class="empty">No one waiting</div>';
  }

  async function addToWaitlist(body) {
    try {
      var r = await api('/api/waitlist', { body: body });
      closeAllModals();
      toast(r.message);
      loadWaitlist(true);
    } catch (e) { fail(e); }
  }

  async function loadSignups() {
    try {
      var list = await api('/api/customers/recent-signups');
      $('signupCount').textContent = list.length;
      $('signupHelp').classList.toggle('hidden', !list.length);
      $('signupList').innerHTML = list.length ? list.map(function (c) {
        return '<div class="list-item"><div class="row"><b>' + esc(c.name) + '</b><span class="muted small">#' + esc(c.customer_number || c.id) + '</span></div>' +
          '<div class="muted small">' + esc(c.phone) + ' · ' + esc(c.shop || '') + ' · ' + fmtDateTime(c.created_at) + '</div>' +
          (c.skin_type === '1' ? '<div class="tags"><span class="tag bad">Skin type 1</span></div>' : '') +
          '<div class="actions"><button class="btn btn-sm btn-ghost" data-action="open-customer" data-id="' + c.id + '">Open</button></div></div>';
      }).join('') : '<div class="empty">' + (state.autoApprove ? 'New sign-ups are approved automatically' : 'All checked') + '</div>';
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ search
  function customerResult(c) {
    return '<button class="result" data-action="open-customer" data-id="' + c.id + '">' +
      '<span><span class="r-name">' + esc(c.name) + '</span><br><span class="r-meta">#' + esc(c.customer_number || c.id) + ' · ' + esc(c.phone) +
      (c.postcode ? ' · ' + esc(c.postcode) : '') + (c.shop ? ' · ' + esc(c.shop) : '') + '</span></span>' +
      '<span class="r-mins' + ((c.remaining_minutes || 0) < 0 ? ' owed-text' : '') + '">' + (c.remaining_minutes || 0) + ' min</span></button>';
  }

  function onSearchInput() {
    clearTimeout(state.searchTimer);
    var q = $('search').value.trim();
    var box = $('searchResults');
    if (!q) { box.classList.add('hidden'); return; }
    state.searchTimer = setTimeout(async function () {
      try {
        var list = await api('/api/customers?q=' + encodeURIComponent(q));
        if ($('search').value.trim() !== q) return;
        box.innerHTML = list.length ? list.map(customerResult).join('') :
          '<div class="search-empty">No customers found. <button class="link-btn" data-action="new-customer">Create a new customer</button></div>';
        box.classList.remove('hidden');
      } catch (e) { fail(e); }
    }, 200);
  }

  function closeSearch() { $('searchResults').classList.add('hidden'); }

  // ------------------------------------------------------------------ customers
  function customerForm(c) {
    c = c || {};
    var shop = c.shop || shopForNew() || '';
    return '<form data-form="' + (c.id ? 'edit-customer' : 'new-customer') + '"' + (c.id ? ' data-id="' + c.id + '"' : '') + '>' +
      '<div class="form-grid">' +
      '<label class="field full"><span>Full name *</span><input type="text" name="name" required maxlength="80" value="' + esc(c.name) + '"></label>' +
      '<label class="field"><span>Mobile *</span><input type="tel" name="phone" required value="' + esc(c.phone) + '"></label>' +
      '<label class="field"><span>Email</span><input type="email" name="email" value="' + esc(c.email) + '"></label>' +
      '<label class="field"><span>Postcode</span><input type="text" name="postcode" value="' + esc(c.postcode) + '"></label>' +
      '<label class="field"><span>Date of birth</span><input type="date" name="dob" value="' + esc(c.dob) + '"></label>' +
      '<label class="field"><span>Home salon</span><select name="shop"><option value="">—</option>' +
        SHOP_NAMES.concat(shop && SHOP_NAMES.indexOf(shop) < 0 ? [shop] : []).map(function (s) { return '<option' + (s === shop ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Skin type</span><select name="skin_type"><option value="">Not recorded</option>' +
        Object.keys(SKIN).map(function (k) { return '<option value="' + k + '"' + (c.skin_type === k ? ' selected' : '') + '>' + esc(SKIN[k]) + '</option>'; }).join('') + '</select></label>' +
      (c.id ? '' :
        '<div class="full id-check-box">' +
        '<label class="check id-check-toggle"><input type="checkbox" name="id_checked"> <span><b>Photo ID checked in store</b><br>' +
        '<span class="muted small">Tick once you have seen photo ID and the customer is 18 or over. Enter the date of birth from the ID above.</span></span></label>' +
        '<label class="field id-type"><span>ID seen</span>' + idTypeSelect('id_type') + '</label></div>') +
      '<div class="full"><div class="section-label">Marketing consent (only tick if the customer has said yes)</div>' +
      '<label class="check"><input type="checkbox" name="marketing_email"' + (c.marketing_email ? ' checked' : '') + '> Happy to get offers by email</label>' +
      '<label class="check"><input type="checkbox" name="marketing_sms"' + (c.marketing_sms ? ' checked' : '') + '> Happy to get offers by text</label></div>' +
      '</div><div class="error-text" data-error></div>' +
      '<div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button>' +
      '<button class="btn" type="submit">' + (c.id ? 'Save changes' : 'Create customer') + '</button></div></form>';
  }

  function readCustomerForm(f) {
    return {
      name: f.name.value.trim(), phone: f.phone.value.trim(), email: f.email.value.trim(),
      postcode: f.postcode.value.trim(), dob: f.dob.value || null, shop: f.shop.value || null,
      skin_type: f.skin_type.value || null,
      marketing_email: f.marketing_email.checked, marketing_sms: f.marketing_sms.checked,
      id_checked: f.id_checked ? f.id_checked.checked : null,
      id_type: f.id_type ? f.id_type.value : null
    };
  }

  async function openCustomer(id) {
    closeSearch();
    try {
      var results = await Promise.all([
        api('/api/customers/' + id),
        api('/api/customer/' + id + '/history'),
        api('/api/customer/' + id + '/bed-usage'),
        api('/api/customer/' + id + '/minutes')
      ]);
      state.customer = results[0];
      closeAllModals();
      openModal('Customer', profileHtml(results[0], results[1], results[2], results[3]), { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  }

  function daysLeft(d) { if (!d) return 0; return Math.max(0, Math.ceil((new Date(d) - new Date()) / 86400000)); }
  function ageFrom(dob) {
    if (!dob) return null;
    var b = new Date(dob), n = new Date();
    var a = n.getFullYear() - b.getFullYear();
    if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
    return a;
  }

  function minutesHtml(batches) {
    var live = batches.filter(function (b) { return b.minutes_left > 0; });
    var gone = batches.filter(function (b) { return b.minutes_left <= 0 && b.expired_minutes > 0; }).slice(0, 3);
    if (!live.length && !gone.length) return '';
    var soon = isoDate(new Date(Date.now() + 30 * 86400000));
    return '<h4 class="mt">Minutes by expiry date</h4><table class="data minutes-table"><thead><tr><th>Minutes left</th><th>Bought</th><th>Expires</th><th>From</th></tr></thead><tbody>' +
      live.map(function (b) {
        return '<tr><td><b>' + b.minutes_left + '</b> <span class="muted small">of ' + b.minutes_added +
          (b.paid_owed ? ' (' + b.paid_owed + ' paid back what was owed)' : '') + '</span></td><td>' + ukDate(b.bought_on) + '</td>' +
          '<td' + (b.expires_on <= soon ? ' class="expiring"' : '') + '>' + ukDate(b.expires_on) + '</td><td class="muted">' + esc(b.source || '') + '</td></tr>';
      }).join('') +
      gone.map(function (b) {
        return '<tr class="expired-row"><td>' + b.expired_minutes + ' expired</td><td>' + ukDate(b.bought_on) + '</td><td>' + ukDate(b.expires_on) + '</td><td class="muted">' + esc(b.source || '') + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function profileHtml(p, history, usage, batches) {
    var age = ageFrom(p.dob);
    var tags = [];
    tags.push(p.id_checked_at ? '<span class="tag ok">ID checked' + (p.id_type ? ' (' + esc(p.id_type) + ')' : '') + '</span>' :
      p.auto_approved_at ? '<span class="tag ok" title="Approved without a manager check on ' + esc(fmtDateTime(p.auto_approved_at)) + '">' +
        (p.auto_approved_by === 'In store' ? 'Signed up in store' : 'Approved automatically') + '</span>' :
      '<span class="tag warn">ID not checked</span>');
    if (age !== null) tags.push('<span class="tag' + (age < 18 ? ' bad' : '') + '">Age ' + age + '</span>');
    if (p.skin_type) tags.push('<span class="tag' + (p.skin_type === '1' ? ' bad' : '') + '">Skin type ' + esc(p.skin_type) + '</span>');
    else tags.push('<span class="tag warn">Skin type not recorded</span>');
    tags.push(p.declaration_at ? '<span class="tag ok">Health declaration ' + fmtDate(p.declaration_at) + '</span>' : '<span class="tag">No online declaration</span>');
    tags.push('<span class="tag' + (p.marketing_email ? ' ok' : '') + '">Email offers: ' + (p.marketing_email ? 'yes' : 'no') + '</span>');
    tags.push('<span class="tag' + (p.marketing_sms ? ' ok' : '') + '">Text offers: ' + (p.marketing_sms ? 'yes' : 'no') + '</span>');
    tags.push(p.has_pin ? '<span class="tag ok">Has PIN</span>' : '<span class="tag">No PIN</span>');
    if (p.source === 'self') tags.push('<span class="tag">Signed up online</span>');

    var alerts = '';
    if (p.skin_type === '1') alerts += '<div class="alert bad"><b>Skin type 1:</b> sunbed use is not recommended for this skin type. Speak to the customer before any session.</div>';
    if (age !== null && age < 18) alerts += '<div class="alert bad"><b>Under 18:</b> by law this customer must not use a sunbed.</div>';
    if (!p.id_checked_at && !p.auto_approved_at && p.source === 'self') alerts += '<div class="alert warn">Signed up online – check photo ID and confirm the date of birth before the first session.</div>';

    var pkg = p.package_active ? 'Unlimited ' + esc(p.package_type) +
      '<div class="muted small">' + RULES.package_daily_minutes + ' min a day · ends ' + ukDate(p.package_expires) + '</div>' +
      '<div class="small ' + (p.package_left_today ? 'ok-text' : 'error-text') + '">Today: ' + p.package_left_today + ' min left</div>' : '<span class="muted">None</span>';
    var canStart = canUseMinutes(p) || (p.package_active && p.package_left_today > 0);

    var todayIso = isoDate(new Date());
    var hist = history.length ? history.map(function (o) {
      var isPkg = /unlimited/i.test(o.items || '');
      var exp = o.expires_on ? '<span class="' + (o.expires_on <= todayIso ? 'expired-text' : 'expiry-text') + '">' +
        (o.expires_on <= todayIso ? (isPkg ? 'Package ended ' : 'Expired ') : (isPkg ? 'Package ends ' : 'Expires ')) + ukDate(o.expires_on) + '</span>' : '';
      return '<div class="h-row"><b>' + esc(o.items) + '</b><br><span class="muted small">' + fmtDate(o.created_at) + ' · ' + money(o.total) + ' · ' + esc(o.payment_method) + (o.shop ? ' · ' + esc(o.shop) : '') + '</span>' +
        (exp ? '<br><span class="small">' + exp + '</span>' : '') + '</div>';
    }).join('') : '<div class="empty">No purchases yet</div>';
    var use = usage.length ? usage.map(function (u) {
      return '<div class="h-row">' + esc(u.room_name) + ' · <b>' + (u.minutes || 0) + ' min</b><br><span class="muted small">' + fmtDateTime(u.created_at) + '</span></div>';
    }).join('') : '<div class="empty">No sessions yet</div>';

    return '<div class="profile-head"><span class="avatar">' + esc(initials(p.name)) + '</span><div>' +
      '<h2>' + esc(p.name) + '</h2><div class="muted">#' + esc(p.customer_number || p.id) + ' · ' + esc(p.phone) +
      (p.email ? ' · ' + esc(p.email) : '') + (p.postcode ? ' · ' + esc(p.postcode) : '') + (p.shop ? ' · ' + esc(p.shop) : '') + '</div></div></div>' +
      alerts + '<div class="tags">' + tags.join('') + '</div>' +
      (window.TTCX && window.TTCX.profileExtra ? window.TTCX.profileExtra(p) : '') +
      '<div class="stats">' +
        ((p.remaining_minutes || 0) < 0
          ? '<div class="stat owed"><div class="k">Minutes left</div><div class="v">' + p.remaining_minutes + '</div>' +
            '<div class="muted small">Owes ' + (-p.remaining_minutes) + ' min – taken off their next purchase. Can go to -' + (p.max_owed_minutes || 30) + '</div></div>'
          : '<div class="stat"><div class="k">Minutes left</div><div class="v gold">' + (p.remaining_minutes || 0) + '</div>' +
            (!p.package_active ? '<div class="muted small">Can go to -' + (p.max_owed_minutes || 30) + ' if needed</div>' : '') + '</div>') +
        '<div class="stat"><div class="k">Package</div><div class="v small">' + pkg + '</div></div>' +
        '<div class="stat"><div class="k">Visits</div><div class="v">' + (p.visits || 0) + '</div></div>' +
        '<div class="stat"><div class="k">Next to expire</div><div class="v small">' +
          (p.next_expiry_on ? p.next_expiry_minutes + ' min<div class="muted small">on ' + ukDate(p.next_expiry_on) + '</div>' : '<span class="muted">—</span>') + '</div></div>' +
      '</div>' +
      '<div class="profile-actions">' +
        '<button class="btn" data-action="use-minutes"' + (canStart ? '' : ' disabled title="No minutes or package time left today"') + '>Start session</button>' +
        '<button class="btn" data-action="add-to-account">Add courses to account</button>' +
        '<button class="btn btn-ghost" data-action="wait-pick"' + (canStart ? '' : ' disabled') + '>Add to waiting list</button>' +
        '<button class="btn btn-ghost" data-action="edit-customer">Edit</button>' +
        (p.id_checked_at ? '' : '<button class="btn btn-ghost id-btn" data-action="id-check">ID check in store</button>') +
        '<button class="btn btn-ghost" data-action="set-pin">' + (p.has_pin ? 'Reset PIN' : 'Set PIN') + '</button>' +
        (window.TTCX && window.TTCX.profileButtons ? window.TTCX.profileButtons(p) : '') +
        (isAdmin() ? '<button class="btn btn-danger" data-action="delete-customer">Delete</button>' : '') +
      '</div>' +
      '<div class="cols"><div><h4>Purchases</h4><div class="history">' + hist + '</div></div>' +
      '<div><h4>Bed sessions</h4><div class="history">' + use + '</div></div></div>' +
      minutesHtml(batches || []) +
      (p.id_checked_at ? '<p class="muted small mt">ID checked in store by ' + esc(p.id_checked_by || 'staff') + ' on ' + fmtDate(p.id_checked_at) +
        (p.id_type ? ' (' + esc(p.id_type) + ')' : '') + '</p>' : '');
  }

  // ------------------------------------------------------------------ add to account
  function productsHtml() {
    var groups = [['offer', 'Special offers'], ['session', 'Single sessions (added as minutes)'], ['package', 'Minute packs'], ['unlimited', 'Unlimited']];
    return existingMinutesCard() + groups.map(function (g) {
      var items = state.products.filter(function (p) { return p.category === g[0]; });
      var manage = (g[0] === 'offer' && isAdmin()) ? ' <button class="link-btn small" data-action="offers">Manage offers</button>' : '';
      if (!items.length) return g[0] === 'offer' && isAdmin() ? '<div class="section-label">Special offers' + manage + '</div><div class="empty">All offers are hidden.</div>' : '';
      return '<div class="section-label">' + esc(g[1]) + manage + '</div><div class="products' + (g[0] === 'offer' ? ' offers' : '') + '">' + items.map(function (p) {
        if (p.category === 'offer') {
          return '<button class="product offer" data-action="buy" data-id="' + p.id + '"><span class="offer-badge">Special offer</span>' +
            '<div class="p-name">' + esc(p.name.replace(/^Special Offer:\s*/i, '')) + '</div>' +
            '<div class="p-price">' + money(p.price) + '</div>' +
            '<div class="p-cat">' + p.minutes + ' minutes added' + (p.note ? ' + free gift' : '') + '</div></button>';
        }
        var sub = p.category === 'unlimited' ? RULES.package_daily_minutes + ' min a day · ' + periodText(p) : '';
        return '<button class="product" data-action="buy" data-id="' + p.id + '"><div class="p-name">' + esc(p.name) + '</div><div class="p-price">' + money(p.price) + '</div>' +
          (sub ? '<div class="p-cat">' + sub + '</div>' : '') + '</button>';
      }).join('') + '</div>';
    }).join('');
  }

  function existingMinutesCard() {
    var done = state.customer && state.customer.existing_minutes_added;
    if (done && !isAdmin()) return '';
    return '<div class="section-label">Existing minutes' + (done ? ' <span class="muted small">· already carried over once (managers only)</span>' : '') + '</div><div class="products">' +
      '<button class="product existing" data-action="existing-minutes"><div class="p-name">Add existing minutes</div>' +
      '<div class="p-price">Any amount</div><div class="p-cat">No charge · minutes the customer already has</div></button></div>';
  }

  function openExistingMinutes() {
    var c = state.customer;
    var t = new Date();
    var oldest = new Date(t.getFullYear() - 1, t.getMonth(), t.getDate() + 1);
    openModal('Add existing minutes – ' + c.name,
      '<form data-form="existing-minutes"><p class="muted mb">For minutes the customer already has, for example from the old system or a paper card. ' +
      'No payment is taken. Minutes expire 12 months after the date they were bought.</p>' +
      '<div class="form-grid"><label class="field"><span>Minutes</span><input type="number" name="minutes" min="1" max="5000" step="1" required placeholder="e.g. 45"></label>' +
      '<label class="field"><span>Date bought</span><input type="date" name="bought_on" value="' + isoDate(t) + '" min="' + isoDate(oldest) + '" max="' + isoDate(t) + '" required></label></div>' +
      '<p class="muted small" data-expiry-preview></p>' +
      '<div class="error-text" data-error></div><div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button>' +
      '<button class="btn" type="submit">Add minutes</button></div></form>');
    updateExpiryPreview(topModal().querySelector('form'));
  }

  function updateExpiryPreview(f) {
    var el = f.querySelector('[data-expiry-preview]');
    if (!el) return;
    var v = f.bought_on.value;
    if (!v) { el.textContent = ''; return; }
    var d = new Date(v + 'T12:00:00');
    var e = new Date(d.getFullYear() + 1, d.getMonth(), d.getDate());
    if (e.getMonth() !== d.getMonth()) e = new Date(d.getFullYear() + 1, d.getMonth() + 1, 0);
    el.textContent = 'These minutes will expire on ' + e.toLocaleDateString('en-GB') + '.';
  }

  async function openBackups() {
    try {
      var r = await api('/api/backups');
      closeAllModals();
      openModal('Backups',
        '<p class="muted mb">' + (r.every_days == 1 ? 'Every day' : 'Every ' + r.every_days + ' days') + ' the system saves all data (customers, minutes, sales, sessions, waiting list, staff and activity) ' +
        'to an Excel file. The newest ' + r.keep + ' are kept. Download one regularly and keep it somewhere safe, away from this system.</p>' +
        '<form data-form="backup-email" class="backup-email"><div class="section-label">Email a backup once a week to</div>' +
        '<div class="row-inline"><input type="email" name="email_to" value="' + esc(r.email_to) + '" placeholder="Leave blank to stop emails">' +
        '<button class="btn btn-ghost" type="submit">Save</button>' +
        '<button class="btn btn-ghost" type="button" data-action="backup-email-now">Email latest backup now</button></div>' +
        (r.email_ready ? '' : '<div class="alert warn mt">Emails can\'t be sent until the email account is set up in More → Email &amp; SMS settings.</div>') +
        (r.last_email ? '<div class="small mt ' + (r.last_email_ok ? 'ok-text' : 'error-text') + '">Last email: ' + esc(r.last_email) + '</div>' : '') +
        '<div class="error-text" data-error></div></form>' +
        (r.encryption_on ? '<form data-form="backup-password" class="backup-email mt"><div class="section-label">Backup password</div>' +
          '<p class="muted small mb">Backups are locked with this password – Excel asks for it when a backup is opened. ' +
          (r.password_set ? 'A password is set. Enter a new one to change it (only new backups use it).' : '<b>No password set yet – backups aren\'t locked and won\'t be emailed until you set one.</b>') + '</p>' +
          '<div class="row-inline"><input type="password" name="password" minlength="10" autocomplete="new-password" placeholder="10+ characters – keep it somewhere safe" required>' +
          '<button class="btn btn-ghost" type="submit">Save password</button></div><div class="error-text" data-error></div></form>' : '') +
        '<div class="form-actions mb"><button class="btn" data-action="backup-now">Back up now</button></div>' +
        (r.backups.length ? '<table class="data"><thead><tr><th>Backup</th><th>Made</th><th>Size</th><th></th></tr></thead><tbody>' +
          r.backups.map(function (b) {
            return '<tr><td>' + (b.name.indexOf('_manual') > 0 ? 'Manual' : 'Weekly') + '</td>' +
              '<td>' + new Date(b.created * 1000).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) + '</td>' +
              '<td class="muted">' + Math.max(1, Math.round(b.size / 1024)) + ' KB' + (b.locked ? ' · <span class="tag ok">Locked</span>' : (r.encryption_on ? ' · <span class="tag warn">Not locked</span>' : '')) + '</td>' +
              '<td><a class="btn btn-sm btn-ghost" href="/api/backups/' + encodeURIComponent(b.name) + '" download>Download</a></td></tr>';
          }).join('') + '</tbody></table>' : '<div class="empty">No backups yet.</div>'),
        { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  }

  async function openOffers() {
    try {
      var offers = await api('/api/offers');
      closeAllModals();
      openModal('Special offers', '<p class="muted mb">Switch an offer off to hide it from the Add courses list. Switch it back on when the offer runs again.</p>' +
        offers.map(function (o) {
          return '<div class="list-item"><div class="row"><span><b>' + esc(o.name) + '</b><br><span class="muted small">' + money(o.price) + ' · ' + o.minutes + ' minutes' +
            (o.note ? ' · ' + esc(o.note) : '') + '</span></span>' +
            '<button class="btn btn-sm ' + (o.active ? '' : 'btn-ghost') + '" data-action="offer-toggle" data-id="' + o.id + '" data-active="' + (o.active ? '0' : '1') + '">' +
            (o.active ? 'Showing – hide' : 'Hidden – show') + '</button></div></div>';
        }).join(''), { noFocus: true });
    } catch (e) { fail(e); }
  }

  async function buyProduct(id) {
    var p = state.products.find(function (x) { return x.id === id; });
    var c = state.customer;
    if (!p || !c) return;
    var ok = await confirmBox('Add courses to account', 'Add <b>' + esc(p.name) + '</b> (' + money(p.price) + ') to <b>' + esc(c.name) + '</b>\'s account? Take payment at the till.' +
      (p.note ? '<br><br><b>' + esc(p.note) + '.</b>' : ''), 'Add ' + money(p.price));
    if (!ok) return;
    try {
      var res = await api('/api/orders', { body: { customer_id: c.id, items: [{ id: p.id, name: p.name, price: p.price, qty: 1 }], discount: 0, payment_method: 'Add to Account', total: p.price, shop: shopForNew() || c.shop || 'Unknown' } });
      toast(p.name + ' added to ' + c.name + '\'s account' +
        (res.owed_paid_back ? ' – ' + res.owed_paid_back + ' min they owed taken off, balance now ' + res.balance + ' min' : ''));
      if (p.note) toast('Reminder: ' + p.note);
      openCustomer(c.id);
      loadQueue();
    } catch (e) { fail(e); }
  }

  // ------------------------------------------------------------------ start a session
  function availableBeds() {
    return state.rooms.filter(function (r) { return r.status === 'available' && (state.site === 'all' || r.shop === state.site); });
  }

  function bedPicker(selected, mode) {
    // mode 'free'  : only free beds (assigning from the queue)
    // mode 'start' : free beds to pick, busy beds to join their waiting list
    // mode 'wait'  : busy and free beds, all join a waiting list
    mode = mode || 'free';
    var beds = state.rooms.filter(function (r) { return state.site === 'all' || r.shop === state.site; });
    var free = beds.filter(function (r) { return r.status === 'available'; });
    var html = '';
    if (mode === 'free') {
      if (!free.length) return '<div class="empty">No free beds' + (state.site === 'all' ? '' : ' at ' + esc(state.site)) + ' right now.</div>';
      beds = free;
    }
    html += '<div class="bed-pick">' + beds.map(function (r) {
      var sub = (state.site === 'all' ? esc(r.shop) + ' · ' : '') + esc(r.type);
      var waiting = state.waitlist.filter(function (w) { return w.room_id === r.id; }).length;
      if (r.status === 'available' && mode !== 'wait') {
        return '<button type="button" data-action="pick-bed" data-room="' + r.id + '"' + (r.id === selected ? ' class="selected"' : '') + '>' +
          '<b>' + esc(shortBed(r.name)) + '</b><small>' + sub + '</small><small class="free-hint">Free</small></button>';
      }
      var status = r.status === 'occupied' ? 'In use' + (minsLeft(r) !== null ? ' · ' + minsLeft(r) + ' min left' : '') : 'Free';
      return '<button type="button" class="busy" data-action="wait-bed" data-room="' + r.id + '">' +
        '<b>' + esc(shortBed(r.name)) + '</b><small>' + sub + '</small><small>' + esc(status) + (waiting ? ' · ' + waiting + ' waiting' : '') + '</small>' +
        '<small class="wait-hint">+ Waiting list</small></button>';
    }).join('') + '</div>';
    if (mode !== 'free') {
      var sites = visibleSites();
      var none = mode === 'start' && !free.length;
      html += '<div class="wait-any' + (none ? ' emphasise' : '') + '">' +
        (none ? '<b>All beds are in use.</b> ' : '<span class="muted small">Any bed will do?</span> ') +
        sites.map(function (s) {
          return '<button type="button" class="btn btn-sm' + (none ? '' : ' btn-ghost') + '" data-action="wait-any" data-shop="' + s + '">+ Waiting list – next free bed' + (sites.length > 1 ? ' at ' + s : '') + '</button>';
        }).join(' ') + '</div>';
    }
    return html;
  }

  // Balance can go down to -30; the minus is taken off the next purchase.
  function canUseMinutes(c) { return (c.minutes_available != null ? c.minutes_available : (c.remaining_minutes || 0)) > 0; }
  function balanceText(c) {
    var b = c.remaining_minutes || 0;
    return b < 0 ? b + ' min (owes ' + (-b) + ')' : b + ' min';
  }

  function openUseMinutes(c, roomId) {
    state.customer = c;
    var bal = c.remaining_minutes || 0;
    var pkgLeft = c.package_active ? (c.package_left_today || 0) : 0;
    var usePkg = pkgLeft > 0;
    var canMins = canUseMinutes(c);
    closeAllModals();
    var pay = '';
    if (!c.package_active && bal < 15 && canMins) {
      pay = '<div class="alert warn">' + esc(c.name) + ' has ' + balanceText(c) + '. If this session is longer they go into minus ' +
        '(max -' + (c.max_owed_minutes != null ? c.max_owed_minutes : RULES.max_owed_minutes) + ') – up to <b>' + c.minutes_available + ' min</b> can be used now. The minus comes off their next purchase.</div>';
    }
    if (c.package_active && (pkgLeft > 0 || canMins)) {
      pay = '<div class="section-label">Pay with</div><div class="pay-choice">' +
        (c.package_active ? '<label class="check"><input type="radio" name="pay" value="package"' + (usePkg ? ' checked' : '') + (pkgLeft ? '' : ' disabled') + '>' +
          '<span><b>Unlimited ' + esc(c.package_type) + '</b> – ' + pkgLeft + ' of 15 min left today</span></label>' : '') +
        (canMins ? '<label class="check"><input type="radio" name="pay" value="minutes"' + (usePkg ? '' : ' checked') + '>' +
          '<span><b>Minutes balance</b> – ' + balanceText(c) + '</span></label>' : '') + '</div>';
    }
    openModal('Start session – ' + c.name,
      '<form data-form="use-minutes" data-customer="' + c.id + '">' + pay +
      '<div class="section-label">Minutes</div>' +
      '<div class="quick-mins">' + [3, 6, 9, 12, 15].map(function (q) { return '<button type="button" class="btn btn-sm btn-ghost" data-action="quick-min" data-min="' + q + '">' + q + ' min</button>'; }).join('') + '</div>' +
      '<label class="field"><input type="number" name="minutes" min="1" max="' + RULES.max_session_minutes + '" required placeholder="Minutes"></label>' +
      '<div class="section-label">Bed <span class="muted small">– a free bed starts now; a bed in use adds them to its waiting list, ready to start with one press</span></div>' +
      bedPicker(roomId, 'start') +
      '<input type="hidden" name="room" value="' + (roomId || '') + '">' +
      '<div class="error-text" data-error></div>' +
      '<div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn" type="submit">Start session</button></div></form>');
  }

  // minutes + payment chosen in the open Start session form (for waiting-list entries)
  function sessionChoice() {
    var f = topModal() && topModal().querySelector('form[data-form=use-minutes]');
    if (!f) return null;
    var minutes = Number(f.minutes.value);
    if (!minutes) { f.querySelector('[data-error]').textContent = 'Enter the minutes first, then pick the bed they want'; f.minutes.focus(); return null; }
    var pay = f.querySelector('input[name=pay]:checked');
    return { minutes: minutes, use_package: pay ? pay.value === 'package' : null };
  }

  function openStartBed(roomId) {
    var r = state.rooms.find(function (x) { return x.id === roomId; });
    state.pendingBed = roomId;
    openModal('Start session – ' + (r ? r.name : 'bed'),
      '<label class="field"><span>Find the customer</span><input type="search" data-bed-search placeholder="Name, phone, postcode or customer no." autocomplete="off"></label>' +
      '<div data-bed-results class="scroll"></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" data-action="new-customer">+ New customer</button></div>');
  }

  // ------------------------------------------------------------------ reports & admin
  async function loadReport(date) {
    var el = topModal().querySelector('[data-report]');
    el.innerHTML = '<div class="empty">Loading…</div>';
    try {
      var r = await api('/api/report/daily?date=' + encodeURIComponent(date));
      var html = '';
      Object.keys(r.shops).forEach(function (shop) {
        var s = r.shops[shop];
        var lines = Object.keys(s.breakdown).filter(function (k) { return s.breakdown[k] > 0; })
          .map(function (k) { return '<div class="kv"><span>' + esc(k) + '</span><span>' + money(s.breakdown[k]) + '</span></div>'; }).join('');
        html += '<div class="report-shop"><h3>' + esc(shop) + '</h3>' +
          '<div class="kv"><span>Sessions</span><b>' + s.sessions.length + '</b></div>' +
          '<div class="kv"><span>Minutes used</span><b>' + s.minutes + '</b></div>' +
          '<div class="kv"><span>Minutes left on customer accounts</span><b>' + s.minutes_left + '</b></div>' +
          '<div class="section-label">Takings</div>' + (lines || '<div class="empty">No sales</div>') +
          '<div class="kv"><b>Total</b><b>' + money(s.money) + '</b></div>' +
          (s.sessions.length ? '<div class="section-label">Sessions</div><div class="history">' + s.sessions.map(function (x) {
            return '<div class="h-row">' + esc(x.customer_name || 'Unknown') + ' · ' + x.minutes + ' min · ' + esc(shortBed(x.room_name)) + ' <span class="muted small">' + fmtDateTime(x.created_at) + '</span></div>';
          }).join('') + '</div>' : '') + '</div>';
      });
      html += '<div class="report-shop report-total"><h3>Both salons</h3>' +
        '<div class="kv"><span>Minutes used</span><b>' + r.total_minutes + '</b></div>' +
        '<div class="kv"><span>Orders</span><b>' + r.order_count + '</b></div>' +
        '<div class="kv"><b>Total takings</b><b>' + money(r.total_money) + '</b></div></div>';
      el.innerHTML = html;
    } catch (e) { el.innerHTML = '<div class="error-text">' + esc(e.message) + '</div>'; }
  }

  async function openStaffAccounts() {
    try {
      var list = await api('/api/staff');
      closeAllModals();
      openModal('Staff accounts',
        '<div class="scroll"><table class="data"><thead><tr><th>Name</th><th>Username</th><th>Role</th>' + (has('manager_2fa') ? '<th>2-step</th>' : '') + '<th>Last sign-in</th><th></th></tr></thead><tbody>' +
        list.map(function (s) {
          var self = state.me && s.username === state.me.username;
          return '<tr><td>' + esc(s.display_name) + (s.active ? '' : ' <span class="tag bad">Off</span>') + '</td><td>' + esc(s.username) + '</td><td>' + esc(s.role === 'admin' ? 'Manager' : 'Staff') + '</td>' +
            (has('manager_2fa') ? '<td>' + (s.has_2fa ? '<span class="tag ok">On</span>' + (self ? '' : ' <button class="btn btn-sm btn-ghost" data-action="twofa-reset" data-id="' + s.id + '" data-name="' + esc(s.display_name) + '">Reset</button>') : '<span class="tag">Off</span>') + '</td>' : '') +
            '<td class="muted">' + (s.last_login_at ? fmtDateTime(s.last_login_at) : 'Never') + '</td><td class="nowrap">' +
            '<button class="btn btn-sm btn-ghost" data-action="staff-reset" data-id="' + s.id + '" data-name="' + esc(s.display_name) + '">Reset password</button> ' +
            (self ? '' : '<button class="btn btn-sm ' + (s.active ? 'btn-danger' : 'btn-ghost') + '" data-action="staff-toggle" data-id="' + s.id + '" data-active="' + (s.active ? '0' : '1') + '">' + (s.active ? 'Switch off' : 'Switch on') + '</button>') +
            '</td></tr>';
        }).join('') + '</tbody></table></div>' +
        '<div class="section-label">Add a staff member</div>' +
        '<form data-form="new-staff"><div class="form-grid">' +
        '<label class="field"><span>Name</span><input type="text" name="display_name" required></label>' +
        '<label class="field"><span>Username</span><input type="text" name="username" required autocapitalize="none" placeholder="e.g. sarah"></label>' +
        '<label class="field"><span>Temporary password (10+ characters)</span><input type="password" name="password" required minlength="10" autocomplete="new-password"></label>' +
        '<label class="field"><span>Role</span><select name="role"><option value="staff">Staff – bed board and customers</option><option value="admin">Manager – everything, incl. campaigns and settings</option></select></label>' +
        '</div><div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Add staff member</button></div></form>',
        { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  }

  async function openActivity() {
    try {
      var rows = await api('/api/audit?limit=300');
      openModal('Activity log', '<p class="muted small mb"></p><div class="scroll"><table class="data"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead><tbody>' +
        rows.map(function (a) {
          return '<tr><td class="nowrap">' + fmtDateTime(a.at) + '</td><td>' + esc(a.username || (a.action === 'customer_self_signup' ? 'Customer' : '—')) + '</td><td>' + esc(String(a.action).replace(/_/g, ' ')) + '</td><td class="muted">' + esc(a.detail) + ' <span class="small">' + esc(a.ip) + '</span></td></tr>';
        }).join('') + '</tbody></table></div>', { wide: true, noFocus: true });
      topModal().querySelector('p.muted').textContent = 'The last 300 actions: sign-ins, changes to customers, sales, campaigns and settings.';
    } catch (e) { fail(e); }
  }

  async function openSettings() {
    try {
      var r = await Promise.all([api('/api/email/settings'), api('/api/sms/settings')]);
      var em = r[0] || {}, sm = r[1] || {};
      openModal('Email & SMS settings',
        '<form data-form="email-settings"><div class="section-label">Email (SMTP)</div><div class="form-grid">' +
        '<label class="field"><span>SMTP server</span><input type="text" name="smtp_host" value="' + esc(em.smtp_host) + '" placeholder="e.g. smtp.gmail.com"></label>' +
        '<label class="field"><span>Port</span><input type="number" name="smtp_port" value="' + esc(em.smtp_port || 587) + '"></label>' +
        '<label class="field"><span>Username</span><input type="text" name="smtp_user" value="' + esc(em.smtp_user) + '"></label>' +
        '<label class="field"><span>Password / app password</span><input type="password" name="smtp_password" autocomplete="new-password" placeholder="' + (em.password_from_env ? 'Set on Render (SMTP_PASSWORD)' : em.has_password ? 'Saved – leave blank to keep' : '') + '"></label>' +
        '<label class="field"><span>From email</span><input type="email" name="from_email" value="' + esc(em.from_email) + '"></label>' +
        '<label class="field"><span>From name</span><input type="text" name="from_name" value="' + esc(em.from_name || 'The Tanning Co. Coventry') + '"></label>' +
        '</div><div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save email settings</button></div></form>' +
        '<form data-form="sms-settings"><div class="section-label">SMS (Twilio)</div><div class="form-grid">' +
        '<label class="field"><span>Account SID</span><input type="text" name="account_sid" value="' + esc(sm.account_sid) + '"></label>' +
        '<label class="field"><span>Auth token</span><input type="password" name="auth_token" autocomplete="new-password" placeholder="' + (sm.has_token ? 'Saved – leave blank to keep' : '') + '"></label>' +
        '<label class="field"><span>From number or sender name</span><input type="text" name="from_number" value="' + esc(sm.from_number) + '" placeholder="+447700900000"></label>' +
        '</div><div class="error-text" data-error></div><div class="form-actions"><button class="btn" type="submit">Save SMS settings</button></div></form>',
        { wide: true, noFocus: true });
    } catch (e) { fail(e); }
  }

  async function openCampaign(kind) {
    var counts = { email: '?', sms: '?' };
    try { counts = await api('/api/campaign/counts'); } catch (e) { /* ignore */ }
    if (kind === 'email') {
      openModal('Email campaign',
        '<form data-form="email-campaign"><p class="muted mb">Goes to the <b>' + esc(counts.email) + '</b> customers who have agreed to marketing emails. An unsubscribe link is added automatically. Use {name} for the customer\'s name.</p>' +
        '<label class="field"><span>Subject</span><input type="text" name="subject" required maxlength="150"></label>' +
        '<label class="field"><span>Message</span><textarea name="body" required placeholder="Hi {name}, …"></textarea></label>' +
        '<div class="error-text" data-error></div><div data-result></div>' +
        '<div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button><button class="btn" type="submit">Send to ' + esc(counts.email) + ' customers</button></div></form>');
    } else {
      openModal('SMS campaign',
        '<form data-form="sms-campaign"><p class="muted mb">Goes to the <b>' + esc(counts.sms) + '</b> customers who have agreed to marketing texts. “Reply STOP to opt out.” is added if you don\'t include it. Use {name} for the customer\'s name.</p>' +
        '<label class="field"><span>Message</span><textarea name="message" required maxlength="459" data-sms-count></textarea></label>' +
        '<div class="muted small" data-sms-counter>0 characters · 1 text</div>' +
        '<div class="error-text" data-error></div><div data-result></div>' +
        '<div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button><button class="btn" type="submit">Send to ' + esc(counts.sms) + ' customers</button></div></form>');
    }
  }

  // ------------------------------------------------------------------ click actions
  // ------------------------------------------------------------------ manager settings
  function periodText(p) {
    var n = p.period_count || (p.code === 'UNL_MONTH' ? 1 : 7), u = p.period_unit || (p.code === 'UNL_MONTH' ? 'month' : 'day');
    if (u === 'day' && n === 7) return '7 days';
    if (u === 'day' && n % 7 === 0) return (n / 7) + ' weeks';
    return n + ' ' + u + (n === 1 ? '' : 's');
  }
  var CAT_LABEL = { offer: 'Special offer', session: 'Single session', package: 'Minute pack', unlimited: 'Unlimited package' };

  async function openSettings(tab) {
    var data;
    try { data = await api('/api/settings'); } catch (e) { fail(e); return; }
    state.settings = data; state.settingsTab = (typeof tab === 'string' && tab) || state.settingsTab || 'salons';
    closeAllModals();
    openModal('Settings', settingsBody(), { wide: true, noFocus: true });
  }

  function settingsBody() {
    var d = state.settings, t = state.settingsTab;
    var tabs = [['salons', 'Salons & hours'], ['beds', 'Beds'], ['prices', 'Prices & offers'], ['rules', 'Rules']];
    var html = '<div class="settings-tabs">' + tabs.map(function (x) {
      return '<button type="button" class="' + (x[0] === t ? 'active' : '') + '" data-action="settings-tab" data-tab="' + x[0] + '">' + x[1] + '</button>';
    }).join('') + '</div><div class="settings-pane">';
    if (t === 'salons') {
      html += '<p class="muted mb">Name, address, phone number and opening hours show on the bed board, the customer page and printed sheets. ' +
        'Renaming a salon updates all its old records too. Closing a salon hides it and its beds.</p>' +
        d.shops.map(function (s) {
          return '<form data-form="settings-shop" data-id="' + s.id + '" class="panel set-card' + (s.active ? '' : ' closed') + '">' +
            '<div class="form-grid">' +
            '<label class="field"><span>Salon name</span><input name="name" value="' + esc(s.name) + '" maxlength="40" required></label>' +
            '<label class="field"><span>Phone</span><input name="phone" value="' + esc(s.phone || '') + '" maxlength="30"></label>' +
            '<label class="field wide"><span>Address</span><input name="address" value="' + esc(s.address || '') + '" maxlength="120"></label>' +
            '<label class="field wide"><span>Opening hours</span><input name="hours" value="' + esc(s.hours || '') + '" maxlength="120" placeholder="e.g. Mon–Fri 9–9 · Sat 9–7 · Sun 10–3"></label>' +
            '</div><div class="form-actions start"><label class="check"><input type="checkbox" name="active"' + (s.active ? ' checked' : '') + '><span>Open</span></label>' +
            '<button class="btn btn-sm" type="submit">Save ' + esc(s.name) + '</button></div><div class="error-text" data-error></div></form>';
        }).join('') +
        '<form data-form="settings-shop-new" class="panel set-card"><div class="section-label">Add a salon</div><div class="form-grid">' +
        '<label class="field"><span>Salon name</span><input name="name" maxlength="40" required></label>' +
        '<label class="field"><span>Phone</span><input name="phone" maxlength="30"></label>' +
        '<label class="field wide"><span>Address</span><input name="address" maxlength="120"></label>' +
        '<label class="field wide"><span>Opening hours</span><input name="hours" maxlength="120"></label></div>' +
        '<p class="muted small">After adding it, add its beds on the Beds tab.</p>' +
        '<div class="form-actions start"><button class="btn btn-sm" type="submit">Add salon</button></div><div class="error-text" data-error></div></form>';
    } else if (t === 'beds') {
      html += '<p class="muted mb">Rename beds, change their type, put them in order, add new ones or remove old ones. Old sessions keep the bed name they had.</p>' +
        d.shops.filter(function (s) { return s.active; }).map(function (s) {
          var beds = d.beds.filter(function (b) { return b.shop === s.name && b.active; });
          return '<div class="panel set-card"><div class="section-label">' + esc(s.name) + ' – ' + beds.length + ' bed' + (beds.length === 1 ? '' : 's') + '</div>' +
            '<table class="data set-table"><tbody>' + beds.map(function (b, i) {
              return '<tr><td><form data-form="settings-bed" data-id="' + b.id + '" class="inline-form">' +
                '<input name="label" value="' + esc(b.label) + '" maxlength="40" required aria-label="Bed name">' +
                '<select name="type"><option' + (b.type === 'Stand-up' ? ' selected' : '') + '>Stand-up</option><option' + (b.type === 'Lay-down' ? ' selected' : '') + '>Lay-down</option></select>' +
                '<button class="btn btn-sm btn-ghost" type="submit">Save</button></form></td>' +
                '<td class="nowrap"><button class="link-btn" data-action="bed-move" data-id="' + b.id + '" data-dir="up"' + (i ? '' : ' disabled') + ' aria-label="Move up">↑</button> ' +
                '<button class="link-btn" data-action="bed-move" data-id="' + b.id + '" data-dir="down"' + (i < beds.length - 1 ? '' : ' disabled') + ' aria-label="Move down">↓</button> ' +
                '<button class="link-btn danger-text" data-action="bed-remove" data-id="' + b.id + '" data-name="' + esc(b.name) + '">Remove</button>' +
                (b.status === 'occupied' ? ' <span class="tag warn">in use</span>' : '') + '</td></tr>';
            }).join('') + '</tbody></table>' +
            '<form data-form="settings-bed-new" data-shop="' + esc(s.name) + '" class="inline-form mt">' +
            '<input name="label" placeholder="New bed, e.g. Stand-up 4" maxlength="40" required aria-label="New bed name">' +
            '<select name="type"><option>Stand-up</option><option>Lay-down</option></select>' +
            '<button class="btn btn-sm" type="submit">Add bed</button></form><div class="error-text" data-error></div></div>';
        }).join('');
    } else if (t === 'prices') {
      var live = d.products.filter(function (p) { return !p.archived; });
      html += '<p class="muted mb">Change any price, name or minutes, show or hide items (e.g. switch a special offer on or off), add new courses or offers, ' +
        'and put them in order. Changes only affect new sales – past sales keep the price they were sold at.</p>' +
        '<div class="scroll"><table class="data set-table prices"><thead><tr><th>Name</th><th>Type</th><th>Minutes / length</th><th>Price £</th><th>Shown</th><th>Staff note</th><th></th></tr></thead><tbody>' +
        live.map(function (p, i) { return productRow(p, i, live.length); }).join('') + '</tbody></table></div>' +
        '<form data-form="settings-product-new" class="panel set-card mt"><div class="section-label">Add a course or offer</div>' + productFields({ category: 'package', active: 1 }) +
        '<div class="form-actions start"><button class="btn btn-sm" type="submit">Add</button></div><div class="error-text" data-error></div></form>';
    } else {
      var r = d.rules, info = d.rule_info;
      html += '<p class="muted mb">These rules apply straight away to new sessions and sales. Minutes already bought keep the expiry date they were given.</p>' +
        '<form data-form="settings-rules" class="panel set-card"><div class="form-grid">' +
        Object.keys(info).map(function (k) {
          return '<label class="field"><span>' + esc(info[k].label) + '</span><input type="number" name="' + k + '" min="' + info[k].min + '" max="' + info[k].max + '" value="' + r[k] + '" required>' +
            '<small class="muted">' + info[k].min + '–' + info[k].max + ' · normally ' + info[k].default + '</small></label>';
        }).join('') + '</div><div class="form-actions start"><button class="btn btn-sm" type="submit">Save rules</button></div><div class="error-text" data-error></div></form>' +
        '<form data-form="settings-signups" class="panel set-card"><div class="section-label">New customer sign-ups</div>' +
        '<p class="muted small mb">Customers who sign up <b>in store</b> on the salon PC or iPad (Customer Login icon) are approved straight away – no manager check needed.</p>' +
        '<label class="check"><input type="checkbox" name="auto_approve"' + (d.auto_approve_signups ? ' checked' : '') + '> ' +
        '<span><b>Also approve sign-ups from home automatically</b><br><span class="muted small">Normally customers who sign up on their own phone or computer wait in ' +
        '"New sign-ups to check" until a manager has looked at them.</span></span></label>' +
        '<div class="form-actions start"><button class="btn btn-sm" type="submit">Save</button>' +
        '<button class="btn btn-sm btn-ghost" type="button" data-action="salon-link-reset">Change the salon PC / iPad link</button></div>' +
        '<div class="error-text" data-error></div></form>' +
        '<form data-form="wage-rate-settings" class="panel set-card"><div class="form-grid">' +
        '<label class="field"><span>Staff pay per hour (£)</span><input type="number" name="rate" min="1" max="100" step="0.01" value="' + d.pay_rate.toFixed(2) + '" required>' +
        '<small class="muted">Used for wages that aren\'t approved yet</small></label></div>' +
        '<div class="form-actions start"><button class="btn btn-sm" type="submit">Save pay rate</button></div><div class="error-text" data-error></div></form>' +
        '<p class="muted small">Other settings: staff logins (More → Staff accounts), email & SMS, backups and the backup email address are in the More menu.</p>';
    }
    return html + '</div>';
  }

  function productFields(p) {
    var unl = p.category === 'unlimited';
    return '<div class="form-grid">' +
      '<label class="field"><span>Name</span><input name="name" value="' + esc(p.name || '') + '" maxlength="60" required></label>' +
      '<label class="field"><span>Type</span><select name="category" data-product-cat>' + d_cats().map(function (c) {
        return '<option value="' + c + '"' + (c === p.category ? ' selected' : '') + '>' + CAT_LABEL[c] + '</option>'; }).join('') + '</select></label>' +
      '<label class="field" data-show="mins"' + (unl ? ' hidden' : '') + '><span>Minutes added</span><input type="number" name="minutes" min="1" max="1000" value="' + (p.minutes || '') + '"></label>' +
      '<label class="field" data-show="period"' + (unl ? '' : ' hidden') + '><span>Lasts</span><span class="inline-form"><input type="number" name="period_count" min="1" max="366" value="' + (p.period_count || 7) + '">' +
      '<select name="period_unit"><option value="day"' + (p.period_unit !== 'month' ? ' selected' : '') + '>days</option><option value="month"' + (p.period_unit === 'month' ? ' selected' : '') + '>months</option></select></span></label>' +
      '<label class="field"><span>Price £</span><input type="number" name="price" min="0" max="1000" step="0.01" value="' + (p.price != null ? Number(p.price).toFixed(2) : '') + '" required></label>' +
      '<label class="field wide"><span>Note for staff (e.g. free gift)</span><input name="note" value="' + esc(p.note || '') + '" maxlength="200"></label>' +
      '<label class="check"><input type="checkbox" name="active"' + (p.active ? ' checked' : '') + '><span>Shown to staff</span></label></div>';
  }
  function d_cats() { return (state.settings && state.settings.categories) || ['session', 'package', 'offer', 'unlimited']; }

  function productRow(p, i, n) {
    var len = p.category === 'unlimited' ? RULES.package_daily_minutes + ' min a day · ' + periodText(p) : p.minutes + ' min';
    return '<tr' + (p.active ? '' : ' class="muted-row"') + '><td><b>' + esc(p.name) + '</b></td><td>' + CAT_LABEL[p.category] + '</td><td>' + esc(len) + '</td>' +
      '<td class="num">' + money(p.price) + '</td><td>' + (p.active ? '<span class="tag ok">Shown</span>' : '<span class="tag muted">Hidden</span>') + '</td>' +
      '<td class="small muted">' + esc(p.note || '') + '</td><td class="nowrap">' +
      '<button class="link-btn" data-action="product-move" data-id="' + p.id + '" data-dir="up"' + (i ? '' : ' disabled') + ' aria-label="Move up">↑</button> ' +
      '<button class="link-btn" data-action="product-move" data-id="' + p.id + '" data-dir="down"' + (i < n - 1 ? '' : ' disabled') + ' aria-label="Move down">↓</button> ' +
      '<button class="link-btn" data-action="product-edit" data-id="' + p.id + '">Edit</button> ' +
      '<button class="link-btn danger-text" data-action="product-remove" data-id="' + p.id + '" data-name="' + esc(p.name) + '">Remove</button></td></tr>';
  }

  function productPayload(f) {
    return { name: f.name.value, category: f.category.value, minutes: Number(f.minutes.value) || 0, price: Number(f.price.value),
             note: f.note.value, active: f.active.checked, period_unit: f.period_unit.value, period_count: Number(f.period_count.value) || null };
  }

  async function settingsChanged(msg) {
    toast(msg);
    try { await loadConfig(); } catch (e) { /* ignore */ }
    try { state.products = await api('/api/products'); } catch (e) { /* ignore */ }
    loadRooms(true);
    var keep = state.settingsTab, scroll = (topModal() && topModal().querySelector('.modal-body')) ? topModal().querySelector('.modal-body').scrollTop : 0;
    await openSettings(keep);
    var mb = topModal() && topModal().querySelector('.modal-body'); if (mb) mb.scrollTop = scroll;
  }

  // ------------------------------------------------------------------ wages (managers only)
  var DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  function mondayOf(d) {
    var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x;
  }
  function weekLabel(iso) {
    var p = iso.split('-'), d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    var end = new Date(d); end.setDate(end.getDate() + 6);
    var f = function (x) { return x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); };
    return f(d) + ' – ' + f(end) + ' ' + end.getFullYear();
  }
  function shiftWeek(iso, n) {
    var p = iso.split('-'), d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + n * 7);
    return isoDate(d);
  }
  function hrs(n) { return (Math.round(n * 100) / 100).toString(); }

  // Shrink a phone photo before uploading (keeps it readable, well under the size limit)
  function shrinkPhoto(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () { reject(new Error('That photo couldn\'t be opened')); };
      fr.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('That photo type can\'t be read here – use a JPG or PNG photo')); };
        img.onload = function () {
          var max = 2400, w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, max / Math.max(w, h));
          var cv = document.createElement('canvas');
          cv.width = Math.round(w * k); cv.height = Math.round(h * k);
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          cv.toBlob(function (b) { b ? resolve(b) : reject(new Error('Couldn\'t prepare the photo')); }, 'image/jpeg', 0.88);
        };
        img.src = fr.result;
      };
      fr.readAsDataURL(file);
    });
  }

  async function openWages(week) {
    if (!week) { var lw = mondayOf(new Date()); lw.setDate(lw.getDate() - 7); week = isoDate(lw); }
    var w;
    try { w = await api('/api/wages?week=' + week); } catch (e) { fail(e); return; }
    state.wages = w;
    closeAllModals();
    var setup = w.ai_ready ? '' :
      '<div class="alert warn mb"><b>Automatic reading isn\'t switched on yet.</b> In Render, add the setting <code>ANTHROPIC_API_KEY</code> ' +
      '(a key from console.anthropic.com, with some credit). Until then you can upload the photo and type the hours in beside it.</div>';
    var cards = w.shops.map(function (shop) {
      var ts = w.timesheets.find(function (t) { return t.shop === shop; });
      var up = '<label class="btn btn-sm' + (ts ? ' btn-ghost' : '') + ' file-btn">' + (ts ? 'Replace photo' : 'Upload photo') +
        '<input type="file" accept="image/*" data-wage-photo="' + esc(shop) + '"></label>';
      var sheet = '<div class="mt"><a class="link-btn small" href="/print/hours-sheet?shop=' + encodeURIComponent(shop) + '&week=' + shiftWeek(w.week_start, 1) +
        '" target="_blank" rel="noopener">Print hours sheet for w/c ' + esc(weekLabel(shiftWeek(w.week_start, 1)).split(' – ')[0]) + '</a></div>';
      if (!ts) {
        return '<div class="panel wage-card"><h3>' + esc(shop) + '</h3><p class="muted small">No hours sheet for this week yet.</p>' +
          '<div class="form-actions start">' + up + '<button class="btn btn-sm btn-ghost" data-action="wage-type" data-shop="' + esc(shop) + '">Type hours in</button></div>' + sheet + '</div>';
      }
      return '<div class="panel wage-card"><h3>' + esc(shop) + ' <span class="tag ' + (ts.status === 'approved' ? 'ok' : 'warn') + '">' +
        (ts.status === 'approved' ? 'Approved' : 'Not approved') + '</span></h3>' +
        '<div class="wage-sum"><b>' + hrs(ts.total_hours) + '</b> hours · <b>' + money(ts.total_pay) + '</b> · ' + ts.people.length + ' staff</div>' +
        '<div class="form-actions start"><button class="btn btn-sm" data-action="wage-open" data-id="' + ts.id + '">Open</button>' +
        (ts.status !== 'approved' ? up : '') + '</div>' + sheet + '</div>';
    }).join('');
    var people = w.people.length ?
      '<table class="data"><thead><tr><th>Name</th><th>Salon</th><th class="num">Hours</th><th class="num">Gross pay</th></tr></thead><tbody>' +
      w.people.map(function (p) {
        return '<tr><td>' + esc(p.name) + '</td><td class="muted">' + esc(p.shops.filter(function (v, i, a) { return a.indexOf(v) === i; }).join(', ')) + '</td>' +
          '<td class="num">' + hrs(p.hours) + '</td><td class="num">' + money(p.pay) + '</td></tr>';
      }).join('') +
      '<tr class="total-row"><td>Total</td><td></td><td class="num">' + hrs(w.total_hours) + '</td><td class="num">' + money(w.total_pay) + '</td></tr></tbody></table>' +
      '<p class="muted small mt">Gross pay before tax and NI. Someone who works at both salons is added together by name.</p>' +
      '<div class="form-actions start"><a class="btn btn-sm" href="/api/wages/export/week?week=' + w.week_start + '" download>Download Excel</a></div>'
      : '<div class="empty">No hours for this week yet.</div>';
    openModal('Wages',
      '<div class="week-nav"><button class="btn btn-sm btn-ghost" data-action="wage-week" data-week="' + shiftWeek(w.week_start, -1) + '">‹ Previous</button>' +
      '<b>Week ' + esc(weekLabel(w.week_start)) + '</b>' +
      '<button class="btn btn-sm btn-ghost" data-action="wage-week" data-week="' + shiftWeek(w.week_start, 1) + '">Next ›</button></div>' +
      '<p class="muted mb">Pay rate <b>' + money(w.rate) + ' an hour</b> <button type="button" class="link-btn small" data-action="wage-rate">Change</button></p>' +
      setup + '<div class="wage-cards">' + cards + '</div>' +
      '<div class="section-label mt">This week\'s pay</div>' + people, { wide: true, noFocus: true });
  }

  async function uploadWagePhoto(shop, file, read) {
    var blob;
    try { blob = await shrinkPhoto(file); } catch (e) { fail(e); return; }
    state.wagePending = { shop: shop, blob: blob };
    var busy = openModal('Reading the photo', '<p class="muted">' + (read ? 'Reading ' + esc(shop) + '\'s hours sheet… this can take up to a minute.' : 'Uploading…') + '</p><div class="spinner"></div>', { noFocus: true });
    try {
      var fd = new FormData();
      fd.append('photo', blob, 'hours.jpg');
      var ts = await api('/api/wages/upload?shop=' + encodeURIComponent(shop) + '&week=' + state.wages.week_start + '&read=' + (read ? '1' : '0'), { form: fd });
      busy.remove();
      openTimesheet(ts);
    } catch (e) {
      busy.remove();
      openModal('Couldn\'t read the photo', '<p>' + esc(e.message) + '</p><div class="form-actions">' +
        '<button class="btn btn-ghost" data-action="close-modal">Cancel</button>' +
        '<button class="btn" data-action="wage-upload-plain">Upload it and type the hours in</button></div>', { noFocus: true });
    }
  }

  function timesheetRows(ts) {
    var grid = {}, names = [];
    ts.lines.forEach(function (l) {
      if (!grid[l.staff_name]) { grid[l.staff_name] = {}; names.push(l.staff_name); }
      var cell = grid[l.staff_name][l.day] || { hours: 0, times: [], unsure: false, notes: [] };
      cell.hours += l.hours; if (l.times) cell.times.push(l.times);
      cell.unsure = cell.unsure || !!l.unsure; if (l.note) cell.notes.push(l.note);
      grid[l.staff_name][l.day] = cell;
    });
    return names.map(function (n) { return { name: n, days: grid[n] }; });
  }

  function timesheetRowHtml(row, locked) {
    var dis = locked ? ' disabled' : '';
    return '<tr data-wage-row><td><input type="text" data-wage-name value="' + esc(row.name) + '" placeholder="Name" maxlength="60"' + dis + '></td>' +
      DAYS.map(function (d, i) {
        var c = (row.days || {})[i];
        var tip = c ? [c.times.join(', '), c.notes.join('; ')].filter(Boolean).join(' – ') : '';
        return '<td><input type="number" min="0" max="16" step="0.25" inputmode="decimal" data-wage-day="' + i + '" value="' + (c && c.hours ? hrs(c.hours) : '') + '"' +
          (c && c.unsure ? ' class="unsure"' : '') + (tip ? ' title="' + esc(tip) + '" data-times="' + esc(c.times.join(', ')) + '"' : '') + dis + '>' +
          (c && c.times.length ? '<div class="times">' + esc(c.times.join(', ')) + '</div>' : '') + '</td>';
      }).join('') +
      '<td class="num" data-wage-hours></td><td class="num" data-wage-pay></td>' +
      '<td>' + (locked ? '' : '<button type="button" class="link-btn" data-action="wage-del-row" aria-label="Remove">×</button>') + '</td></tr>';
  }

  function openTimesheet(ts) {
    state.timesheet = ts;
    var locked = ts.status === 'approved';
    var rows = timesheetRows(ts);
    var unsure = ts.lines.filter(function (l) { return l.unsure; }).length;
    var photo = ts.has_photo ? '<a href="/api/wages/' + ts.id + '/photo" target="_blank" rel="noopener" title="Open full size">' +
      '<img class="wage-photo" src="/api/wages/' + ts.id + '/photo?v=' + encodeURIComponent(ts.photo || '') + '" alt="Hours sheet photo"></a>' +
      '<div class="muted small">Click the photo to open it full size.</div>' : '<div class="empty">No photo</div>';
    openModal(ts.shop + ' – week ' + weekLabel(ts.week_start),
      (locked ? '<div class="alert ok-alert mb">Approved by ' + esc(ts.approved_by || '') + '. Unlock to make changes.</div>' :
        (ts.read_by_ai ? '<div class="alert warn mb">Read from the photo – check every line against the sheet before approving.' +
          (unsure ? ' <b>' + unsure + (unsure === 1 ? ' entry was' : ' entries were') + ' hard to read</b> (highlighted).' : '') +
          (ts.ai_notes ? '<div class="small mt">' + esc(ts.ai_notes) + '</div>' : '') + '</div>' : '')) +
      '<div class="wage-edit"><div class="wage-photo-box">' + photo + '</div><div class="wage-grid-box">' +
      '<div class="scroll"><table class="data wage-grid"><thead><tr><th>Name</th>' + DAYS.map(function (d) { return '<th>' + d + '</th>'; }).join('') +
      '<th class="num">Hours</th><th class="num">Pay</th><th></th></tr></thead><tbody data-wage-body>' +
      (rows.length ? rows : [{ name: '', days: {} }]).map(function (r) { return timesheetRowHtml(r, locked); }).join('') +
      '</tbody><tfoot><tr class="total-row"><td>Total</td>' + DAYS.map(function (d, i) { return '<td class="num" data-wage-daytotal="' + i + '"></td>'; }).join('') +
      '<td class="num" data-wage-total-hours></td><td class="num" data-wage-total-pay></td><td></td></tr></tfoot></table></div>' +
      (locked ? '' : '<button type="button" class="btn btn-sm btn-ghost mt" data-action="wage-add-row">+ Add person</button>') +
      '<p class="muted small mt">Hours for each day as written on the sheet (e.g. 7, 5.5). Rate ' + money(ts.rate) + ' an hour. Gross pay before tax and NI.</p>' +
      '</div></div>' +
      '<div class="form-actions">' +
      (locked ? '<button class="btn btn-ghost" data-action="wage-unlock">Unlock</button>' :
        '<button class="btn btn-danger btn-ghost" data-action="wage-delete">Delete</button>' +
        '<button class="btn btn-ghost" data-action="wage-save">Save</button>' +
        '<button class="btn" data-action="wage-approve">Approve</button>') + '</div>',
      { wide: true, noFocus: true });
    recalcTimesheet();
  }

  function readTimesheet() {
    var lines = [], m = topModal();
    m.querySelectorAll('[data-wage-row]').forEach(function (tr) {
      var name = tr.querySelector('[data-wage-name]').value.trim();
      tr.querySelectorAll('[data-wage-day]').forEach(function (inp) {
        var h = Number(inp.value);
        if (name && h > 0) lines.push({ staff_name: name, day: Number(inp.dataset.wageDay), hours: h, times: inp.dataset.times || '', unsure: false });
      });
    });
    return lines;
  }

  function recalcTimesheet() {
    var m = topModal(), ts = state.timesheet;
    if (!m || !m.querySelector('[data-wage-body]')) return;
    var dayTot = [0, 0, 0, 0, 0, 0, 0], tot = 0;
    m.querySelectorAll('[data-wage-row]').forEach(function (tr) {
      var t = 0;
      tr.querySelectorAll('[data-wage-day]').forEach(function (inp) { var h = Number(inp.value) || 0; t += h; dayTot[Number(inp.dataset.wageDay)] += h; });
      tot += t;
      tr.querySelector('[data-wage-hours]').textContent = t ? hrs(t) : '';
      tr.querySelector('[data-wage-pay]').textContent = t ? money(Math.round(t * ts.rate * 100) / 100) : '';
    });
    dayTot.forEach(function (v, i) { m.querySelector('[data-wage-daytotal="' + i + '"]').textContent = v ? hrs(v) : ''; });
    m.querySelector('[data-wage-total-hours]').textContent = hrs(tot);
    m.querySelector('[data-wage-total-pay]').textContent = money(Math.round(tot * ts.rate * 100) / 100);
  }

  async function saveTimesheet(status) {
    var ts = state.timesheet;
    var names = {};
    var dup = false;
    topModal().querySelectorAll('[data-wage-name]').forEach(function (i) { var k = i.value.trim().toLowerCase(); if (k) { if (names[k]) dup = true; names[k] = 1; } });
    if (dup) { toast('The same name is on two rows – put their hours on one row', true); return null; }
    var res = await api('/api/wages/' + ts.id, { method: 'PUT', body: { lines: readTimesheet(), status: status || null } });
    return res;
  }

  // ------------------------------------------------------------------ catch up after an outage
  var OFFLINE_STATUS = {
    ready: ['ok', 'Ready'], check: ['warn', 'Check'], problem: ['bad', 'Problem'],
    done: ['muted', 'Already entered'], marked: ['muted', 'Ticked on sheet']
  };

  function offlineWhen(l) {
    if (!l.date) return esc(l.date_text || '—');
    var p = l.date.split('-');
    return p[2] + '/' + p[1] + '/' + p[0] + (l.time ? ' ' + l.time : '');
  }

  function offlineTable(lines) {
    if (!lines.length) return '<div class="empty">No lines found on the Session log or Sales log.</div>';
    var counts = {};
    lines.forEach(function (l) { var k = l.entered ? 'entered' : l.status; counts[k] = (counts[k] || 0) + 1; });
    var summary = (counts.entered ? '<span class="tag ok">' + counts.entered + ' entered</span> ' : '') + Object.keys(OFFLINE_STATUS).filter(function (k) { return counts[k]; }).map(function (k) {
      return '<span class="tag ' + OFFLINE_STATUS[k][0] + '">' + counts[k] + ' ' + OFFLINE_STATUS[k][1].toLowerCase() + '</span>';
    }).join(' ');
    var body = lines.map(function (l, i) {
      var st = l.entered ? ['ok', 'Entered ✓'] : (OFFLINE_STATUS[l.status] || ['muted', l.status]);
      var canTick = !l.entered && (l.status === 'ready' || l.status === 'check' || l.status === 'marked' || (l.kind === 'sale' && l.customer_id && /what was bought/i.test(l.message)));
      var who = l.customer_id ? esc(l.customer_name) + (l.customer_number ? ' <span class="muted small">#' + esc(l.customer_number) + '</span>' : '')
        : '<span class="error-text">' + esc(l.customer_text || '—') + '</span>';
      var what;
      if (l.kind === 'session') {
        what = (l.minutes || '?') + ' min' + (l.bed ? ' · ' + esc(l.bed) : '') + (l.pay ? ' · <span class="muted">' + esc(l.pay) + '</span>' : '');
      } else {
        what = '<select data-offline-product="' + i + '"' + (l.entered ? ' disabled' : '') + '><option value="">Choose…</option>' +
          state.offlineProducts.map(function (p) { return '<option value="' + p.id + '"' + (p.id === l.product_id ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
          '</select>' + (l.product_text && !l.product_id ? '<div class="muted small">Written: ' + esc(l.product_text) + '</div>' : '') +
          '<div class="small">' + (l.price != null ? money(l.price) : '<span class="muted">price list</span>') + (l.paid_by ? ' · ' + esc(l.paid_by) : '') + '</div>';
      }
      return '<tr class="' + (l.entered ? 'entered-row' : '') + '"><td><input type="checkbox" data-offline-tick="' + i + '"' +
        (canTick ? '' : ' disabled') + (canTick && l.status === 'ready' ? ' checked' : '') + ' aria-label="Enter this line"></td>' +
        '<td class="nowrap">' + offlineWhen(l) + '<div class="muted small">' + esc(l.sheet || 'By hand') + (l.row ? ' row ' + l.row : '') + '</div></td>' +
        '<td>' + (l.kind === 'session' ? 'Session' : 'Sale') + '</td><td>' + who + '</td><td>' + what + '</td>' +
        '<td><span class="tag ' + st[0] + '">' + st[1] + '</span><div class="small muted">' + esc(l.message || '') + '</div></td></tr>';
    }).join('');
    return '<div class="tags mb">' + summary + '</div>' +
      '<div class="scroll"><table class="data offline-table"><thead><tr><th></th><th>When</th><th>Type</th><th>Customer</th><th>What</th><th>Check</th></tr></thead><tbody>' +
      body + '</tbody></table></div>' +
      '<p class="muted small mt">Ticked lines are entered with their real date and time – no bed is used. "Check" lines aren\'t ticked: tick them only if you\'re sure. ' +
      'Lines with a problem can\'t be entered – fix the sheet and upload it again, or enter them by hand below.</p>' +
      '<div class="form-actions"><button class="btn" type="button" data-action="offline-apply">Enter ticked lines</button></div>';
  }

  function bedOptions(salon) {
    var rooms = (state.rooms || []).filter(function (r) { return !salon || r.name.indexOf(salon) === 0; });
    return rooms.map(function (r) { return '<option>' + esc(shortBed(r.name)) + '</option>'; }).join('') + '<option value="">Not sure</option>';
  }

  async function openCatchUp() {
    var products = [];
    try { products = await api('/api/products'); } catch (e) { /* use none */ }
    state.offlineProducts = products.filter(function (p) { return p.active !== 0; });
    state.offlineLines = [];
    var salon = shopForNew() || SHOP_NAMES[0];
    openModal('Catch up after an outage',
      '<p class="muted mb">Enter what was written on the offline <b>Session log</b> and <b>Sales log</b>. Each line keeps its real date and time and doesn\'t use a bed. ' +
      'The system remembers every line it enters, so nothing can go in twice – that replaces the "Entered in system" tick.</p>' +
      '<form data-form="offline-check" class="mb"><div class="section-label">1. Upload the filled-in offline list (Excel)</div>' +
      '<div class="copy-row"><input type="file" name="file" accept=".xlsx" required aria-label="Offline list file"><button class="btn" type="submit">Check the file</button></div>' +
      '<div class="error-text" data-error></div></form>' +
      '<div data-offline-result></div>' +
      '<form data-form="offline-manual" class="offline-manual mt"><div class="section-label">2. Or enter a line from a paper log</div>' +
      '<div class="pay-choice mb" role="radiogroup"><label class="check"><input type="radio" name="kind" value="session" checked><span>Bed session</span></label>' +
      '<label class="check"><input type="radio" name="kind" value="sale"><span>Sale</span></label></div>' +
      '<div class="form-grid">' +
      '<label class="field"><span>Date</span><input type="date" name="date" value="' + isoDate(new Date()) + '" max="' + isoDate(new Date()) + '" required></label>' +
      '<label class="field"><span>Time</span><input type="time" name="time" value="12:00"></label>' +
      '<label class="field"><span>Salon</span><select name="salon">' + SHOP_NAMES.map(function (n) { return '<option' + (n === salon ? ' selected' : '') + '>' + esc(n) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Customer</span><input type="search" data-offline-cust placeholder="Name, phone, postcode or customer no." autocomplete="off"><input type="hidden" name="customer_id"></label>' +
      '</div><div data-offline-cust-results class="offline-cust-results"></div>' +
      '<div class="form-grid" data-for="session">' +
      '<label class="field"><span>Bed</span><select name="bed">' + bedOptions(salon) + '</select></label>' +
      '<label class="field"><span>Minutes</span><input type="number" name="minutes" min="1" max="' + RULES.max_session_minutes + '" placeholder="e.g. 9"></label>' +
      '<label class="field"><span>Paid with</span><select name="paid_with"><option value="">Work it out</option><option value="minutes">Minutes</option><option value="package">Package</option></select></label>' +
      '</div>' +
      '<div class="form-grid hidden" data-for="sale">' +
      '<label class="field"><span>What was bought</span><select name="product_id"><option value="">Choose…</option>' +
        state.offlineProducts.map(function (p) { return '<option value="' + p.id + '" data-price="' + p.price + '">' + esc(p.name) + ' – ' + money(p.price) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Price paid £</span><input type="number" name="price" min="0" step="0.01" placeholder="Price list"></label>' +
      '<label class="field"><span>Paid by</span><select name="paid_by"><option>Card</option><option>Cash</option></select></label>' +
      '</div>' +
      '<div class="error-text" data-error></div><div data-manual-result></div>' +
      '<div class="form-actions"><button class="btn" type="submit">Enter this line</button></div></form>' +
      '<p class="muted small mt">No offline list? <a href="/print/offline-log" target="_blank" rel="noopener">Print blank log sheets</a> to keep by the till. ' +
      '<button type="button" class="link-btn small" data-action="offline-history">Show lines already entered</button></p><div data-offline-history></div>',
      { wide: true, noFocus: true });
  }

  function offlineLineFromManual(f, force) {
    var kind = f.querySelector('input[name=kind]:checked').value;
    if (!f.customer_id.value) throw new Error('Search for the customer and pick them from the list');
    var line = { kind: kind, date: f.date.value, time: f.time.value || '12:00', salon: f.salon.value,
                 customer_id: Number(f.customer_id.value), sheet: 'By hand', force: !!force };
    if (kind === 'session') {
      if (!Number(f.minutes.value)) throw new Error('Enter the minutes');
      line.bed = f.bed.value; line.minutes = Number(f.minutes.value); line.paid_with = f.paid_with.value;
    } else {
      if (!f.product_id.value) throw new Error('Choose what was bought');
      line.product_id = Number(f.product_id.value); line.price = f.price.value === '' ? null : Number(f.price.value); line.paid_by = f.paid_by.value;
    }
    return line;
  }

  async function submitManualLine(f, force) {
    var res = await api('/api/offline/apply', { body: { lines: [offlineLineFromManual(f, force)] } });
    var l = res.lines[0], box = f.querySelector('[data-manual-result]');
    if (l.entered) {
      box.innerHTML = '<div class="alert ok-alert">Entered: ' + esc(l.customer_name) + ' – ' + esc(l.message) + '</div>';
      toast('Line entered for ' + l.customer_name);
      f.minutes.value = ''; f.price.value = '';
    } else {
      box.innerHTML = '<div class="alert warn">' + esc(l.message) +
        ((l.status === 'check') ? ' <button type="button" class="btn btn-sm" data-action="offline-manual-force">Enter anyway</button>' : '') + '</div>';
    }
  }

  // ------------------------------------------------------------------ offline list reminder (once a day, per computer)
  function todayKey() { return isoDate(new Date()); }
  function storeGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function storeSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* storage blocked */ } }
  function showOfflineReminder() {
    var due = storeGet('ttcOfflineList') !== todayKey() && storeGet('ttcOfflineLater') !== todayKey();
    $('offlineReminder').classList.toggle('hidden', !due);
  }
  document.addEventListener('click', function (e) {
    if (e.target.closest('[data-offline-download]')) {
      document.querySelectorAll('.menu-list').forEach(function (m) { m.classList.add('hidden'); });
      storeSet('ttcOfflineList', todayKey());
      setTimeout(showOfflineReminder, 300);
      toast('Offline list downloading – it\'s in your Downloads folder');
    }
  });

  // ------------------------------------------------------------------ desktop shortcut
  var installPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; });
  window.addEventListener('appinstalled', function () { installPrompt = null; toast('Installed – look for The Tanning Co. on your desktop / start menu'); });

  function isInstalled() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  }

  async function openShortcut() {
    var link = location.origin + '/login';
    state.customerLink = location.origin + '/customer';
    try {
      var links = await api('/api/shortcut-link');
      link = links.url; state.customerLink = links.customer_url || state.customerLink;
      state.salonLink = links.customer_salon_url;
    } catch (e) { /* use this page's address */ }
    state.shortcutLink = link;
    var ua = navigator.userAgent;
    var ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var mac = /Macintosh/.test(ua) && !ios;
    var edge = /Edg\//.test(ua);
    var install;
    if (isInstalled()) {
      install = '<p class="ok-text">The app is already installed on this device.</p>';
    } else if (installPrompt) {
      install = '<button class="btn" data-action="install-app">Install on this computer</button>' +
        '<p class="muted small mt">Adds a Tanning Co. icon to the desktop / start menu that opens the system in its own window.</p>';
    } else if (ios) {
      install = '<p class="muted small">In Safari, tap <b>Share</b> then <b>Add to Home Screen</b>.</p>';
    } else if (mac && !/Chrome|Edg/.test(ua)) {
      install = '<p class="muted small">In Safari, choose <b>File → Add to Dock</b>. Or use the Mac shortcut file below.</p>';
    } else {
      install = '<p class="muted small">In ' + (edge ? 'Edge, open the <b>…</b> menu → <b>Apps</b> → <b>Install this site as an app</b>.'
        : 'Chrome, click the install icon at the right of the address bar, or open the <b>⋮</b> menu → <b>Cast, save and share</b> → <b>Install page as app</b>.') + '</p>';
    }
    var mail = 'mailto:?subject=' + encodeURIComponent('The Tanning Co. staff system') +
      '&body=' + encodeURIComponent('Here is the link to the staff system:\n' + link + '\n\nSign in with your own username and password.');
    openModal('Desktop shortcuts & links',
      '<div class="shortcut">' +
      '<div class="section-label">This computer</div>' + install +
      '<div class="section-label mt">Share with the team</div>' +
      '<p class="muted small mb">The link opens the sign-in page. Everyone signs in with their own login – managers get the manager options, staff get the staff options. Never share passwords.</p>' +
      '<div class="copy-row"><input type="text" readonly value="' + esc(link) + '" aria-label="Staff system link" data-shortcut-link>' +
      '<button class="btn" data-action="copy-link">Copy link</button></div>' +
      '<div class="form-actions start">' +
      (navigator.share ? '<button class="btn btn-ghost" data-action="share-link">Share…</button>' : '') +
      '<a class="btn btn-ghost" href="' + esc(mail) + '">Email link</a>' +
      '<a class="btn btn-ghost" href="/api/shortcut/windows" download>Windows shortcut file</a>' +
      '<a class="btn btn-ghost" href="/api/shortcut/mac" download>Mac shortcut file</a></div>' +
      '<p class="muted small mt">Shortcut files: save to the desktop, or send to someone to save on theirs. Double-click to open the sign-in page.</p>' +
      '<div class="section-label mt">Customer login – salon PC or iPad</div>' +
      '<p class="muted small mb">Puts a <b>Customer Login</b> icon on the shop PC or iPad so customers can check their minutes, expiry dates and package. ' +
      'It opens on "Check my minutes" and logs the customer out by itself after a minute, so the next person never sees their account. ' +
      'New customers who sign up on it are approved straight away – no manager check needed.</p>' +
      '<div class="form-actions start">' +
      '<a class="btn" href="' + esc((state.salonLink || '/customer?shop=1') + '&setup=1') + '" target="_blank" rel="noopener">Set up this ' + (ios ? 'iPad' : 'device') + '</a>' +
      '<a class="btn btn-ghost" href="/api/shortcut/windows?for=customer" download>PC shortcut file</a>' +
      '<a class="btn btn-ghost" href="/api/shortcut/mac?for=customer" download>Mac shortcut file</a></div>' +
      '<ul class="muted small mt steps">' +
      '<li><b>iPad:</b> on the iPad, open this window and tap <b>Set up this iPad</b>. In Safari tap <b>Share</b> → <b>Add to Home Screen</b> → <b>Add</b>.</li>' +
      '<li><b>PC:</b> tap <b>Set up this device</b> on the shop PC and press <b>Install</b> (Chrome or Edge) – it opens in its own window. Or save the <b>PC shortcut file</b> to the desktop.</li></ul>' +
      '<div class="section-label mt">Customers\u2019 own phones</div>' +
      '<p class="muted small mb">Send customers this link (or put it on a poster or your website) so they can sign up and check their minutes at home.</p>' +
      '<div class="copy-row"><input type="text" readonly value="' + esc(state.customerLink) + '" aria-label="Customer link" data-customer-link>' +
      '<button class="btn" data-action="copy-customer-link">Copy link</button></div>' +
      '</div>');
  }

  var actions = {
    'close-modal': function () { closeModal(); },
    'toggle-menu': function (el) {
      var menu = $(el.dataset.menu);
      var open = menu.classList.contains('hidden');
      document.querySelectorAll('.menu-list').forEach(function (m) { m.classList.add('hidden'); });
      if (open) menu.classList.remove('hidden');
    },
    site: function (el) { state.site = el.dataset.site; saveSite(state.site); renderBoard(); renderWaitlist(); },
    'new-customer': function () { closeSearch(); closeAllModals(); openModal('New customer', customerForm()); },
    'open-customer': function (el) { openCustomer(Number(el.dataset.id)); },
    'edit-customer': function () { openModal('Edit customer', customerForm(state.customer)); },
    'add-to-account': function () { openModal('Add courses to ' + state.customer.name + '\'s account', productsHtml(), { wide: true, noFocus: true }); },
    offers: openOffers,
    'offer-toggle': async function (el) {
      try {
        await api('/api/offers/' + el.dataset.id + '/active', { body: { active: el.dataset.active === '1' } });
        state.products = await api('/api/products');
        toast(el.dataset.active === '1' ? 'Offer is now showing' : 'Offer hidden');
        openOffers();
      } catch (e) { fail(e); }
    },
    'wait-pick': function () { openUseMinutes(state.customer, null); },
    'wait-bed': function (el) {
      var c = state.customer, ch = sessionChoice();
      if (!c || !ch) return;
      addToWaitlist({ room_id: Number(el.dataset.room), customer_id: c.id, customer_name: c.name, minutes: ch.minutes, use_package: ch.use_package });
    },
    'wait-any': function (el) {
      var c = state.customer, ch = sessionChoice();
      if (!c || !ch) return;
      addToWaitlist({ room_id: null, shop: el.dataset.shop, customer_id: c.id, customer_name: c.name, minutes: ch.minutes, use_package: ch.use_package });
    },
    'wl-start': async function (el) {
      el.disabled = true;
      try {
        var r = await startWithIdCheck('/api/waitlist/' + el.dataset.id + '/start', { room_id: el.dataset.room ? Number(el.dataset.room) : null });
        toast(r.message);
      } catch (e) { fail(e); }
      loadRooms(true); loadWaitlist(true);
    },
    buy: function (el) { buyProduct(Number(el.dataset.id)); },
    'use-minutes': function () { openUseMinutes(state.customer, null); },
    'quick-min': function (el) { el.closest('form').minutes.value = el.dataset.min; },
    'pick-bed': function (el) {
      var form = el.closest('form') || el.closest('.modal');
      form.querySelectorAll('[data-action=pick-bed]').forEach(function (b) { b.classList.remove('selected'); });
      el.classList.add('selected');
      var input = form.querySelector('input[name=room]');
      if (input) input.value = el.dataset.room;
    },
    'start-bed': function (el) { openStartBed(Number(el.dataset.room)); },
    'pick-customer-for-bed': async function (el) {
      try {
        var c = await api('/api/customers/' + el.dataset.id);
        if (!canUseMinutes(c) && !(c.package_active && c.package_left_today > 0)) {
          state.customer = c;
          toast(c.name + ' has no minutes or package time left today – add courses first', true);
          openCustomer(c.id);
          return;
        }
        state.customer = c;
        openUseMinutes(c, state.pendingBed);
      } catch (e) { fail(e); }
    },
    'id-check': function () {
      var c = state.customer;
      var age = ageFrom(c.dob);
      openModal('ID check in store – ' + c.name,
        '<form data-form="id-check"><p class="muted mb">Check the customer\'s photo ID. They must be 18 or over to use a sunbed.' +
        (c.dob ? ' Date of birth on file: <b>' + ukDate(c.dob) + '</b> (age ' + age + ') – make sure it matches the ID.' : ' Add their date of birth with Edit after the check.') + '</p>' +
        (age !== null && age < 18 ? '<div class="alert bad">Date of birth on file says this customer is under 18.</div>' : '') +
        '<label class="field"><span>ID seen</span>' + idTypeSelect('id_type') + '</label>' +
        '<div class="error-text" data-error></div><div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button>' +
        '<button class="btn" type="submit">ID checked – customer is 18+</button></div></form>', { noFocus: true });
    },
    'existing-minutes': function () { openExistingMinutes(); },
    'shortcut': function () { openShortcut(); },
    'catch-up': function () { openCatchUp(); },
    wages: function () { openWages(); },
    settings: function () { state.settingsTab = 'salons'; openSettings(); },
    'settings-tab': function (el) { state.settingsTab = el.dataset.tab; topModal().querySelector('.modal-body').innerHTML = settingsBody(); },
    'salon-link-reset': async function () {
      if (!await confirmBox('Change the salon link', 'Use this only if the salon PC / iPad link has been shared with customers. ' +
        'Afterwards, set up each salon PC and iPad again (More → Desktop shortcuts & links) or in-store sign-ups will wait for a check.', 'Change link', true)) return;
      try { await api('/api/settings/salon-link/reset', { method: 'POST' }); toast('Salon link changed – set up the shop devices again'); } catch (e) { fail(e); }
    },
    'bed-move': async function (el) {
      try { await api('/api/settings/beds/' + el.dataset.id + '/move?direction=' + el.dataset.dir, { method: 'POST' }); settingsChanged('Bed order saved'); } catch (e) { fail(e); }
    },
    'bed-remove': async function (el) {
      if (!await confirmBox('Remove bed', 'Remove <b>' + esc(el.dataset.name) + '</b> from the bed board? Its past sessions are kept.', 'Remove', true)) return;
      try { await api('/api/settings/beds/' + el.dataset.id, { method: 'DELETE' }); settingsChanged('Bed removed'); } catch (e) { fail(e); }
    },
    'product-move': async function (el) {
      try { await api('/api/settings/products/' + el.dataset.id + '/move?direction=' + el.dataset.dir, { method: 'POST' }); settingsChanged('Order saved'); } catch (e) { fail(e); }
    },
    'product-edit': function (el) {
      var p = state.settings.products.find(function (x) { return x.id === Number(el.dataset.id); });
      openModal('Edit ' + p.name, '<form data-form="settings-product" data-id="' + p.id + '">' + productFields(p) +
        '<p class="muted small">Only new sales use the changes. Customers keep what they already bought.</p>' +
        '<div class="form-actions"><button class="btn" type="submit">Save</button></div><div class="error-text" data-error></div></form>');
    },
    'product-remove': async function (el) {
      if (!await confirmBox('Remove from price list', 'Remove <b>' + esc(el.dataset.name) + '</b>? Past sales of it are kept. (To switch an offer off for now, untick "Shown" instead.)', 'Remove', true)) return;
      try { await api('/api/settings/products/' + el.dataset.id, { method: 'DELETE' }); settingsChanged('Removed from the price list'); } catch (e) { fail(e); }
    },
    'wage-week': function (el) { openWages(el.dataset.week); },
    'wage-open': async function (el) {
      var ts = state.wages.timesheets.find(function (t) { return t.id === Number(el.dataset.id); });
      if (ts) openTimesheet(ts);
    },
    'wage-type': async function (el) {
      try { openTimesheet(await api('/api/wages/new?shop=' + encodeURIComponent(el.dataset.shop) + '&week=' + state.wages.week_start, { method: 'POST' })); }
      catch (e) { fail(e); }
    },
    'wage-upload-plain': async function () {
      var p = state.wagePending; closeModal();
      if (!p) return;
      try {
        var fd = new FormData(); fd.append('photo', p.blob, 'hours.jpg');
        openTimesheet(await api('/api/wages/upload?shop=' + encodeURIComponent(p.shop) + '&week=' + state.wages.week_start + '&read=0', { form: fd }));
      } catch (e) { fail(e); }
    },
    'wage-add-row': function () {
      var body = topModal().querySelector('[data-wage-body]');
      body.insertAdjacentHTML('beforeend', timesheetRowHtml({ name: '', days: {} }, false));
      body.lastElementChild.querySelector('[data-wage-name]').focus();
    },
    'wage-del-row': function (el) { el.closest('tr').remove(); recalcTimesheet(); },
    'wage-save': async function () {
      try { var r = await saveTimesheet(); if (r) { toast('Saved'); state.timesheet = r; } } catch (e) { fail(e); }
    },
    'wage-approve': async function () {
      var ts = state.timesheet;
      if (!await confirmBox('Approve wages', 'Approve ' + esc(ts.shop) + '\'s hours for the week ' + esc(weekLabel(ts.week_start)) + '? They\'ll be locked at ' + money(ts.rate) + ' an hour.', 'Approve')) return;
      try { var r = await saveTimesheet('approved'); if (r) { toast(ts.shop + ' wages approved'); openWages(ts.week_start); } } catch (e) { fail(e); }
    },
    'wage-unlock': async function () {
      var ts = state.timesheet;
      try { openTimesheet(await api('/api/wages/' + ts.id, { method: 'PUT', body: { lines: [], status: 'draft' } })); toast('Unlocked'); } catch (e) { fail(e); }
    },
    'wage-delete': async function () {
      var ts = state.timesheet;
      if (!await confirmBox('Delete hours sheet', 'Delete ' + esc(ts.shop) + '\'s hours and photo for this week?', 'Delete', true)) return;
      try { await api('/api/wages/' + ts.id, { method: 'DELETE' }); toast('Deleted'); openWages(ts.week_start); } catch (e) { fail(e); }
    },
    'wage-rate': function () {
      openModal('Pay rate', '<form data-form="wage-rate"><label class="field"><span>Pay per hour (£)</span>' +
        '<input type="number" name="rate" min="1" max="100" step="0.01" value="' + state.wages.rate.toFixed(2) + '" required></label>' +
        '<p class="muted small">Used for every week that isn\'t approved yet. Approved weeks keep the rate they were approved at.</p>' +
        '<div class="form-actions"><button class="btn" type="submit">Save</button></div></form>');
    },
    'offline-apply': async function (el) {
      var lines = [];
      document.querySelectorAll('[data-offline-tick]:checked').forEach(function (cb) {
        var l = state.offlineLines[Number(cb.dataset.offlineTick)];
        var copy = Object.assign({}, l);
        copy.force = l.status !== 'ready';
        lines.push(copy);
      });
      if (!lines.length) { toast('Tick the lines to enter first', true); return; }
      if (!await confirmBox('Enter ' + lines.length + ' line' + (lines.length > 1 ? 's' : ''), 'Enter the ticked lines into customers\' accounts with their real dates? This can\'t be undone from here.', 'Enter')) return;
      el.disabled = true;
      try {
        var res = await api('/api/offline/apply', { body: { lines: lines } });
        var byKey = {};
        res.lines.forEach(function (l) { byKey[(l.sheet || '') + ':' + l.row] = l; });
        state.offlineLines = state.offlineLines.map(function (l) { return byKey[(l.sheet || '') + ':' + l.row] || l; });
        document.querySelector('[data-offline-result]').innerHTML = '<div class="alert ok-alert">' + esc(res.message) + '</div>' + offlineTable(state.offlineLines);
        toast(res.message);
        loadRooms(true);
      } catch (e) { fail(e); el.disabled = false; }
    },
    'offline-pick': function (el) {
      var f = el.closest('form');
      f.customer_id.value = el.dataset.id;
      f.querySelector('[data-offline-cust]').value = el.dataset.name;
      f.querySelector('[data-offline-cust-results]').innerHTML = '<span class="tag ok">' + esc(el.dataset.name) + '</span> <span class="muted small">' + esc(el.dataset.bal) + '</span>';
    },
    'offline-manual-force': async function (el) {
      try { await submitManualLine(el.closest('form'), true); } catch (e) { fail(e); }
    },
    'offline-history': async function () {
      try {
        var rows = await api('/api/offline/entered');
        document.querySelector('[data-offline-history]').innerHTML = rows.length ?
          '<table class="data"><thead><tr><th>Happened</th><th>Customer</th><th>What</th><th>Entered by</th></tr></thead><tbody>' +
          rows.map(function (r) { return '<tr><td class="nowrap">' + esc(r.happened_at) + '</td><td>' + esc(r.name || '') + '</td><td>' + esc(r.detail) + '</td><td>' + esc(r.staff || '') + ' <span class="muted small">' + fmtDateTime(r.created_at) + '</span></td></tr>'; }).join('') +
          '</tbody></table>' : '<div class="empty">Nothing entered from an offline log yet.</div>';
      } catch (e) { fail(e); }
    },
    'offline-later': function () { storeSet('ttcOfflineLater', todayKey()); showOfflineReminder(); },
    'install-app': async function () {
      if (!installPrompt) return;
      installPrompt.prompt();
      var choice = await installPrompt.userChoice;
      installPrompt = null;
      if (choice && choice.outcome === 'accepted') closeModal();
    },
    'copy-link': async function () {
      var inp = topModal().querySelector('[data-shortcut-link]');
      try { await navigator.clipboard.writeText(state.shortcutLink); }
      catch (e) { inp.select(); document.execCommand('copy'); }
      toast('Link copied');
    },
    'copy-customer-link': async function () {
      var inp = topModal().querySelector('[data-customer-link]');
      try { await navigator.clipboard.writeText(state.customerLink); }
      catch (e) { inp.select(); document.execCommand('copy'); }
      toast('Customer link copied');
    },
    'share-link': async function () {
      try { await navigator.share({ title: 'The Tanning Co. staff system', text: 'Sign in with your own login', url: state.shortcutLink }); }
      catch (e) { /* cancelled */ }
    },
    backups: openBackups,
    'backup-email-now': async function (el) {
      el.disabled = true; el.textContent = 'Sending…';
      try { var r = await api('/api/backups/email-latest', { method: 'POST' }); toast(r.message); openBackups(); }
      catch (e) { fail(e); openBackups(); }
    },
    'backup-now': async function (el) {
      el.disabled = true; el.textContent = 'Backing up…';
      try { await api('/api/backups', { method: 'POST' }); toast('Backup made'); openBackups(); }
      catch (e) { fail(e); el.disabled = false; el.textContent = 'Back up now'; }
    },
    'set-pin': function () {
      openModal('Set PIN for ' + state.customer.name,
        '<form data-form="set-pin"><p class="muted mb">The customer uses this PIN with their mobile number to check their minutes online. Let them type it in themselves if possible.</p>' +
        '<label class="field"><span>New PIN (4–6 digits)</span><input type="password" name="pin" inputmode="numeric" pattern="[0-9]{4,6}" required autocomplete="off"></label>' +
        '<div class="error-text" data-error></div><div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn" type="submit">Save PIN</button></div></form>');
    },
    'delete-customer': async function () {
      var c = state.customer;
      if (!await confirmBox('Delete customer', 'Delete <b>' + esc(c.name) + '</b> and their details? This can\'t be undone. Their past sales stay in the reports.', 'Delete', true)) return;
      try { await api('/api/customers/' + c.id, { method: 'DELETE' }); closeAllModals(); toast(c.name + ' deleted'); loadSignups(); }
      catch (e) { fail(e); }
    },
    finish: async function (el) {
      var r = state.rooms.find(function (x) { return x.id === Number(el.dataset.room); });
      if (!await confirmBox('Finish early', 'End <b>' + esc(r ? r.customer_name : '') + '</b>\'s session on ' + esc(r ? r.name : 'this bed') +
        ' before the time is up? The bed will be free again. Minutes already taken aren\'t given back.', 'Finish')) return;
      try { await api('/api/rooms/' + el.dataset.room + '/finish', { method: 'POST' }); loadRooms(true); loadWaitlist(true); }
      catch (e) { fail(e); }
    },
    clean: async function (el) {
      var r = state.rooms.find(function (x) { return x.id === Number(el.dataset.room); });
      el.disabled = true;
      try {
        await api('/api/rooms/' + el.dataset.room + '/finish', { method: 'POST' });
        toast(shortBed(r ? r.name : 'Bed') + ' is clean and ready');
        loadRooms(true); loadWaitlist(true);
      } catch (e) { el.disabled = false; fail(e); }
    },
    waitlist: function (el) { openWaitlist(Number(el.dataset.room)); },
    'waitlist-remove': async function (el) {
      try {
        await api('/api/waitlist/' + el.dataset.id, { method: 'DELETE' });
        if (el.dataset.room) { closeModal(); openWaitlist(Number(el.dataset.room)); }
        loadWaitlist(true);
      } catch (e) { fail(e); }
    },
    'queue-assign': function (el) {
      openModal('Assign a bed', '<div class="modal-queue" data-queue="' + el.dataset.id + '">' + bedPicker(null, 'free') + '</div>', { noFocus: true });
      topModal().querySelector('.modal-queue').dataset.queue = el.dataset.id;
    },
    'queue-remove': async function (el) {
      if (!await confirmBox('Remove from queue', 'Remove this customer from the queue?', 'Remove', true)) return;
      try { await api('/api/queue/' + el.dataset.id, { method: 'DELETE' }); loadQueue(); }
      catch (e) { fail(e); }
    },
    report: function () {
      var today = new Date().toISOString().slice(0, 10);
      openModal('Daily report', '<label class="field"><span>Date</span><input type="date" data-report-date value="' + today + '" max="' + today + '"></label><div data-report></div>', { noFocus: true });
      loadReport(today);
    },
    'email-campaign': function () { openCampaign('email'); },
    'sms-campaign': function () { openCampaign('sms'); },
    import: function () {
      openModal('Import customers',
        '<form data-form="import"><p class="muted mb">Excel file with <b>Name</b> and <b>Phone</b> columns (Email optional). Numbers already on the system are skipped. Imported customers are <b>not</b> signed up for marketing until they agree.</p>' +
        '<label class="field"><input type="file" name="file" accept=".xlsx,.xls" required></label>' +
        '<div class="error-text" data-error></div><div data-result></div>' +
        '<div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Close</button><button class="btn" type="submit">Import</button></div></form>');
    },
    settings: openSettings,
    'staff-accounts': openStaffAccounts,
    activity: openActivity,
    'staff-reset': function (el) {
      openModal('Reset password – ' + el.dataset.name,
        '<form data-form="staff-reset" data-id="' + el.dataset.id + '"><label class="field"><span>New password (10+ characters)</span><input type="password" name="password" required minlength="10" autocomplete="new-password"></label>' +
        '<p class="muted small">They\'ll be signed out everywhere and need this password to sign back in.</p>' +
        '<div class="error-text" data-error></div><div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn" type="submit">Reset password</button></div></form>');
    },
    'staff-toggle': async function (el) {
      try { await api('/api/staff/' + el.dataset.id + '/active', { body: { active: el.dataset.active === '1' } }); openStaffAccounts(); }
      catch (e) { fail(e); }
    },
    'change-password': function () {
      openModal('Change my password',
        '<form data-form="change-password"><label class="field"><span>Current password</span><input type="password" name="current_password" required autocomplete="current-password"></label>' +
        '<label class="field"><span>New password (10+ characters)</span><input type="password" name="new_password" required minlength="10" autocomplete="new-password"></label>' +
        '<label class="field"><span>New password again</span><input type="password" name="confirm" required minlength="10" autocomplete="new-password"></label>' +
        '<div class="error-text" data-error></div><div class="form-actions"><button type="button" class="btn btn-ghost" data-action="close-modal">Cancel</button><button class="btn" type="submit">Change password</button></div></form>');
    },
    logout: async function () {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
      window.location.href = '/login';
    }
  };

  async function assignQueue(queueId, roomId) {
    try { await startWithIdCheck('/api/queue/' + queueId + '/assign', { queue_id: queueId, room_id: roomId }); closeModal(); loadRooms(true); loadQueue(); toast('Bed assigned'); }
    catch (e) { fail(e); }
  }

  async function openWaitlist(roomId) {
    var r = state.rooms.find(function (x) { return x.id === roomId; });
    try {
      var list = await api('/api/waitlist/' + roomId);
      openModal('Waiting list – ' + (r ? r.name : 'bed'),
        (list.length ? list.map(function (w, i) {
          return '<div class="list-item"><div class="row"><span><b>' + (i + 1) + '.</b> ' + esc(w.customer_name) + ' <span class="muted small">since ' + fmtDateTime(w.created_at) + '</span></span>' +
            '<button class="btn btn-sm btn-danger" data-action="waitlist-remove" data-id="' + w.id + '" data-room="' + roomId + '">Remove</button></div></div>';
        }).join('') : '<div class="empty">No one waiting for this bed</div>') +
        '<form data-form="waitlist-add" data-room="' + roomId + '"><div class="section-label">Add someone</div>' +
        '<label class="field"><input type="text" name="name" required maxlength="80" placeholder="Customer name"></label>' +
        '<div class="form-actions"><button class="btn" type="submit">Add to waiting list</button></div></form>');
    } catch (e) { fail(e); }
  }

  // ------------------------------------------------------------------ form submits
  var forms = {
    'new-customer': async function (f) {
      var data = await api('/api/customers', { body: readCustomerForm(f) });
      toast('Customer created');
      openCustomer(data.id);
    },
    'edit-customer': async function (f) {
      await api('/api/customers/' + f.dataset.id, { method: 'PUT', body: readCustomerForm(f) });
      toast('Changes saved');
      openCustomer(Number(f.dataset.id));
    },
    'use-minutes': async function (f) {
      var minutes = Number(f.minutes.value), room = Number(f.room.value);
      if (!room) throw new Error('Choose a free bed – or tap a bed in use to add them to its waiting list');
      if (!minutes) throw new Error('Enter the number of minutes');
      var pay = f.querySelector('input[name=pay]:checked');
      var res = await startWithIdCheck('/api/use-minutes', { customer_id: Number(f.dataset.customer), minutes: minutes, room_id: room,
                                                           use_package: pay ? pay.value === 'package' : null });
      closeAllModals();
      state.pendingBed = null;
      toast(minutes + (minutes === 1 ? ' minute' : ' minutes') + ' started' + (res.minus_note || ''));
      loadRooms(true);
    },
    'backup-password': async function (f) {
      var r = await api('/api/backups/password', { body: { password: f.password.value } });
      toast(r.message); openBackups();
    },
    'backup-email': async function (f) {
      await api('/api/backups/settings', { body: { email_to: f.email_to.value.trim() } });
      toast(f.email_to.value.trim() ? 'Weekly backups will be emailed to ' + f.email_to.value.trim() : 'Backup emails turned off');
      openBackups();
    },
    'id-check': async function (f) {
      await api('/api/customers/' + state.customer.id + '/id-check', { body: { id_type: f.id_type.value } });
      toast('ID check recorded');
      openCustomer(state.customer.id);
      loadSignups();
    },
    'existing-minutes': async function (f) {
      var r = await api('/api/customers/' + state.customer.id + '/existing-minutes', { body: { minutes: Number(f.minutes.value), bought_on: f.bought_on.value } });
      toast(r.message);
      openCustomer(state.customer.id);
    },
    'set-pin': async function (f) {
      await api('/api/customers/' + state.customer.id + '/pin', { body: { pin: f.pin.value } });
      toast('PIN saved');
      openCustomer(state.customer.id);
    },
    'waitlist-add': async function (f) {
      await api('/api/waitlist', { body: { room_id: Number(f.dataset.room), customer_name: f.name.value.trim() } });
      closeModal();
      openWaitlist(Number(f.dataset.room));
      loadWaitlist(true);
    },
    'email-campaign': async function (f) {
      if (!await confirmBox('Send email campaign', 'Send this email now? It can\'t be recalled.', 'Send')) return;
      f.querySelector('[data-result]').innerHTML = '<div class="empty">Sending…</div>';
      var r = await api('/api/email/campaign', { body: { subject: f.subject.value, body: f.body.value } });
      f.querySelector('[data-result]').innerHTML = '<div class="alert warn">Sent: <b>' + r.sent + '</b> · Failed: <b>' + r.failed + '</b>' + (r.errors.length ? '<br>' + r.errors.map(esc).join('<br>') : '') + '</div>';
    },
    'sms-campaign': async function (f) {
      if (!await confirmBox('Send SMS campaign', 'Send this text now? It can\'t be recalled and each text costs credit.', 'Send')) return;
      f.querySelector('[data-result]').innerHTML = '<div class="empty">Sending…</div>';
      var r = await api('/api/sms/campaign', { body: { message: f.message.value } });
      f.querySelector('[data-result]').innerHTML = '<div class="alert warn">Sent: <b>' + r.sent + '</b> · Failed: <b>' + r.failed + '</b>' + (r.errors.length ? '<br>' + r.errors.map(esc).join('<br>') : '') + '</div>';
    },
    import: async function (f) {
      var fd = new FormData();
      fd.append('file', f.file.files[0]);
      f.querySelector('[data-result]').innerHTML = '<div class="empty">Importing…</div>';
      var r = await api('/api/import/excel', { form: fd });
      f.querySelector('[data-result]').innerHTML = '<div class="alert warn">Imported <b>' + r.imported + '</b> · skipped <b>' + r.skipped + '</b> of ' + r.total_rows + ' rows</div>';
    },
    'wage-rate': async function (f) {
      await api('/api/wages-rate/set', { method: 'PUT', body: { rate: Number(f.rate.value) } });
      toast('Pay rate saved');
      openWages(state.wages.week_start);
    },
    'settings-shop': async function (f) {
      await api('/api/settings/shops/' + f.dataset.id, { method: 'PUT', body: { name: f.name.value, address: f.address.value, phone: f.phone.value, hours: f.hours.value, active: f.active.checked } });
      settingsChanged('Salon saved');
    },
    'settings-shop-new': async function (f) {
      await api('/api/settings/shops', { body: { name: f.name.value, address: f.address.value, phone: f.phone.value, hours: f.hours.value, active: true } });
      settingsChanged(f.name.value + ' added – now add its beds');
    },
    'settings-bed': async function (f) {
      await api('/api/settings/beds/' + f.dataset.id, { method: 'PUT', body: { label: f.label.value, type: f.type.value } });
      settingsChanged('Bed saved');
    },
    'settings-bed-new': async function (f) {
      await api('/api/settings/beds', { body: { shop: f.dataset.shop, label: f.label.value, type: f.type.value } });
      settingsChanged('Bed added');
    },
    'settings-product': async function (f) {
      await api('/api/settings/products/' + f.dataset.id, { method: 'PUT', body: productPayload(f) });
      closeModal(); settingsChanged('Price list saved');
    },
    'settings-product-new': async function (f) {
      await api('/api/settings/products', { body: productPayload(f) });
      settingsChanged(f.name.value + ' added to the price list');
    },
    'settings-rules': async function (f) {
      var body = {};
      ['max_owed_minutes', 'package_daily_minutes', 'minutes_valid_months', 'max_session_minutes'].forEach(function (k) { body[k] = Number(f[k].value); });
      await api('/api/settings/rules', { method: 'PUT', body: body });
      settingsChanged('Rules saved');
    },
    'settings-signups': async function (f) {
      var r = await api('/api/settings/signups', { method: 'PUT', body: { auto_approve: f.auto_approve.checked } });
      state.autoApprove = r.auto_approve;
      settingsChanged(r.auto_approve ? 'Sign-ups from home will be approved automatically' + (r.approved_now ? ' (' + r.approved_now + ' waiting approved now)' : '') :
        'Sign-ups from home will wait for a manager check. In-store sign-ups are still approved straight away.');
      loadSignups();
    },
    'wage-rate-settings': async function (f) {
      await api('/api/wages-rate/set', { method: 'PUT', body: { rate: Number(f.rate.value) } });
      settingsChanged('Pay rate saved');
    },
    'offline-check': async function (f) {
      var fd = new FormData();
      fd.append('file', f.file.files[0]);
      var box = document.querySelector('[data-offline-result]');
      box.innerHTML = '<div class="empty">Checking…</div>';
      try {
        var res = await api('/api/offline/check', { form: fd });
        state.offlineLines = res.lines;
        if (res.products && res.products.length) state.offlineProducts = res.products;
        box.innerHTML = offlineTable(res.lines);
      } catch (e) { box.innerHTML = ''; throw e; }
    },
    'offline-manual': async function (f) { await submitManualLine(f, false); },
    'email-settings': async function (f) {
      await api('/api/email/settings', { body: { smtp_host: f.smtp_host.value, smtp_port: Number(f.smtp_port.value) || 587, smtp_user: f.smtp_user.value, smtp_password: f.smtp_password.value, from_email: f.from_email.value, from_name: f.from_name.value } });
      toast('Email settings saved'); f.smtp_password.value = '';
    },
    'sms-settings': async function (f) {
      await api('/api/sms/settings', { body: { account_sid: f.account_sid.value, auth_token: f.auth_token.value, from_number: f.from_number.value } });
      toast('SMS settings saved'); f.auth_token.value = '';
    },
    'new-staff': async function (f) {
      await api('/api/staff', { body: { display_name: f.display_name.value.trim(), username: f.username.value.trim(), password: f.password.value, role: f.role.value } });
      toast('Staff member added'); openStaffAccounts();
    },
    'staff-reset': async function (f) {
      await api('/api/staff/' + f.dataset.id + '/password', { body: { password: f.password.value } });
      toast('Password reset'); closeModal();
    },
    'change-password': async function (f) {
      if (f.new_password.value !== f.confirm.value) throw new Error('The new passwords don\'t match');
      await api('/api/auth/password', { body: { current_password: f.current_password.value, new_password: f.new_password.value } });
      toast('Password changed'); closeModal();
    }
  };

  // ------------------------------------------------------------------ wiring
  document.addEventListener('click', function (e) {
    var el = e.target.closest('[data-action]');
    if (!e.target.closest('.menu')) document.querySelectorAll('.menu-list').forEach(function (m) { m.classList.add('hidden'); });
    if (!e.target.closest('.search-wrap')) closeSearch();
    if (!el || el.disabled) return;
    var fn = actions[el.dataset.action];
    if (!fn) return;
    if (el.tagName === 'A') return;
    e.preventDefault();
    if (el.closest('.menu-list')) el.closest('.menu-list').classList.add('hidden');
    // queue bed picker lives in a div, not a form
    if (el.dataset.action === 'pick-bed') {
      var q = el.closest('[data-queue]');
      if (q) { assignQueue(Number(q.dataset.queue), Number(el.dataset.room)); return; }
    }
    fn(el, e);
  });

  document.addEventListener('submit', async function (e) {
    var f = e.target.closest('form[data-form]');
    if (!f) return;
    e.preventDefault();
    var err = f.querySelector('[data-error]');
    if (err) err.textContent = '';
    var btn = f.querySelector('button[type=submit]');
    if (btn) btn.disabled = true;
    try { await forms[f.dataset.form](f); }
    catch (ex) { if (err) err.textContent = ex.message; else fail(ex); }
    if (btn) btn.disabled = false;
  });

  document.addEventListener('input', function (e) {
    if (e.target.id === 'search') return onSearchInput();
    if (e.target.matches('[data-sms-count]')) {
      var len = e.target.value.length;
      e.target.closest('form').querySelector('[data-sms-counter]').textContent = len + ' characters · ' + Math.max(1, Math.ceil(len / 153)) + ' text' + (len > 160 ? 's' : '') + ' each';
    }
    if (e.target.matches('[data-wage-day]') || e.target.matches('[data-wage-name]')) {
      if (e.target.matches('[data-wage-day]')) { e.target.classList.remove('unsure'); e.target.removeAttribute('data-times'); }
      recalcTimesheet();
      return;
    }
    if (e.target.matches('[data-offline-cust]')) {
      var oq = e.target.value.trim(), of = e.target.closest('form');
      of.customer_id.value = '';
      var obox = of.querySelector('[data-offline-cust-results]');
      clearTimeout(state.offlineTimer);
      if (oq.length < 2) { obox.innerHTML = ''; return; }
      state.offlineTimer = setTimeout(async function () {
        try {
          var list = await api('/api/customers?q=' + encodeURIComponent(oq));
          obox.innerHTML = list.length ? list.slice(0, 6).map(function (c) {
            return '<button type="button" class="btn btn-sm btn-ghost" data-action="offline-pick" data-id="' + c.id + '" data-name="' + esc(c.name) +
              '" data-bal="' + esc((c.remaining_minutes || 0) + ' min' + (c.package_type ? ' · ' + c.package_type + ' package' : '')) + '">' + esc(c.name) +
              ' <span class="muted small">' + esc(c.phone || '') + '</span></button>';
          }).join(' ') : '<span class="muted small">No customer found</span>';
        } catch (err) { obox.innerHTML = ''; }
      }, 250);
      return;
    }
    if (e.target.matches('[data-bed-search]')) {
      var q = e.target.value.trim();
      var box = e.target.closest('.modal').querySelector('[data-bed-results]');
      clearTimeout(state.searchTimer);
      if (!q) { box.innerHTML = ''; return; }
      state.searchTimer = setTimeout(async function () {
        try {
          var list = await api('/api/customers?q=' + encodeURIComponent(q));
          box.innerHTML = list.length ? list.map(function (c) {
            return customerResult(c).replace('data-action="open-customer"', 'data-action="pick-customer-for-bed"');
          }).join('') : '<div class="empty">No customers found</div>';
        } catch (ex) { fail(ex); }
      }, 200);
    }
  });

  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-product-cat]')) {
      var pf = e.target.closest('form'), unl = e.target.value === 'unlimited';
      pf.querySelector('[data-show=mins]').hidden = unl; pf.querySelector('[data-show=period]').hidden = !unl;
      return;
    }
    if (e.target.matches('[data-wage-photo]')) {
      var file = e.target.files[0], shop = e.target.dataset.wagePhoto;
      e.target.value = '';
      if (file) uploadWagePhoto(shop, file, state.wages && state.wages.ai_ready);
      return;
    }
    if (e.target.matches('[data-offline-product]')) {
      var i = Number(e.target.dataset.offlineProduct), l = state.offlineLines[i];
      l.product_id = e.target.value ? Number(e.target.value) : null;
      var cb = document.querySelector('[data-offline-tick="' + i + '"]');
      if (cb && l.customer_id && l.date && !l.entered) { cb.disabled = !l.product_id; cb.checked = !!l.product_id; }
    }
    var mf = e.target.closest('form[data-form=offline-manual]');
    if (mf) {
      if (e.target.name === 'kind') {
        var sale = e.target.value === 'sale';
        mf.querySelector('[data-for=session]').classList.toggle('hidden', sale);
        mf.querySelector('[data-for=sale]').classList.toggle('hidden', !sale);
      }
      if (e.target.name === 'salon') mf.bed.innerHTML = bedOptions(e.target.value);
      if (e.target.name === 'product_id') {
        var opt = e.target.selectedOptions[0];
        mf.price.placeholder = opt && opt.dataset.price ? 'Price list: £' + Number(opt.dataset.price).toFixed(2) : 'Price list';
      }
    }
    if (e.target.name === 'bought_on') updateExpiryPreview(e.target.closest('form'));
    if (e.target.matches('[data-report-date]')) loadReport(e.target.value);
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (topModal()) closeModal();
      else closeSearch();
    }
    if (e.key === 'Enter' && e.target.id === 'search') {
      var first = $('searchResults').querySelector('.result');
      if (first) { e.preventDefault(); first.click(); }
    }
    if (e.key === '/' && !e.target.closest('input, textarea, select') && !topModal()) {
      e.preventDefault(); $('search').focus();
    }
  });

  // ------------------------------------------------------------------ for the optional features (extras.js)
  window.TTC = {
    api: api, openModal: openModal, closeModal: closeModal, closeAllModals: closeAllModals, topModal: topModal,
    toast: toast, fail: fail, esc: esc, confirmBox: confirmBox, state: state, actions: actions, forms: forms,
    money: money, ukDate: ukDate, fmtDate: fmtDate, fmtDateTime: fmtDateTime, isoDate: isoDate, isAdmin: isAdmin,
    has: has, shops: function () { return SHOP_NAMES; }, rules: function () { return RULES; }, skin: SKIN,
    loadRooms: loadRooms, loadWaitlist: loadWaitlist, openCustomer: openCustomer, customerResult: customerResult,
    shortBed: shortBed, shopForNew: shopForNew, startWithChecks: startWithIdCheck
  };

  // ------------------------------------------------------------------ start
  async function init() {
    try {
      state.me = await api('/api/auth/me');
    } catch (e) { return; }
    $('userName').textContent = state.me.display_name;
    $('userInitial').textContent = initials(state.me.display_name);
    $('userRole').textContent = isAdmin() ? 'Manager' : 'Staff';
    document.querySelectorAll('.admin-only').forEach(function (el) { el.classList.toggle('hidden', !isAdmin()); });
    try { await loadConfig(); } catch (e) { /* keep defaults */ }
    document.dispatchEvent(new CustomEvent('ttc:ready', { detail: state.me }));
    renderBoard();
    showOfflineReminder();
    try { state.products = await api('/api/products'); } catch (e) { /* ignore */ }
    loadRooms(true); loadQueue(); loadSignups(); loadWaitlist(true);
    setInterval(tick, 1000);
    setInterval(function () { loadRooms(); loadQueue(); loadWaitlist(); }, 8000);
    setInterval(loadSignups, 30000);
  }
  init();
})();
