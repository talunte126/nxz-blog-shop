// Small progressive enhancements: copy buttons + confirm on destructive forms.
document.addEventListener('click', function (e) {
  var btn = e.target.closest('.copy-btn');
  if (btn) {
    var text = btn.getAttribute('data-copy') || '';
    if (text.charAt(0) === '/' && text.charAt(1) !== '/') text = window.location.origin + text;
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

// Image library (admin → 图片): multi-file upload + drag & drop onto the dropzone.
(function () {
  async function uploadOne(file) {
    var fd = new FormData();
    fd.append('file', file);
    var res = await fetch('/admin/upload', { method: 'POST', body: fd });
    var data = null;
    try { data = await res.json(); } catch (err) {}
    if (!res.ok || !data || !data.ok) {
      throw new Error((data && data.error) || '上传失败（HTTP ' + res.status + '）');
    }
    return data;
  }

  async function uploadMany(files, statusEl) {
    var ok = 0;
    var fails = [];
    for (var i = 0; i < files.length; i++) {
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.classList.remove('err');
        statusEl.textContent = '正在上传 ' + (i + 1) + ' / ' + files.length + '：' + files[i].name;
      }
      try {
        await uploadOne(files[i]);
        ok++;
      } catch (err) {
        fails.push(files[i].name + '（' + ((err && err.message) || '失败') + '）');
      }
    }
    if (statusEl) {
      statusEl.textContent = '上传完成：成功 ' + ok + ' 张' + (fails.length ? '，失败 ' + fails.length + ' 张：' + fails.join('；') : '');
      if (fails.length) statusEl.classList.add('err');
      else statusEl.textContent += '，正在刷新…';
    }
    if (ok > 0) setTimeout(function () { window.location.reload(); }, 700);
  }

  function imageFiles(list) {
    return Array.prototype.slice.call(list || []).filter(function (f) { return /^image\//.test(f.type); });
  }

  document.addEventListener('change', function (e) {
    var input = e.target;
    if (!input || !input.matches || !input.matches('input[type="file"][data-multi-upload]')) return;
    var files = Array.prototype.slice.call(input.files || []);
    if (!files.length) return;
    uploadMany(files, document.querySelector('[data-upload-status]'));
    input.value = '';
  });

  document.addEventListener('dragover', function (e) {
    var zone = e.target.closest && e.target.closest('[data-dropzone]');
    if (!zone) return;
    e.preventDefault();
    zone.classList.add('dragover');
  });
  document.addEventListener('dragleave', function (e) {
    var zone = e.target.closest && e.target.closest('[data-dropzone]');
    if (zone) zone.classList.remove('dragover');
  });
  document.addEventListener('drop', function (e) {
    var zone = e.target.closest && e.target.closest('[data-dropzone]');
    if (!zone) return;
    e.preventDefault();
    zone.classList.remove('dragover');
    var files = imageFiles(e.dataTransfer && e.dataTransfer.files);
    if (files.length) uploadMany(files, document.querySelector('[data-upload-status]'));
    else {
      var statusEl = document.querySelector('[data-upload-status]');
      if (statusEl) { statusEl.hidden = false; statusEl.classList.add('err'); statusEl.textContent = '只支持 JPG / PNG / WebP / GIF / AVIF 图片'; }
    }
  });
})();

// Back-to-top button.
(function () {
  var btn = document.querySelector('[data-to-top]');
  if (!btn) return;
  function update() {
    if (window.scrollY > 420) btn.classList.add('show');
    else btn.classList.remove('show');
  }
  window.addEventListener('scroll', update, { passive: true });
  update();
  btn.addEventListener('click', function () {
    try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (err) { window.scrollTo(0, 0); }
  });
})();

// Reading progress bar on article pages.
(function () {
  var article = document.querySelector('.article');
  if (!article) return;
  var bar = document.createElement('div');
  bar.className = 'read-progress';
  bar.setAttribute('aria-hidden', 'true');
  document.body.appendChild(bar);
  function update() {
    var rect = article.getBoundingClientRect();
    var total = rect.height - window.innerHeight;
    if (total <= 120) { bar.style.width = '0'; return; }
    var p = Math.min(1, Math.max(0, -rect.top / total));
    bar.style.width = (p * 100).toFixed(1) + '%';
  }
  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update);
  update();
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
