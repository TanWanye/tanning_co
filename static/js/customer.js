(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  async function post(path, body) {
    var res = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify(body || {})
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var d = data.detail;
      if (Array.isArray(d)) d = 'Please check you have filled in every box.';
      throw new Error(d || 'Something went wrong. Please try again.');
    }
    return data;
  }

  var panels = ['signup', 'done', 'login', 'account'];
  function show(id) {
    panels.forEach(function (p) { $(p).classList.toggle('hidden', p !== id); });
    var tab = (id === 'signup' || id === 'done') ? 'signup' : 'login';
    document.querySelectorAll('#tabs button').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === tab); });
    $('tabs').classList.toggle('hidden', id === 'account');
    window.scrollTo(0, 0);
  }

  document.querySelectorAll('[data-tab], [data-tab-go]').forEach(function (b) {
    b.addEventListener('click', function () { show(b.dataset.tab || b.dataset.tabGo); });
  });

  // ---- Sign up
  var form = $('signupForm');
  var today = new Date();
  form.dob.max = new Date(today.getFullYear() - 18, today.getMonth(), today.getDate()).toISOString().slice(0, 10);

  form.addEventListener('change', function (e) {
    if (e.target.name === 'skin_type') $('skin1Notice').classList.toggle('hidden', e.target.value !== '1');
  });

  function age(dobStr) {
    var b = new Date(dobStr), n = new Date();
    var a = n.getFullYear() - b.getFullYear();
    if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
    return a;
  }

  function validate(f) {
    if (f.name.value.trim().length < 2) return ['name', 'Please enter your full name.'];
    var phone = f.phone.value.replace(/[^\d+]/g, '').replace(/^\+44/, '0');
    if (!/^07\d{9}$/.test(phone)) return ['phone', 'Please enter a UK mobile number starting 07.'];
    if (f.email.value && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email.value.trim())) return ['email', 'That email address doesn\'t look right.'];
    if (!f.postcode.value.trim()) return ['postcode', 'Please enter your postcode.'];
    if (!f.dob.value) return ['dob', 'Please enter your date of birth.'];
    if (age(f.dob.value) < 18) return ['dob', 'Sorry – by law you must be 18 or over to use a sunbed.'];
    if (!f.shop.value) return [null, 'Please choose your salon.'];
    if (!f.skin_type.value) return [null, 'Please choose your skin type.'];
    if (!f.declaration.checked || !f.terms.checked) return ['declaration', 'Please read and tick both health declaration boxes.'];
    if (f.marketing_email.checked && !f.email.value.trim()) return ['email', 'Add your email address to get offers by email.'];
    if (!/^\d{4,6}$/.test(f.pin.value)) return ['pin', 'Your PIN must be 4 to 6 digits.'];
    if (f.pin.value !== f.pin2.value) return ['pin2', 'The two PINs don\'t match.'];
    return null;
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var err = $('signupError');
    err.textContent = '';
    var problem = validate(form);
    if (problem) {
      err.textContent = problem[1];
      if (problem[0] && form[problem[0]]) form[problem[0]].focus();
      return;
    }
    var btn = $('signupBtn');
    btn.disabled = true; btn.textContent = 'Creating your account…';
    try {
      var r = await post('/api/public/register', {
        name: form.name.value.trim(), phone: form.phone.value.trim(), email: form.email.value.trim(),
        postcode: form.postcode.value.trim(), dob: form.dob.value, shop: form.shop.value,
        skin_type: form.skin_type.value, declaration: form.declaration.checked, terms: form.terms.checked,
        marketing_email: form.marketing_email.checked, marketing_sms: form.marketing_sms.checked,
        pin: form.pin.value, website: form.website.value, device_key: salon ? (params.get('k') || '') : ''
      });
      $('doneNumber').textContent = '#' + r.customer_number;
      $('doneSkin1').classList.toggle('hidden', !r.skin_type_warning);
      form.reset();
      $('skin1Notice').classList.add('hidden');
      show('done');
    } catch (ex) {
      err.textContent = ex.message;
    }
    btn.disabled = false; btn.textContent = 'Create my account';
  });

  // ---- Log in / account
  async function loadAccount() {
    var res = await fetch('/api/customer/me', { credentials: 'same-origin' });
    if (!res.ok) return false;
    var me = await res.json();
    $('accName').textContent = 'Hi ' + me.name.split(' ')[0] + '!';
    $('accMinutes').textContent = me.remaining_minutes || 0;
    var owedNote = $('accOwed');
    if (owedNote) {
      owedNote.textContent = (me.remaining_minutes || 0) < 0 ? 'You owe ' + (-me.remaining_minutes) + ' minutes – they come off your next purchase.' : '';
      owedNote.classList.toggle('hidden', (me.remaining_minutes || 0) >= 0);
    }
    $('accVisits').textContent = me.visits || 0;
    var note = $('accExpiryNote');
    if (me.next_expiry_on) {
      var d = new Date(me.next_expiry_on + 'T12:00:00').toLocaleDateString('en-GB');
      $('accExpiry').textContent = d;
      note.textContent = me.next_expiry_minutes + ' minutes expire on ' + d + ' – use them before then.';
      note.classList.remove('hidden');
    } else {
      $('accExpiry').textContent = '–';
      note.classList.add('hidden');
    }
    $('accNumber').textContent = me.customer_number ? '#' + me.customer_number : '–';
    var pkg = $('accPackage');
    function uk(iso) { var p = String(iso).slice(0, 10).split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }
    if (me.package_active) {
      pkg.textContent = 'Unlimited ' + me.package_type + ': 15 min a day until ' + uk(me.package_expires) +
        ' · ' + me.package_left_today + ' min left today';
      pkg.classList.remove('hidden');
    } else { pkg.classList.add('hidden'); }
    var h = await fetch('/api/customer/my-history', { credentials: 'same-origin' });
    var rows = h.ok ? await h.json() : [];
    $('accHistory').innerHTML = rows.length ? rows.map(function (o) {
      return '<div class="history-item"><b>' + esc(o.items || 'Purchase') + '</b><br><small>' +
        esc(new Date(String(o.created_at).replace(' ', 'T') + 'Z').toLocaleDateString('en-GB')) + ' · £' + (Number(o.total) || 0).toFixed(2) +
        (o.expires_on ? ' · ' + (/unlimited/i.test(o.items || '') ? 'package ends ' : 'expires ') + uk(o.expires_on) : '') + '</small></div>';
    }).join('') : '<p class="hint">Nothing yet.</p>';
    show('account');
    return true;
  }

  $('loginForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var f = e.target, err = $('loginError'), btn = $('loginBtn');
    err.textContent = '';
    btn.disabled = true;
    try {
      await post('/api/customer/login', { phone: f.phone.value.trim(), pin: f.pin.value });
      f.pin.value = '';
      if (salon) f.phone.value = '';
      await loadAccount();
    } catch (ex) {
      err.textContent = ex.message;
      f.pin.value = '';
    }
    btn.disabled = false;
  });

  $('logoutBtn').addEventListener('click', async function () {
    try { await post('/api/customer/logout'); } catch (e) { /* ignore */ }
    show('login');
  });

  // Salons, addresses and phone numbers come from the server (managers keep them up to date)
  (async function loadSalons() {
    try {
      var r = await fetch('/api/public/salons', { headers: { 'X-Requested-With': 'fetch' } });
      if (!r.ok) return;
      var salons = await r.json();
      if (!salons.length) return;
      var e = function (v) { return String(v || '').replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
      var picked = document.querySelector('#salonChoices input:checked');
      $('salonChoices').innerHTML = salons.map(function (s, i) {
        return '<label class="choice"><input type="radio" name="shop" value="' + e(s.name) + '"' + (i ? '' : ' required') +
          (picked && picked.value === s.name ? ' checked' : '') + '><span><b>' + e(s.name) + '</b><small>' + e((s.address || '').split(',')[0]) + '</small></span></label>';
      }).join('');
      $('salonFooter').innerHTML = salons.map(function (s) {
        var tel = String(s.phone || '').replace(/[^0-9+]/g, '');
        return '<div><b>' + e(s.name) + '</b>' + (s.address ? ' · ' + e(s.address) : '') + (s.phone ? ' · <a href="tel:' + e(tel) + '">' + e(s.phone) + '</a>' : '') +
          (s.hours ? '<br><small>' + e(s.hours) + '</small>' : '') + '</div>';
      }).join('');
    } catch (err) { /* keep the built-in list */ }
  })();

  // ---- Salon PC / iPad ("?shop=1"): opens on Check my minutes and logs out by itself
  var params = new URLSearchParams(location.search);
  var salon = params.get('shop') === '1';
  if (salon) {
    $('manifestLink').setAttribute('href', '/customer.webmanifest?shop=1' + (params.get('k') ? '&k=' + encodeURIComponent(params.get('k')) : ''));
    $('appTitle').setAttribute('content', 'Customer Login');
    document.title = 'Customer login | The Tanning Co.';
    // Don't let a shared computer offer to save someone's number or PIN
    ['phone', 'pin'].forEach(function (n) { $('loginForm')[n].setAttribute('autocomplete', 'off'); });
  }

  var ACCOUNT_IDLE = 60, DONE_IDLE = 45, FORM_IDLE = 180;
  var lastActive = Date.now();
  function touched() { lastActive = Date.now(); }
  ['pointerdown', 'keydown', 'input', 'scroll', 'touchstart'].forEach(function (ev) {
    window.addEventListener(ev, touched, { passive: true, capture: true });
  });
  function visible(id) { return !$(id).classList.contains('hidden'); }
  function formHasData(f) {
    return Array.prototype.some.call(f.elements, function (el) {
      return (el.type === 'checkbox' || el.type === 'radio') ? el.checked : (el.value && el.type !== 'hidden' && el.type !== 'submit' && el.name !== 'website');
    });
  }
  async function salonReset(message) {
    try { await post('/api/customer/logout'); } catch (e) { /* ignore */ }
    form.reset(); $('loginForm').reset();
    $('skin1Notice').classList.add('hidden');
    $('signupError').textContent = ''; $('loginError').textContent = message || '';
    $('accHistory').innerHTML = '';
    show('login');
  }
  if (salon) {
    setInterval(function () {
      var idle = (Date.now() - lastActive) / 1000;
      if (visible('account')) {
        var left = Math.max(0, Math.ceil(ACCOUNT_IDLE - idle));
        $('idleNote').textContent = 'For your privacy you\u2019ll be logged out in ' + left + ' second' + (left === 1 ? '' : 's') + '. Tap anywhere for more time.';
        $('idleNote').classList.remove('hidden');
        if (idle >= ACCOUNT_IDLE) salonReset();
      } else if (visible('done') && idle >= DONE_IDLE) {
        salonReset();
      } else if (idle >= FORM_IDLE && (formHasData(form) || formHasData($('loginForm')))) {
        salonReset();
      }
    }, 1000);
    $('logoutBtn').textContent = 'Done \u2013 log out';
  }

  // ---- Set-up helper (staff open /customer?shop=1&setup=1 on the shop PC or iPad)
  var installPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installPrompt = e; if (setupShown) renderSetup(); });
  window.addEventListener('appinstalled', function () { installPrompt = null; if (setupShown) renderSetup(true); });
  var setupShown = salon && params.get('setup') === '1';
  function renderSetup(justInstalled) {
    var ua = navigator.userAgent;
    var ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    var how;
    if (justInstalled || standalone) {
      how = '<p class="ok">Done – there\u2019s now a <b>Customer Login</b> icon on this device.</p>';
    } else if (ios) {
      how = '<ol><li>Make sure this page is open in <b>Safari</b>.</li>' +
        '<li>Tap the <b>Share</b> button (the square with the arrow, top right).</li>' +
        '<li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li></ol>' +
        '<p class="hint">Tip: for a shop iPad, Settings → Accessibility → Guided Access keeps customers in this page.</p>';
    } else if (installPrompt) {
      how = '<p>Press <b>Install</b> to put a <b>Customer Login</b> icon on the desktop and start menu. It opens in its own window.</p>' +
        '<button class="btn" type="button" id="installBtn">Install</button>';
    } else if (/Edg\//.test(ua)) {
      how = '<ol><li>Open the <b>\u2026</b> menu (top right).</li><li>Choose <b>Apps</b> → <b>Install this site as an app</b>.</li><li>Tick <b>Create desktop shortcut</b> if it asks.</li></ol>';
    } else if (/Chrome\//.test(ua)) {
      how = '<ol><li>Click the install icon at the right of the address bar,</li><li>or open the <b>\u22ee</b> menu → <b>Cast, save and share</b> → <b>Install page as app</b>.</li></ol>';
    } else {
      how = '<p>This browser can\u2019t install pages as apps. Use the <b>PC shortcut file</b> from the staff system instead, or open this page in Chrome or Edge.</p>';
    }
    $('setupHow').innerHTML = how;
    var btn = $('installBtn');
    if (btn) btn.addEventListener('click', async function () {
      installPrompt.prompt();
      var choice = await installPrompt.userChoice;
      installPrompt = null;
      renderSetup(choice && choice.outcome === 'accepted');
    });
    $('setupBar').classList.remove('hidden');
  }
  $('setupDone').addEventListener('click', function () {
    setupShown = false;
    $('setupBar').classList.add('hidden');
    history.replaceState(null, '', '/customer?shop=1' + (params.get('k') ? '&k=' + encodeURIComponent(params.get('k')) : ''));
  });

  if (salon) {
    // Never pick up someone else's session on a shared device
    salonReset();
    if (setupShown) renderSetup();
  } else {
    // Already logged in (within the last 30 minutes)?
    loadAccount().catch(function () {});
    if (location.hash === '#login') show('login');
  }
})();
