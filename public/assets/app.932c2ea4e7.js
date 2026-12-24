// Small progressive enhancements: copy buttons, theme sync, error focus, search shortcut, confirm, uploads.
(function () {
  // 颜色由服务端按当前皮肤写在 <html data-tc-light/data-tc-dark>，切皮肤后自动跟随
  function themeColors() {
    var r = document.documentElement;
    return {
      light: r.getAttribute('data-tc-light') || '#f3f0e8',
      dark: r.getAttribute('data-tc-dark') || '#12100e',
    };
  }

  function applyTheme(theme) {
    var root = document.documentElement;
    var dark = theme === 'dark';
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.style.colorScheme = dark ? 'dark' : 'light';
    var meta = document.querySelector('meta[name="theme-color"]');
    var colors = themeColors();
    if (meta) meta.setAttribute('content', dark ? colors.dark : colors.light);
  }

  // Copy buttons: keep the label, announce "已复制" to assistive tech.
  function markCopied(btn) {
    if (btn.dataset.copied === '1') return;
    btn.dataset.copied = '1';
    var old = btn.textContent;
    btn.textContent = '';
    // 可见文案给眼睛看，sr-only 状态只给读屏，避免二次朗读重复文案。
    var vis = document.createElement('span');
    vis.setAttribute('aria-hidden', 'true');
    vis.textContent = '已复制';
    var live = document.createElement('span');
    live.className = 'sr-only';
    live.setAttribute('role', 'status');
    live.textContent = '已复制到剪贴板';
    btn.appendChild(vis);
    btn.appendChild(live);
    setTimeout(function () {
      btn.textContent = old;
      delete btn.dataset.copied;
    }, 1500);
  }

  document.addEventListener('click', function (e) {
    var btn = e.target.closest('.copy-btn');
    if (!btn) return;
    var text = btn.getAttribute('data-copy') || '';
    if (btn.hasAttribute('data-copy-code')) {
      var block = btn.closest('.codeblock');
      var codeEl = block ? block.querySelector('pre code') : null;
      text = codeEl ? codeEl.textContent : '';
      if (!text) return;
      text = text.replace(/\n$/, '');
    }
    if (!btn.hasAttribute('data-copy-code') && text.charAt(0) === '/' && text.charAt(1) !== '/') text = window.location.origin + text;
    var done = function () { markCopied(btn); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  });

  // Theme toggle: cycles light -> dark -> auto (follow system), persisted in localStorage.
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
    applyTheme(resolve(next));
  });
  if (mq) {
    var onChange = function () {
      if ((root.getAttribute('data-theme-mode') || 'light') === 'auto') {
        applyTheme(resolve('auto'));
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  // Focus the error banner after a failed submit so keyboard / screen reader users land on it.
  function focusError() {
    var el = document.getElementById('form-error');
    if (!el) return;
    try { el.scrollIntoView({ block: 'center' }); } catch (err) {}
    try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', focusError);
  else focusError();

  // "/" focuses the admin search box (unless already typing).
  document.addEventListener('keydown', function (e) {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target;
    if (t) {
      var tag = (t.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable) return;
    }
    var box = document.querySelector('[data-admin-search]');
    if (!box) return;
    e.preventDefault();
    box.focus();
    if (box.select) box.select();
  });

  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form || !form.matches) return;
    if (form.matches('form[data-confirm]')) {
      if (!window.confirm(form.getAttribute('data-confirm') || '确定执行该操作？')) {
        e.preventDefault();
        return;
      }
    }
    // Prevent double submits (e.g. redeem / buy / delete).
    if (form.matches('form[method="post"]')) {
      var submitter = e.submitter || form.querySelector('button[type="submit"]');
      if (submitter && !submitter.disabled) {
        setTimeout(function () { submitter.disabled = true; }, 0);
      }
    }
  });
}());

// Compress big raster images in the browser before uploading (keeps GIF / AVIF untouched).
async function compressImage(file) {
  if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type || '')) return file;
  if (file.size <= 1.2 * 1024 * 1024) return file;
  try {
    var bmp = await createImageBitmap(file);
    var max = 2400;
    var scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    var w = Math.max(1, Math.round(bmp.width * scale));
    var h = Math.max(1, Math.round(bmp.height * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bmp, 0, 0, w, h);
    var blob = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/webp', 0.86); });
    if (!blob || blob.size >= file.size) return file;
    var name = (file.name || 'image').replace(/\.[^.]+$/, '') + '.webp';
    return new File([blob], name, { type: 'image/webp' });
  } catch (err) {
    return file;
  }
}

