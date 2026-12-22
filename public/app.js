// Small progressive enhancements: copy buttons + confirm on destructive forms.
document.addEventListener('click', function (e) {
  var btn = e.target.closest('.copy-btn');
  if (btn) {
    var text = btn.getAttribute('data-copy') || '';
    var done = function () {
      var old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(function () { btn.textContent = old; }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  }
});

// Theme toggle: cycles light -> dark -> auto (follow system), persisted in localStorage.
(function () {
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function resolve(mode) {
    return mode === 'auto' ? (mq && mq.matches ? 'dark' : 'light') : mode;
  }
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-theme-toggle]');
    if (!btn) return;
    var seq = ['light', 'dark', 'auto'];
    var cur = root.getAttribute('data-theme-mode') || 'light';
    var next = seq[(seq.indexOf(cur) + 1) % seq.length];
    try { localStorage.setItem('nxz_theme', next); } catch (err) {}
    root.setAttribute('data-theme-mode', next);
    root.setAttribute('data-theme', resolve(next));
  });
  if (mq) {
    var onChange = function () {
      if ((root.getAttribute('data-theme-mode') || 'light') === 'auto') {
        root.setAttribute('data-theme', resolve('auto'));
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }
})();

document.addEventListener('submit', function (e) {
  var form = e.target;
  if (form && form.matches && form.matches('form[data-confirm]')) {
    if (!window.confirm(form.getAttribute('data-confirm') || '确定执行该操作？')) {
      e.preventDefault();
    }
  }
});

function fallbackCopy(text, cb) {
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); cb(); } catch (err) {}
  document.body.removeChild(ta);
}
