(function () {
  var form = document.getElementById('loginForm');
  var err = document.getElementById('loginError');
  var btn = document.getElementById('loginBtn');
  var salonField = document.getElementById('salonField');
  var salonInput = document.getElementById('salon');
  var ticket = null;
  var params = new URLSearchParams(location.search);

  function setBrand(name) {
    if (!name) return;
    document.getElementById('brandName').innerHTML = '';
    document.getElementById('brandName').appendChild(document.createTextNode(name));
    var s = document.createElement('small'); s.textContent = 'Staff system';
    document.getElementById('brandName').appendChild(s);
    document.title = 'Staff sign in | ' + name;
  }

  fetch('/api/auth/status' + (params.get('salon') ? '?salon=' + encodeURIComponent(params.get('salon')) : ''))
    .then(function (r) { return r.json(); }).then(function (s) {
      if (s.signed_in) { window.location.href = '/'; return; }
      if (s.setup_needed) document.getElementById('setupNotice').classList.remove('hidden');
      if (s.salon) {
        setBrand(s.salon.name);
        salonInput.value = s.salon.slug;
        document.getElementById('customerLink').href = '/customer?salon=' + encodeURIComponent(s.salon.slug);
        // several businesses share this system: show the code so staff can see / change which salon they're signing in to
        if (s.several_salons) salonField.classList.remove('hidden');
      } else if (s.salon_needed) {
        salonField.classList.remove('hidden');
        salonInput.required = true;
        salonInput.focus();
      }
    }).catch(function () {});

  document.getElementById('username').focus();

  async function post(path, body) {
    var headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };
    var code = salonInput.value.trim().toLowerCase();
    if (code) headers['X-Salon'] = code;
    var res = await fetch(path, { method: 'POST', headers: headers, body: JSON.stringify(body) });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var d = data.detail;
      if (d && typeof d === 'object') d = d.message;
      if (res.status === 400 && !d) d = 'Check the salon code';
      throw new Error(d || 'Sign in failed');
    }
    return data;
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Signing in…';
    try {
      if (!ticket) {
        var r = await post('/api/auth/login', {
          username: document.getElementById('username').value.trim(),
          password: document.getElementById('password').value
        });
        if (r.needs_code) {
          ticket = r.ticket;
          document.getElementById('passwordStep').classList.add('hidden');
          salonField.classList.add('hidden');
          document.getElementById('codeStep').classList.remove('hidden');
          document.getElementById('code').focus();
          btn.disabled = false; btn.textContent = 'Check code';
          return;
        }
      } else {
        await post('/api/auth/2fa', { ticket: ticket, code: document.getElementById('code').value.trim() });
      }
      window.location.href = '/';
      return;
    } catch (ex) {
      err.textContent = ex.message === 'Failed to fetch' ? 'Could not reach the server. Check the internet connection.' : ex.message;
      if (ticket) {
        document.getElementById('code').value = '';
        document.getElementById('code').focus();
        if (/took too long/.test(ex.message)) { window.setTimeout(function () { location.reload(); }, 1500); }
      } else {
        document.getElementById('password').value = '';
        document.getElementById('password').focus();
      }
    }
    btn.disabled = false;
    btn.textContent = ticket ? 'Check code' : 'Sign in';
  });
})();
