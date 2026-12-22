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

// Image upload to R2 (admin forms): cover fields + insert into Markdown editors.
(function () {
  async function uploadImage(file) {
    var fd = new FormData();
    fd.append('file', file);
    var res = await fetch('/admin/upload', { method: 'POST', body: fd });
    var data = null;
    try { data = await res.json(); } catch (err) {}
    if (!res.ok || !data || !data.ok) {
      throw new Error((data && data.error) || '上传失败（HTTP ' + res.status + '）');
    }
    return data.url;
  }

  document.addEventListener('change', async function (e) {
    var input = e.target;
    if (!input || !input.matches || !input.matches('input[type="file"][data-upload-target], input[type="file"][data-insert-into]')) return;
    var file = input.files && input.files[0];
    if (!file) return;
    var label = input.closest('label');
    var oldText = label ? label.childNodes[0].nodeValue : '';
    if (label) { label.style.opacity = '0.6'; label.childNodes[0].nodeValue = '上传中…'; }
    try {
      var url = await uploadImage(file);
      var targetId = input.getAttribute('data-upload-target');
      if (targetId) {
        var field = document.getElementById(targetId);
        if (field) field.value = url;
        var preview = document.getElementById(targetId + '-preview');
        if (preview) { preview.src = url; preview.hidden = false; }
      }
      var insertId = input.getAttribute('data-insert-into');
      if (insertId) {
        var ta = document.getElementById(insertId);
        if (ta) {
          var alt = (file.name || '图片').replace(/\.[^.]+$/, '') || '图片';
          var snippet = '![' + alt + '](' + url + ')\n';
          var start = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
          var end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : ta.value.length;
          ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
          ta.focus();
          ta.selectionStart = ta.selectionEnd = start + snippet.length;
        }
      }
    } catch (err) {
      window.alert((err && err.message) || '上传失败');
    } finally {
      if (label) { label.style.opacity = ''; label.childNodes[0].nodeValue = oldText; }
      input.value = '';
    }
  });
})();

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