// Image upload to R2 (admin forms): cover fields + insert into Markdown editors.
(function () {
  async function uploadImage(file) {
    var prepared = await compressImage(file);
    var fd = new FormData();
    fd.append('file', prepared, prepared.name || file.name);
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
    var prepared = await compressImage(file);
    var fd = new FormData();
    fd.append('file', prepared, prepared.name || file.name);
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
    var on = window.scrollY > 420;
    btn.classList.toggle('show', on);
    // 隐藏时移出 Tab 顺序（仍可被脚本聚焦），显示时恢复键盘可达。
    btn.tabIndex = on ? 0 : -1;
  }
  btn.tabIndex = -1;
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

// Article TOC scroll-spy: highlight the section currently in view on the sticky right rail.
(function () {
  var rail = document.querySelector('.toc-rail');
  if (!rail) return;
  var links = Array.prototype.slice.call(rail.querySelectorAll('a[href^="#"]'));
  if (!links.length) return;
  var items = [];
  links.forEach(function (a) {
    var id = a.getAttribute('href').slice(1);
    var el = null;
    try { el = document.getElementById(decodeURIComponent(id)); } catch (err) { el = document.getElementById(id); }
    if (el) items.push({ link: a, el: el });
  });
  if (!items.length) return;
  var current = null;
  var ticking = false;
  function update() {
    ticking = false;
    var offset = 120;
    var active = null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].el.getBoundingClientRect().top <= offset) active = items[i];
      else break;
    }
    // 页面见底，或已滚到正文容器（.article-layout）末尾，最后一节都应视为当前章节
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) active = items[items.length - 1];
    else {
      var host = rail.parentElement;
      if (host && window.scrollY > offset) {
        var wrapBottom = host.getBoundingClientRect().bottom + window.scrollY;
        if (window.innerHeight + window.scrollY >= wrapBottom - 24) active = items[items.length - 1];
      }
    }
    if (!active) active = items[0];
    if (current === active) return;
    if (current) {
      current.link.classList.remove('is-active');
      current.link.removeAttribute('aria-current');
    }
    current = active;
    active.link.classList.add('is-active');
    active.link.setAttribute('aria-current', 'location');
  }
  function onScroll() {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(update);
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  update();
}());

// Article image lightbox: click any prose image to zoom, Esc / backdrop / button closes.
(function () {
  var overlay = null;
  var imgEl = null;
  var closeBtn = null;
  var lastFocus = null;

  function ensure() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'img-lightbox';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '图片预览');
    imgEl = document.createElement('img');
    imgEl.alt = '';
    closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'img-lightbox-close';
    closeBtn.setAttribute('aria-label', '关闭图片预览');
    closeBtn.textContent = '×';
    overlay.appendChild(imgEl);
    overlay.appendChild(closeBtn);
    document.body.appendChild(overlay);
    closeBtn.addEventListener('click', hide);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) hide(); });
  }

  function show(src, alt) {
    ensure();
    lastFocus = document.activeElement;
    imgEl.src = src;
    imgEl.alt = alt || '';
    overlay.hidden = false;
    try { closeBtn.focus(); } catch (err) {}
  }

  function hide() {
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    imgEl.removeAttribute('src');
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (err) {} }
    lastFocus = null;
  }

  document.addEventListener('click', function (e) {
    var img = e.target.closest && e.target.closest('.prose img');
    if (!img || img.closest('a')) return;
    show(img.currentSrc || img.src, img.alt);
  });

  document.addEventListener('keydown', function (e) {
    if (!overlay || overlay.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); hide(); return; }
    if (e.key === 'Tab') { e.preventDefault(); try { closeBtn.focus(); } catch (err) {} }
  });
}());

// Shop: live coupon validation + payable price preview (server-rendered truth, DOM swapped).
(function () {
  var form = document.querySelector('form[data-buy-form]');
  if (!form) return;
  var input = form.querySelector('[data-coupon-input]');
  var preview = document.getElementById('coupon-preview');
  var btn = form.querySelector('[data-buy-btn]');
  var hint = document.getElementById('buy-hint');
  if (!input || !preview || !btn) return;
  var slug = form.getAttribute('data-slug') || '';
  var timer = null;
  var seq = 0;
  var last = input.value.trim();
  function apply(doc) {
    var p = doc.getElementById('coupon-preview');
    if (p) preview.innerHTML = p.innerHTML;
    var b = doc.querySelector('[data-buy-btn]');
    if (b) {
      btn.textContent = b.textContent;
      btn.disabled = b.disabled;
    }
    var h = doc.getElementById('buy-hint');
    if (h && hint) hint.innerHTML = h.innerHTML;
  }
  function check() {
    var val = input.value.trim();
    if (val === last) return;
    last = val;
    var my = ++seq;
    var url = '/shop/' + encodeURIComponent(slug) + (val ? '?coupon=' + encodeURIComponent(val) : '');
    fetch(url, { headers: { Accept: 'text/html' }, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.text() : null; })
      .then(function (html) {
        if (!html || my !== seq) return;
        apply(new DOMParser().parseFromString(html, 'text/html'));
      })
      .catch(function () {});
  }
  input.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(check, 350);
  });
  input.addEventListener('blur', check);
}());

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
