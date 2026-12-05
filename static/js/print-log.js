(function () {
  'use strict';
  var b = document.getElementById('printBtn');
  if (b) b.addEventListener('click', function () { window.print(); });
  fetch('/api/public/salons', { headers: { 'X-Requested-With': 'fetch' } }).then(function (r) { return r.ok ? r.json() : []; }).then(function (salons) {
    if (!salons.length) return;
    var txt = salons.map(function (x) { return '\u00a0☐ ' + x.name; }).join(' \u00a0');
    document.querySelectorAll('.salon-list').forEach(function (el) { el.textContent = txt; });
  }).catch(function () {});
})();
