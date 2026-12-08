(function () {
  'use strict';
  var form = document.getElementById('opts');
  var params = new URLSearchParams(location.search);
  function monday(iso) {
    var p = (iso || '').split('-');
    if (p.length !== 3) return null;
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    if (isNaN(d)) return null;
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d;
  }
  function two(n) { return String(n).padStart(2, '0'); }
  function iso(d) { return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()); }
  function apply() {
    var shop = form.shop.value;
    document.querySelectorAll('[data-shop]').forEach(function (el) { el.classList.toggle('on', el.dataset.shop === shop); });
    var m = monday(form.week.value);
    document.getElementById('weekVal').textContent = m ? two(m.getDate()) + ' / ' + two(m.getMonth() + 1) + ' / ' + m.getFullYear() : '___ / ___ / 20___';
    document.querySelectorAll('[data-day]').forEach(function (el) {
      if (!m) { el.textContent = '__ / __'; return; }
      var d = new Date(m); d.setDate(d.getDate() + Number(el.dataset.day));
      el.textContent = two(d.getDate()) + '/' + two(d.getMonth() + 1);
    });
    document.title = 'Hours sheet' + (shop ? ' – ' + shop : '') + (m ? ' – w/c ' + iso(m) : '') + ' | The Tanning Co.';
  }
  async function loadSalons() {
    try {
      var r = await fetch('/api/public/salons', { headers: { 'X-Requested-With': 'fetch' } });
      var salons = r.ok ? await r.json() : [];
      if (!salons.length) return;
      var esc = function (v) { var d = document.createElement('span'); d.textContent = v; return d.innerHTML; };
      form.shop.innerHTML = '<option value="">Blank</option>' + salons.map(function (x) { return '<option>' + esc(x.name) + '</option>'; }).join('');
      document.getElementById('salonTicks').classList.toggle('many', salons.length > 2);
      document.getElementById('salonTicks').innerHTML = '<span class="lbl">Salon</span>' + salons.map(function (x) {
        return '<span class="tick" data-shop="' + esc(x.name) + '"><i></i> ' + esc(x.name) + '</span>'; }).join('');
    } catch (e) { /* keep the built-in list */ }
  }
  if (params.get('shop')) form.shop.value = params.get('shop');
  if (params.get('week')) { var m = monday(params.get('week')); if (m) form.week.value = iso(m); }
  form.addEventListener('change', function () {
    var m = monday(form.week.value);
    if (m) form.week.value = iso(m);
    apply();
  });
  document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
  loadSalons().then(function () {
    if (params.get('shop')) form.shop.value = params.get('shop');
    apply();
  });
  apply();
})();
