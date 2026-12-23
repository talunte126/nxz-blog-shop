#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""nxz-blog-shop 发布流水线（本地工具，不随站点部署）

一条命令完成：Markdown → 封面 HTML 渲染 PNG（带几何自检）→ 上传 R2
            → 临时 MCP 密钥发布文章/商品 → 吊销密钥 → 线上验收

子命令:
  init <slug>                 生成一份可编辑的工作目录（manifest + 正文 + 封面骨架）
  cover <html> <png>          只渲染封面（HTML→PNG + 几何自检）
  upload <file>               只上传图片到 R2，返回 /img/... URL
  run <manifest.json>         完整流水线
  verify <slug> [--type post|product]   线上验收已发布内容
  call <tool> [json|@file]    直调任意 MCP 工具（自动建/吊销临时密钥）
  revoke <key_id>             手动吊销一个密钥

环境变量:
  NXZ_SITE        站点地址，默认 https://shop.piaoliu.ccwu.cc
  NXZ_ENV_FILE    管理员凭据文件，默认 E:/wordbuddy/.secrets/blog-shop.env（其次仓库 .dev.vars）
  NXZ_VERIFY      设为 0 跳过 run 末尾的线上验收

依赖: 仅 Python 标准库 + Node（render.mjs 内部用 playwright/Chrome，见 README）。
"""
import argparse
import glob
import http.client
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
RENDER = os.path.join(HERE, 'render.mjs')
TO_WEBP = os.path.join(HERE, 'to-webp.mjs')
TEMPLATE = os.path.join(HERE, 'templates', 'cover_base.html')
SITE = os.environ.get('NXZ_SITE', 'https://shop.piaoliu.ccwu.cc').rstrip('/')
HOST = urllib.parse.urlparse(SITE).hostname
KEYFILE = os.path.join(ROOT, 'tmp', '.mcp_key')
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
}


class PublishError(Exception):
    pass


# ---------------------------------------------------------------- 基础 HTTP

def load_env():
    env = {}
    files = []
    if os.environ.get('NXZ_ENV_FILE'):
        files.append(os.environ['NXZ_ENV_FILE'])
    files += [
        'E:/wordbuddy/.secrets/blog-shop.env',
        os.path.join(ROOT, '.dev.vars'),
    ]
    for p in files:
        if not os.path.exists(p):
            continue
        with open(p, encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if line.startswith('export '):
                    line = line[7:]
                if '=' in line and not line.startswith('#'):
                    k, v = line.split('=', 1)
                    env[k.strip()] = v.strip().strip('"').strip("'")
    # 进程环境变量优先
    env.update({k: v for k, v in os.environ.items() if k.startswith(('ADMIN_', 'NXZ_', 'SETUP_'))})
    return env


def conn():
    proxy = os.environ.get('HTTPS_PROXY') or os.environ.get('https_proxy')
    if proxy:
        u = urllib.parse.urlparse(proxy)
        c = http.client.HTTPSConnection(u.hostname, u.port, timeout=60)
        c.set_tunnel(HOST, 443)
        return c
    return http.client.HTTPSConnection(HOST, 443, timeout=60)


def req(method, path, body=None, headers=None):
    c = conn()
    try:
        h = {'User-Agent': UA, 'Accept': 'text/html,application/json,*/*'}
        if headers:
            h.update(headers)
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        hdrs = r.getheaders()
        return r.status, hdrs, data
    finally:
        c.close()


def login():
    env = load_env()
    email = env.get('ADMIN_EMAIL')
    pw = env.get('ADMIN_PASSWORD')
    if not email or not pw:
        raise PublishError('缺少 ADMIN_EMAIL / ADMIN_PASSWORD（检查 E:/wordbuddy/.secrets/blog-shop.env 或 NXZ_ENV_FILE）')
    body = urllib.parse.urlencode({'email': email, 'password': pw, 'next': '/admin/keys'})
    st, hdrs, _ = req('POST', '/login', body, {'Content-Type': 'application/x-www-form-urlencoded'})
    cookie = ''
    for k, v in hdrs:
        if k.lower() == 'set-cookie':
            cookie = v.split(';')[0]
            break
    if not cookie:
        raise PublishError('管理员登录失败 (status %s)' % st)
    return cookie


# ---------------------------------------------------------------- 密钥管理

def _active_key_ids(cookie):
    st, _, data = req('GET', '/admin/keys', headers={'Cookie': cookie})
    html = data.decode('utf-8', 'replace')
    return set(int(x) for x in re.findall(r'/admin/keys/(\d+)/revoke', html))


def create_key(name):
    cookie = login()
    before = _active_key_ids(cookie)
    st, _, data = req(
        'POST',
        '/admin/keys',
        urllib.parse.urlencode({'name': name}),
        {'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookie},
    )
    html = data.decode('utf-8', 'replace')
    m = re.search(r'<pre class="code-box">(nxz_[A-Za-z0-9]+)</pre>', html)
    if not m:
        raise PublishError('创建 MCP 密钥失败 (status %s)，页面上没找到 nxz_ 开头的 key' % st)
    key = m.group(1)
    after = _active_key_ids(cookie)
    fresh = sorted(after - before)
    kid = fresh[-1] if fresh else (max(after) if after else None)
    os.makedirs(os.path.dirname(KEYFILE), exist_ok=True)
    with open(KEYFILE, 'w', encoding='utf-8') as f:
        f.write(key)
    print('[key] 创建临时密钥 %s... id=%s' % (key[:12], kid))
    return key, kid


def revoke_key(kid, key=None):
    cookie = login()
    if key is None and os.path.exists(KEYFILE):
        try:
            key = open(KEYFILE, encoding='utf-8').read().strip() or None
        except OSError:
            key = None
    st, _, _ = req(
        'POST',
        '/admin/keys/%d/revoke' % kid,
        urllib.parse.urlencode({}),
        {'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookie},
    )
    revoked = True
    if key:
        s, _ = raw_mcp(key, 'initialize', _init_params())
        revoked = s in (401, 403)
        print('[key] 吊销 id=%d status=%s 旧密钥访问 /mcp -> %s %s' % (kid, st, s, 'OK' if revoked else '警告: 仍可用!'))
    else:
        print('[key] 吊销 id=%d status=%s' % (kid, st))
    if os.path.exists(KEYFILE):
        try:
            os.replace(KEYFILE, KEYFILE + '.revoked')
        except OSError:
            pass
    return revoked


# ---------------------------------------------------------------- MCP 客户端

def _init_params():
    return {
        'protocolVersion': '2025-03-26',
        'capabilities': {},
        'clientInfo': {'name': 'nxz-publish', 'version': '1.0'},
    }


def raw_mcp(key, method, params=None):
    payload = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params or {}})
    st, _, data = req('POST', '/mcp', payload, {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key})
    try:
        return st, json.loads(data.decode('utf-8'))
    except Exception:
        return st, data.decode('utf-8', 'replace')[:400]


def _extract_text(result):
    if isinstance(result, dict):
        content = result.get('content')
        if isinstance(content, list):
            parts = [c.get('text', '') for c in content if isinstance(c, dict) and c.get('type') == 'text']
            if parts:
                return ''.join(parts)
    return ''


def _parse_tool_result(st, res):
    if st != 200:
        raise PublishError('MCP HTTP %s: %s' % (st, str(res)[:300]))
    if isinstance(res, dict) and 'error' in res and 'result' not in res:
        raise PublishError('MCP JSON-RPC 错误: ' + json.dumps(res['error'], ensure_ascii=False))
    result = res.get('result', res) if isinstance(res, dict) else res
    if isinstance(result, dict) and result.get('isError'):
        raise PublishError('工具返回错误: ' + (_extract_text(result) or json.dumps(result, ensure_ascii=False))[:500])
    text = _extract_text(result)
    if text:
        try:
            return json.loads(text)
        except ValueError:
            m = re.search(r'\{[\s\S]*\}', text)
            if m:
                try:
                    return json.loads(m.group(0))
                except ValueError:
                    pass
            return text
    return result


def tool_call(key, name, args):
    st, res = raw_mcp(key, 'initialize', _init_params())
    if st != 200:
        raise PublishError('MCP initialize 失败: HTTP %s %s' % (st, str(res)[:300]))
    st, res = raw_mcp(key, 'tools/call', {'name': name, 'arguments': args or {}})
    return _parse_tool_result(st, res)


# ---------------------------------------------------------------- 上传 R2

def upload(path, cookie=None):
    if not os.path.isfile(path):
        raise PublishError('文件不存在: ' + path)
    cookie = cookie or login()
    ext = os.path.splitext(path)[1].lower()
    ctype = MIME.get(ext, 'application/octet-stream')
    boundary = '----nxzpublish%x' % int(time.time() * 1000)
    raw = open(path, 'rb').read()
    name = os.path.basename(path)
    body = b''.join([
        ('--%s\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\nContent-Type: %s\r\n\r\n'
         % (boundary, name, ctype)).encode('utf-8'),
        raw,
        ('\r\n--%s--\r\n' % boundary).encode('utf-8'),
    ])
    st, _, data = req(
        'POST',
        '/admin/upload',
        body,
        {'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Cookie': cookie},
    )
    try:
        up = json.loads(data.decode('utf-8'))
    except Exception:
        raise PublishError('上传返回非 JSON (status %s): %s' % (st, data.decode('utf-8', 'replace')[:300]))
    if not up.get('ok'):
        raise PublishError('上传失败 %s: %s' % (name, up))
    print('[upload] %s -> %s (%sx%s, %sB)' % (name, up['url'], up.get('width'), up.get('height'), up.get('size')))
    return up


# ---------------------------------------------------------------- 图片压缩（WebP）

def to_webp(path, max_width=1600, quality=82):
    """把位图转成 WebP；未安装 sharp 等失败情况返回 None（调用方回退原图）。"""
    if not path or not os.path.isfile(path):
        return None
    cmd = ['node', TO_WEBP, path, '--max-width', str(max_width), '--quality', str(quality)]
    p = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding='utf-8', errors='replace')
    lines = [ln for ln in (p.stdout or '').strip().splitlines() if ln.strip()]
    info = None
    if lines:
        try:
            info = json.loads(lines[-1])
        except ValueError:
            info = None
    if p.returncode == 0 and info and info.get('ok'):
        print('[webp] %s -> %s (%sx%s, %sB)' % (os.path.basename(path), os.path.basename(info['webp']), info.get('width'), info.get('height'), info.get('bytes')))
        return info
    print('[webp] 跳过 %s（%s）' % (os.path.basename(path), ((p.stderr or '').strip().splitlines() or ['转换失败'])[-1][:200]))
    return None


# ---------------------------------------------------------------- 封面渲染

def render_cover(html, png, width, height, scale=2, require_fonts=None, bleed=None, ellipsis=None):
    if not os.path.isfile(html):
        raise PublishError('封面 HTML 不存在: ' + html)
    cmd = [
        'node', RENDER, html, png,
        '--width', str(width), '--height', str(height), '--scale', str(scale),
    ]
    if require_fonts:
        cmd += ['--require-fonts', ','.join(require_fonts)]
    if bleed:
        cmd += ['--bleed', bleed]
    if ellipsis:
        cmd += ['--ellipsis', ellipsis]
    p = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding='utf-8', errors='replace')
    if p.stderr.strip():
        print(p.stderr.strip())
    info = None
    lines = [ln for ln in (p.stdout or '').strip().splitlines() if ln.strip()]
    if lines:
        try:
            info = json.loads(lines[-1])
        except ValueError:
            info = None
    if p.returncode != 0 or not info or not info.get('ok'):
        issues = (info or {}).get('issues') or []
        detail = '; '.join(issues) if issues else ((p.stdout or '') + (p.stderr or ''))[-400:]
        raise PublishError('封面渲染/几何自检未通过: ' + detail)
    return info


# ---------------------------------------------------------------- 线上验收

def verify_online(kind, slug, cover_url=''):
    base = '/blog/' if kind == 'post' else '/shop/'
    path = base + slug
    checks = []
    ok = True

    def check(name, cond, detail=''):
        nonlocal ok
        checks.append({'check': name, 'ok': bool(cond), 'detail': str(detail)})
        if not cond:
            ok = False

    st, _, data = req('GET', path)
    html = data.decode('utf-8', 'replace')
    check('HTTP 200', st == 200, st)
    check('<title>', '<title' in html.lower())
    h1 = len(re.findall(r'<h1\b', html))
    check('h1', h1 >= 1, h1)

    if kind == 'post':
        ld = re.findall(r'<script[^>]*application/ld\+json[^>]*>(.*?)</script>', html, re.S)
        types = []
        for block in ld:
            types += re.findall(r'"@type"\s*:\s*"([^"]+)"', block)
        check('JSON-LD Article', any('Article' in t for t in types), ','.join(sorted(set(types))[:6]))
        info = {
            'h2': len(re.findall(r'<h2\b', html)),
            'code': len(re.findall(r'<pre\b', html)),
            'table': html.count('<table'),
            'blockquote': html.count('<blockquote'),
            'toc': html.count('toc') > 0,
        }
    else:
        check('商品说明 .prose', 'class="prose"' in html)
        info = {
            'price': '积分' in html,
            'prose': html.count('class="prose"'),
            'code': len(re.findall(r'<pre\b', html)),
            'img': len(re.findall(r'<img\b', html)),
        }

    if cover_url:
        purl = urllib.parse.urlparse(cover_url).path if '://' in cover_url else cover_url
        # 容忍 Git Bash 把 /img/... 误转成 C:/Program Files/Git/img/...
        if '/img/' in purl and not purl.startswith('/img/'):
            purl = purl[purl.index('/img/'):]
        check('页面引用封面', purl in html)
        cst, chdrs, cdata = req('GET', purl)
        hmap = {k.lower(): v for k, v in chdrs}
        ct = hmap.get('content-type', '')
        check('封面可访问', cst == 200 and ct.startswith('image/'), '%s %s %sB' % (cst, ct, len(cdata)))

    list_path = '/blog' if kind == 'post' else '/shop'
    lst, _, ldata = req('GET', list_path)
    check('列表页收录', lst == 200 and slug in ldata.decode('utf-8', 'replace'), list_path)
    return ok, checks, info


def print_verify(ok, checks, info=None):
    for c in checks:
        print('  %s %s%s' % ('✓' if c['ok'] else '✗', c['check'], (' · ' + c['detail']) if c['detail'] else ''))
    if info:
        print('  统计: ' + json.dumps(info, ensure_ascii=False))
    print('线上验收: ' + ('通过' if ok else '未通过'))


# ---------------------------------------------------------------- manifest

class Manifest:
    def __init__(self, path):
        self.path = os.path.abspath(path)
        self.dir = os.path.dirname(self.path)
        if not os.path.isfile(self.path):
            raise PublishError('manifest 不存在: ' + self.path)
        with open(self.path, encoding='utf-8') as f:
            self.data = json.load(f)

    def resolve(self, rel):
        if not rel:
            return None
        return rel if os.path.isabs(rel) else os.path.normpath(os.path.join(self.dir, rel))

    def read_text(self, inline_key, file_key):
        if self.data.get(file_key):
            p = self.resolve(self.data[file_key])
            if not os.path.isfile(p):
                raise PublishError('%s 指向的文件不存在: %s' % (file_key, p))
            return open(p, encoding='utf-8').read()
        if inline_key in self.data:
            return self.data[inline_key]
        raise PublishError('manifest 缺少 %s 或 %s' % (file_key, inline_key))


def build_post_payload(mf):
    m = mf.data
    payload = {
        'title': m.get('title') or '',
        'content': mf.read_text('content', 'content_file'),
        'slug': m.get('slug', ''),
        'excerpt': m.get('excerpt', ''),
        'tags': m.get('tags', []),
        'category': m.get('category', ''),
        'status': m.get('status', 'published'),
    }
    if m.get('publish_at'):
        payload['publish_at'] = m['publish_at']
    tool = 'create_post'
    if m.get('pid') or m.get('id'):
        tool = 'update_post'
        payload['id'] = int(m.get('pid') or m.get('id'))
    return tool, payload


def build_product_payload(mf, desc_text=None):
    m = mf.data
    payload = {
        'title': m.get('title') or '',
        'price_points': int(m.get('price_points', 0)),
        'slug': m.get('slug', ''),
        'summary': m.get('summary', ''),
        'description': desc_text if desc_text is not None else mf.read_text('description', 'description_file'),
        'delivery_type': m.get('delivery_type', 'card'),
        'status': m.get('status', 'active'),
        'sort': int(m.get('sort', 0)),
        'category': m.get('category', ''),
        'limit_per_user': int(m.get('limit_per_user', 0)),
    }
    if payload['delivery_type'] == 'text':
        payload['delivery_text'] = mf.read_text('delivery_text', 'delivery_text_file')
        payload['stock'] = int(m.get('stock', -1))
    tool = 'create_product'
    if m.get('pid') or m.get('id'):
        tool = 'update_product'
        payload['id'] = int(m.get('pid') or m.get('id'))
    return tool, payload


# ---------------------------------------------------------------- 子命令

def cmd_init(args):
    slug = args.slug.strip()
    if not re.match(r'^[a-z0-9][a-z0-9-]*$', slug):
        raise PublishError('slug 只能用小写字母、数字、连字符: ' + slug)
    out_dir = os.path.abspath(args.dir or os.path.join(ROOT, 'tmp', 'publish', slug))
    os.makedirs(out_dir, exist_ok=True)
    manifest_path = os.path.join(out_dir, 'publish.json')
    if os.path.exists(manifest_path) and not args.force:
        raise PublishError('已存在 %s（加 --force 覆盖 manifest/骨架）' % manifest_path)

    title = args.title or slug
    kind = args.type
    w, h = (1200, 675) if kind == 'post' else (1200, 900)
    if args.width:
        w = args.width
    if args.height:
        h = args.height
    today = time.strftime('%Y.%m.%d')

    if kind == 'post':
        manifest = {
            'type': 'post',
            'slug': slug,
            'title': title,
            'excerpt': '',
            'tags': [],
            'category': '',
            'status': 'published',
            'content_file': 'content.md',
            'cover_html': 'cover.html',
            'cover_png': 'cover.png',
            'cover_size': [w, h],
            'require_fonts': ['Bricolage', 'JBMono'],
            'key_name': 'mcp-%s-temp' % slug,
        }
        content_path = os.path.join(out_dir, 'content.md')
        if args.force or not os.path.exists(content_path):
            with open(content_path, 'w', encoding='utf-8') as f:
                f.write('## 先说结论\n\n把结论写在最前面。\n\n## 正文\n\n在这里写正文，支持 Markdown 代码块、表格、引用。\n')
    else:
        manifest = {
            'type': 'product',
            'slug': slug,
            'title': title,
            'summary': '',
            'category': '',
            'price_points': 100,
            'delivery_type': 'text',
            'delivery_text_file': 'delivery.txt',
            'stock': -1,
            'sort': 0,
            'limit_per_user': 0,
            'status': 'active',
            'description_file': 'description.md',
            'cover_html': 'cover.html',
            'cover_png': 'cover.png',
            'cover_size': [w, h],
            'images': [],
            'require_fonts': ['Bricolage', 'JBMono'],
            'key_name': 'mcp-%s-temp' % slug,
        }
        desc_path = os.path.join(out_dir, 'description.md')
        if args.force or not os.path.exists(desc_path):
            with open(desc_path, 'w', encoding='utf-8') as f:
                f.write('# %s\n\n一句话卖点。\n\n## 你会得到什么\n\n- 要点一\n- 要点二\n' % title)
        deliv_path = os.path.join(out_dir, 'delivery.txt')
        if args.force or not os.path.exists(deliv_path):
            with open(deliv_path, 'w', encoding='utf-8') as f:
                f.write('【交付内容】\n兑换后在这里展示给买家的固定文本。\n')

    with open(manifest_path, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write('\n')

    cover_path = os.path.join(out_dir, 'cover.html')
    if args.force or not os.path.exists(cover_path):
        font_dir = os.path.relpath(os.path.join(ROOT, 'public', 'fonts'), out_dir).replace('\\', '/')
        tpl = open(TEMPLATE, encoding='utf-8').read()
        subs = {
            'FONT_DIR': font_dir,
            'MAST_TITLE': '逆行者AI / 博客 / BLOG',
            'VOL_DATE': 'VOL. 01 · ' + today,
            'KICKER': 'Write your kicker here',
            'TITLE_HTML': title,
            'SUB': '副标题：一句话说清这篇讲什么',
            'LEDE': '导语：两句话讲清读者能得到什么，<b>加粗关键词</b>。',
            'CHIPS': ''.join('<span class="chip o">%s</span>' % c for c in ['标签一', '标签二', '标签三']),
            'PROOF': '<span><b>3</b> 个要点</span><span><b class="o">5</b> 分钟读完</span>',
            'CARD_TITLE': '要点单',
            'CARD_LABEL': 'KEY POINTS · 03',
            'LIST_ITEMS': ''.join(
                '<li><i>%d</i><div class="t"><b>要点 %d</b><code>一句话补充说明</code></div></li>' % (i, i)
                for i in (1, 2, 3)
            ),
            'NOTE': '<b>→ 提示：</b>这里放补充说明，可以换行<br><b>→ 另一行</b> 再补一句',
            'STAMP_BIG': '已发布',
            'STAMP_SMALL': 'LIVE · ' + today,
            'FOOT_LEFT': '<b>要点一</b> · 要点二 · 要点三 · 页脚说明',
            'FOOT_RIGHT': '纸 · 凭证美学',
        }
        for k, v in subs.items():
            tpl = tpl.replace('{{%s}}' % k, v)
        with open(cover_path, 'w', encoding='utf-8') as f:
            f.write(tpl)

    print('已生成工作目录: %s' % out_dir)
    print('  publish.json   manifest（改标题/标签/分类在这里）')
    print('  %s            正文' % ('content.md' if kind == 'post' else 'description.md + delivery.txt'))
    print('  cover.html    封面（1200x%d 设计稿，改文案即可）' % h)
    print('下一步:')
    print('  1. 编辑上面的文件')
    print('  2. python scripts/publish/publish.py run "%s"' % manifest_path)
    return 0


def cmd_cover(args):
    w = args.width or 1200
    h = args.height or 675
    fonts = [s.strip() for s in args.require_fonts.split(',') if s.strip()] if args.require_fonts else None
    info = render_cover(os.path.abspath(args.html), os.path.abspath(args.png), w, h, scale=args.scale,
                        require_fonts=fonts, bleed=args.bleed)
    print(json.dumps(info, ensure_ascii=False))
    return 0


def cmd_upload(args):
    up = upload(os.path.abspath(args.file))
    print(json.dumps(up, ensure_ascii=False))
    return 0


def cmd_revoke(args):
    ok = revoke_key(args.key_id)
    return 0 if ok else 1


def cmd_call(args):
    raw = args.json or '{}'
    if raw.startswith('@'):
        raw = open(raw[1:], encoding='utf-8').read()
    tool_args = json.loads(raw)
    key, kid = create_key(args.key_name or ('mcp-%s-temp' % (args.tool or 'call')))
    try:
        res = tool_call(key, args.tool, tool_args)
        print(json.dumps(res, ensure_ascii=False, indent=1))
    finally:
        revoke_key(kid, key)
    return 0


def cmd_verify(args):
    ok, checks, info = verify_online(args.type, args.slug, args.cover or '')
    print_verify(ok, checks, info)
    if args.json:
        print(json.dumps({'ok': ok, 'checks': checks, 'info': info}, ensure_ascii=False))
    return 0 if ok else 1


def cmd_run(args):
    mf = Manifest(args.manifest)
    m = mf.data
    kind = m.get('type', 'post')
    if kind not in ('post', 'product'):
        raise PublishError("manifest.type 只能是 'post' 或 'product'")
    slug = m.get('slug') or ''

    # 1) 封面：渲染（HTML→PNG）+ 自检
    cover_url = m.get('cover') or ''
    cover_html = mf.resolve(m.get('cover_html'))
    cover_png = mf.resolve(m.get('cover_png')) or (os.path.join(mf.dir, 'cover.png') if cover_html else None)
    cover_webp = None
    if cover_html and not args.no_render:
        w, h = (list(m.get('cover_size') or ([1200, 675] if kind == 'post' else [1200, 900])) + [None, None])[:2]
        info = render_cover(cover_html, cover_png, int(w), int(h), scale=float(m.get('cover_scale', 2)),
                            require_fonts=m.get('require_fonts'), bleed=m.get('bleed_selector'))
        print('[cover] %s %sx%s 自检通过' % (cover_png, info['width'], info['height']))
        cover_webp = info.get('webp') if isinstance(info, dict) else None
    elif cover_png and not os.path.isfile(cover_png) and not cover_url:
        raise PublishError('封面 PNG 不存在: %s' % cover_png)

    # 2) 上传图片（复用同一个登录 cookie）；优先上传轻量 WebP，PNG 仅留本地
    cookie = None
    if cover_png and not cover_url:
        if not os.path.isfile(cover_png):
            raise PublishError('封面 PNG 不存在: %s' % cover_png)
        upload_file = cover_png
        if cover_webp and os.path.isfile(cover_webp):
            upload_file = cover_webp
        elif cover_png.lower().endswith(('.png', '.jpg', '.jpeg')):
            conv = to_webp(cover_png)
            if conv:
                upload_file = conv['webp']
        cookie = login()
        cover_url = upload(upload_file, cookie)['url']

    extra_images = m.get('images') or []
    uploaded_images = {}
    desc_text = None
    if kind == 'product' and extra_images:
        cookie = cookie or login()
        if m.get('description_file') or 'description' in m:
            desc_text = mf.read_text('description', 'description_file')
        for item in extra_images:
            if isinstance(item, str):
                item = {'file': item}
            p = mf.resolve(item.get('file'))
            if item.get('webp', True) and p.lower().endswith(('.png', '.jpg', '.jpeg')) and not item.get('no_webp'):
                conv = to_webp(p, max_width=1400)
                if conv:
                    p = conv['webp']
            up = upload(p, cookie)
            bn = up['url'].rsplit('/', 1)[-1]
            uploaded_images[item.get('file')] = up['url']
            ph = item.get('placeholder')
            if ph and desc_text is not None:
                desc_text = desc_text.replace(ph, bn)
        if desc_text is not None:
            print('[images] 已上传 %d 张正文图并替换占位符' % len(uploaded_images))

    # 3) 发布
    if kind == 'post':
        tool, payload = build_post_payload(mf)
    else:
        tool, payload = build_product_payload(mf, desc_text=desc_text)
    if cover_url:
        payload['cover'] = cover_url
    key_name = m.get('key_name') or ('mcp-%s-temp' % (slug or kind))
    key, kid = create_key(key_name)
    result = None
    try:
        result = tool_call(key, tool, payload)
        print('[mcp] %s -> %s' % (tool, json.dumps(result, ensure_ascii=False)[:400]))
    finally:
        if not args.keep_key and kid:
            revoke_key(kid, key)
        elif args.keep_key:
            print('[key] --keep-key 已保留密钥 id=%s（用完记得 revoke）' % kid)

    # 4) 线上验收
    out_slug = ''
    if isinstance(result, dict):
        out_slug = result.get('slug') or ''
    out_slug = out_slug or slug
    verify_ok = True
    public_status = (m.get('status', 'published') == 'published') if kind == 'post' else (m.get('status', 'active') == 'active')
    if not public_status:
        print('[verify] 当前状态为非公开内容（%s），跳过线上验收（草稿/隐藏内容前台不可见）' % m.get('status', ''))
    elif not args.no_verify and os.environ.get('NXZ_VERIFY', '1') != '0' and out_slug:
        ok, checks, info = verify_online(kind, out_slug, cover_url)
        print_verify(ok, checks, info)
        verify_ok = ok
    if out_slug:
        print('[done] https://%s%s/%s' % (HOST, '/blog' if kind == 'post' else '/shop', out_slug))

    summary = {
        'ok': verify_ok,
        'type': kind,
        'tool': tool,
        'slug': out_slug,
        'cover': cover_url,
        'images': uploaded_images,
        'result': result,
    }
    if args.json_out:
        with open(args.json_out, 'w', encoding='utf-8') as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
    print(json.dumps(summary, ensure_ascii=False))
    return 0 if verify_ok else 2


def main():
    ap = argparse.ArgumentParser(description='nxz-blog-shop 发布流水线')
    sub = ap.add_subparsers(dest='cmd', required=True)

    p = sub.add_parser('init', help='生成 manifest + 正文 + 封面骨架')
    p.add_argument('slug')
    p.add_argument('--title', default='')
    p.add_argument('--type', choices=['post', 'product'], default='post')
    p.add_argument('--width', type=int, default=0)
    p.add_argument('--height', type=int, default=0)
    p.add_argument('--dir', default='')
    p.add_argument('--force', action='store_true')
    p.set_defaults(func=cmd_init)

    p = sub.add_parser('cover', help='HTML→PNG 渲染 + 几何自检')
    p.add_argument('html')
    p.add_argument('png')
    p.add_argument('--width', type=int, default=1200)
    p.add_argument('--height', type=int, default=675)
    p.add_argument('--scale', type=float, default=2)
    p.add_argument('--require-fonts', default='')
    p.add_argument('--bleed', default=None)
    p.set_defaults(func=cmd_cover)

    p = sub.add_parser('upload', help='上传图片到 R2')
    p.add_argument('file')
    p.set_defaults(func=cmd_upload)

    p = sub.add_parser('run', help='完整流水线：渲染→上传→MCP 发布→吊销→验收')
    p.add_argument('manifest')
    p.add_argument('--no-render', action='store_true', help='跳过封面渲染（直接用已有 cover_png 或 cover URL）')
    p.add_argument('--no-verify', action='store_true', help='跳过线上验收')
    p.add_argument('--keep-key', action='store_true', help='不吊销临时密钥（调试用，记得手动 revoke）')
    p.add_argument('--json-out', default='', help='把结果摘要写到文件')
    p.set_defaults(func=cmd_run)

    p = sub.add_parser('verify', help='线上验收')
    p.add_argument('slug')
    p.add_argument('--type', choices=['post', 'product'], default='post')
    p.add_argument('--cover', default='')
    p.add_argument('--json', action='store_true')
    p.set_defaults(func=cmd_verify)

    p = sub.add_parser('call', help='直调 MCP 工具')
    p.add_argument('tool')
    p.add_argument('json', nargs='?', default='{}', help='JSON 参数，或 @file.json')
    p.add_argument('--key-name', default='', help='临时密钥名称')
    p.set_defaults(func=cmd_call)

    p = sub.add_parser('revoke', help='手动吊销密钥')
    p.add_argument('key_id', type=int)
    p.set_defaults(func=cmd_revoke)

    args = ap.parse_args()
    try:
        sys.exit(args.func(args) or 0)
    except PublishError as e:
        print('[error] ' + str(e), file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == '__main__':
    main()
