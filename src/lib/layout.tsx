import type { FC, PropsWithChildren } from 'hono/jsx'
import { raw } from 'hono/html'
import { normalizeSkin } from './core'
import type { NavCounts, User } from './core'
import { APP_ASSET, STYLE_ASSET } from './asset-version'

export interface SeoProps {
  path?: string
  description?: string
  image?: string
  type?: 'website' | 'article'
  noindex?: boolean
  /** JSON-LD structured data (serialized object) rendered as an inline script with the CSP nonce. */
  jsonLd?: string
}

export interface LayoutProps {
  title?: string
  settings: Record<string, string>
  user: User | null
  active?: string
  ok?: string
  err?: string
  seo?: SeoProps
  /** CSP nonce for the inline theme-boot script. */
  nonce?: string
  /** 'site' = 通用页头页脚；'home' = 首页方案 A 的报头 / 页脚 */
  chrome?: 'site' | 'home'
  /** 追加到 <main> 的类名（例如文章页 .article-main 用更宽的容器容纳右侧目录） */
  mainClass?: string
  /** 首页报头需要的卷号与主题（可选） */
  homeMeta?: { posts: number; topics: string[] }
}

export interface AdminLayoutProps {
  title?: string
  settings: Record<string, string>
  user: User | null
  /** 高亮的后台菜单 key：dashboard | posts | categories | images | products | codes | orders | users | settings | keys */
  tab: string
  ok?: string
  err?: string
  counts?: NavCounts
  nonce?: string
  children?: any
}

// 浏览器工具栏颜色跟随皮肤底色
const THEME_COLORS: Record<string, { light: string; dark: string }> = {
  paper: { light: '#f3f0e8', dark: '#12100e' },
  mist: { light: '#edf1f2', dark: '#11191c' },
  sage: { light: '#f4efe7', dark: '#16130f' },
  lilac: { light: '#f2f0f8', dark: '#141221' },
}

// Runs before first paint: resolves light/dark/auto without a flash,
// and keeps the browser UI (meta theme-color + color-scheme) in sync.
const themeBoot = (light: string, dark: string) =>
  `(function(){try{var d=document.documentElement;var m=localStorage.getItem('nxz_theme')||d.getAttribute('data-theme-mode')||'light';if(m!=='light'&&m!=='dark'&&m!=='auto')m='light';var t=m==='auto'?(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):m;d.setAttribute('data-theme-mode',m);d.setAttribute('data-theme',t);var mm=document.querySelector('meta[name="theme-color"]');if(mm)mm.setAttribute('content',t==='dark'?'${dark}':'${light}');}catch(e){}})();`

function navClass(active: string | undefined, key: string): string {
  return active === key ? 'active' : ''
}

function ariaCurrent(active: string | undefined, key: string): 'page' | undefined {
  return active === key ? 'page' : undefined
}

function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const day = t.getUTCDay() || 7
  t.setUTCDate(t.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  return Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
}

/* ------------------------------------------------------------------ */
/* Inline icon set (24×24, stroke 1.7) — admin shell + dense UI         */
/* ------------------------------------------------------------------ */
export const ICON_PATHS: Record<string, string> = {
  dashboard: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/>',
  posts: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>',
  categories: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  images: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 16l-5-5L5 20"/>',
  products: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
  codes: '<path d="M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M9 6v12"/>',
  orders: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  users: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
  settings: '<path d="M4 6h9M19 6h1M4 12h2M11 12h9M4 18h11"/><circle cx="16" cy="6" r="2.2"/><circle cx="8" cy="12" r="2.2"/><circle cx="18" cy="18" r="2.2"/>',
  keys: '<path d="M9 12h6M8 7H6a5 5 0 0 0 0 10h2M16 7h2a5 5 0 0 1 0 10h-2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  cards: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/>',
  comments: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
  coupons: '<path d="M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M12 8v8"/>',
  audit: '<path d="M5 4h14v16H5z"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  system: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>',
}

export const Icon: FC<{ name: string; class?: string }> = ({ name, class: cls }) => (
  // 注意：Hono JSX 会给 <svg> 自动注入命名空间 context 子节点，
  // 所以这里不能用 dangerouslySetInnerHTML，改用 raw() 子节点。
  <svg class={cls || 'ic'} viewBox="0 0 24 24" aria-hidden="true" focusable="false">{raw(ICON_PATHS[name] || '')}</svg>
)

/* ------------------------------------------------------------------ */
/* Document shell (head + body + app.js)                               */
/* ------------------------------------------------------------------ */
interface DocProps {
  title?: string
  settings: Record<string, string>
  seo?: SeoProps
  bodyClass?: string
  nonce?: string
}

const Doc: FC<PropsWithChildren<DocProps>> = ({ title, settings, seo, bodyClass, nonce, children }) => {
  const siteName = settings.site_name || '逆行者AI'
  const subtitle = settings.site_subtitle || ''
  const mode = ['light', 'dark', 'auto'].includes(settings.theme_mode) ? settings.theme_mode : 'light'
  const accent = ['orange', 'blue', 'emerald', 'violet', 'rose'].includes(settings.accent_preset) ? settings.accent_preset : 'orange'
  const skin = normalizeSkin(settings.theme_skin)
  const skinColors = THEME_COLORS[skin] || THEME_COLORS.paper
  const width = settings.layout_width === 'wide' ? 'wide' : 'standard'
  const base = (settings.site_url || '').replace(/\/+$/, '')
  const canonical = base && seo?.path ? `${base}${seo.path}` : ''
  const desc = seo?.description || settings.seo_keywords || subtitle
  // og:image 必须是绝对地址，爬虫/社交卡片不会解析相对路径；没有封面时用后台设置的默认分享图
  const rawImage = seo?.image || settings.default_share_image || ''
  const ogImage = rawImage && !/^https?:\/\//i.test(rawImage) ? `${base}${rawImage.startsWith('/') ? '' : '/'}${rawImage}` : rawImage
  return (
    <html lang="zh-CN" data-theme={mode} data-theme-mode={mode} data-accent={accent} data-skin={skin} data-width={width} data-tc-light={skinColors.light} data-tc-dark={skinColors.dark}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title ? `${title} · ${siteName}` : `${siteName} · ${subtitle}`}</title>
        <meta name="description" content={desc} />
        {settings.seo_keywords ? <meta name="keywords" content={settings.seo_keywords} /> : null}
        <meta name="theme-color" content={mode === 'dark' ? skinColors.dark : skinColors.light} />
        {seo?.noindex ? <meta name="robots" content="noindex, nofollow" /> : null}
        {canonical ? <link rel="canonical" href={canonical} /> : null}
        {canonical ? <meta property="og:url" content={canonical} /> : null}
        <meta property="og:site_name" content={siteName} />
        <meta property="og:title" content={title || siteName} />
        <meta property="og:description" content={desc} />
        <meta property="og:type" content={seo?.type || 'website'} />
        {ogImage ? <meta property="og:image" content={ogImage} /> : null}
        <meta name="twitter:card" content={ogImage ? 'summary_large_image' : 'summary'} />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="manifest" href="/manifest.json" />
        <link rel="alternate" type="application/rss+xml" title={`${siteName} · RSS`} href="/rss.xml" />
        <link rel="preload" href="/fonts/bricolage-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="stylesheet" href={STYLE_ASSET} />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeBoot(skinColors.light, skinColors.dark) }} />
        {seo?.jsonLd ? (
          <script type="application/ld+json" nonce={nonce} dangerouslySetInnerHTML={{ __html: seo.jsonLd }} />
        ) : (
          <script
            type="application/ld+json"
            nonce={nonce}
            dangerouslySetInnerHTML={{
              __html: JSON.stringify({
                '@context': 'https://schema.org',
                '@graph': [
                  {
                    '@type': 'Organization',
                    name: siteName,
                    url: `${base || ''}/`,
                    description: desc || subtitle,
                  },
                  {
                    '@type': 'WebSite',
                    name: siteName,
                    url: `${base || ''}/`,
                    potentialAction: {
                      '@type': 'SearchAction',
                      target: `${base || ''}/search?q={search_term_string}`,
                      'query-input': 'required name=search_term_string',
                    },
                  },
                ],
              }),
            }}
          />
        )}
      </head>
      <body class={bodyClass}>
        {children}
        <script src={APP_ASSET} defer></script>
      </body>
    </html>
  )
}

/* ------------------------------------------------------------------ */
/* Public site layout                                                  */
/* ------------------------------------------------------------------ */
export const Layout: FC<PropsWithChildren<LayoutProps>> = (props) => {
  const { title, settings, user, active, ok, err, seo, nonce, chrome = 'site', homeMeta, mainClass, children } = props
  const siteName = settings.site_name || '逆行者AI'
  const subtitle = settings.site_subtitle || ''
  const logomark = (settings.logo_mark || '逆').slice(0, 2)
  const home = chrome === 'home'
  // 北京时间（UTC+8）下的年月与 ISO 周
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const year = bj.getUTCFullYear()
  const month = bj.getUTCMonth() + 1
  const week = isoWeek(bj)
  const topics = (homeMeta?.topics || []).slice(0, 3).join(' / ')
  const footerCopy = settings.footer_text || siteName

  const themeButton = (cls: string) => (
    <button
      type="button"
      class={cls}
      data-theme-toggle
      aria-label="切换主题（浅色 / 深色 / 跟随系统）"
      title="切换主题：浅色 / 深色 / 跟随系统"
    >
      <span class="tt tt-sun" aria-hidden="true">☀</span>
      <span class="tt tt-moon" aria-hidden="true">☾</span>
      <span class="tt tt-auto" aria-hidden="true">◐</span>
    </button>
  )

  return (
    <Doc title={title} settings={settings} seo={seo} nonce={nonce} bodyClass={home ? 'page-home' : undefined}>
      <a class="skip-link" href="#main">跳到正文</a>
      {home ? (
        <header class="home-mast">
          <div class="container">
            <div class="mast-top">
              <div class="issue">
                <span>VOL. <b>{homeMeta?.posts ?? 0}</b></span>
                <span>{year} 年 {month} 月 · 第 {week} 周</span>
                <span class="issue-topics">{topics || subtitle}</span>
              </div>
              {themeButton('theme-toggle mast-theme')}
            </div>
            <div class="mast-main">
              <a class="brand" href="/">
                <span class="brand-mark" aria-hidden="true">{logomark}</span>
                <span class="brand-text">
                  <strong>{siteName}</strong>
                  <small>{subtitle || 'AI 实战笔记'}</small>
                </span>
              </a>
              <nav class="mast-nav" aria-label="主导航">
                <a class={navClass(active, 'home')} aria-current={ariaCurrent(active, 'home')} href="/">首页</a>
                <a class={navClass(active, 'blog')} aria-current={ariaCurrent(active, 'blog')} href="/blog">文章</a>
                <a class={navClass(active, 'search')} aria-current={ariaCurrent(active, 'search')} href="/search">搜索</a>
                {user ? (
                  <>
                    <a class={navClass(active, 'me')} aria-current={ariaCurrent(active, 'me')} href="/me">个人中心</a>
                    {user.role === 'admin' ? (
                      <a class={navClass(active, 'admin')} aria-current={ariaCurrent(active, 'admin')} href="/admin">管理后台</a>
                    ) : null}
                    <form method="post" action="/logout" class="inline-form">
                      <button type="submit" class="link-btn">退出</button>
                    </form>
                  </>
                ) : (
                  <>
                    <a class={navClass(active, 'login')} aria-current={ariaCurrent(active, 'login')} href="/login">登录</a>
                    <a class={navClass(active, 'register')} aria-current={ariaCurrent(active, 'register')} href="/register">注册</a>
                  </>
                )}
                {settings.shop_enabled === '0' ? null : <a class="shop-link" href="/shop">积分商城 <span aria-hidden="true">↗</span></a>}
              </nav>
            </div>
          </div>
        </header>
      ) : (
        <header class="site-header">
          <div class="container header-inner">
            <a class="brand" href="/">
              <span class="brand-mark" aria-hidden="true">{logomark}</span>
              <span class="brand-text">
                <strong>{siteName}</strong>
                <small>{subtitle}</small>
              </span>
            </a>
            <nav class="site-nav" aria-label="主导航">
              <a class={navClass(active, 'home')} aria-current={ariaCurrent(active, 'home')} href="/">首页</a>
              <a class={navClass(active, 'blog')} aria-current={ariaCurrent(active, 'blog')} href="/blog">博客</a>
              {settings.shop_enabled === '0' ? null : (
                <a class={navClass(active, 'shop')} aria-current={ariaCurrent(active, 'shop')} href="/shop">
                  积分商城
                </a>
              )}
              <a class={navClass(active, 'search')} aria-current={ariaCurrent(active, 'search')} href="/search">搜索</a>
              {user ? (
                <>
                  <a class={navClass(active, 'me')} aria-current={ariaCurrent(active, 'me')} href="/me">个人中心</a>
                  {user.role === 'admin' ? (
                    <a class={navClass(active, 'admin')} aria-current={ariaCurrent(active, 'admin')} href="/admin">管理后台</a>
                  ) : null}
                  <form method="post" action="/logout" class="inline-form">
                    <button type="submit" class="link-btn">退出</button>
                  </form>
                </>
              ) : (
                <>
                  <a class={navClass(active, 'login')} aria-current={ariaCurrent(active, 'login')} href="/login">登录</a>
                  <a class="btn btn-sm" href="/register">注册</a>
                </>
              )}
              {themeButton('theme-toggle')}
            </nav>
          </div>
        </header>
      )}

      {settings.announcement ? (
        <div class="announce">
          <div class="container">{settings.announcement}</div>
        </div>
      ) : null}

      {ok ? (
        <div class="container">
          <div class="flash ok" role="status">{ok}</div>
        </div>
      ) : null}
      {err ? (
        <div class="container">
          <div class="flash err" role="alert" id="form-error" tabIndex={-1}>{err}</div>
        </div>
      ) : null}

      <main id="main" class={home ? 'container main home-main' : `container main${mainClass ? ` ${mainClass}` : ''}`} tabIndex={-1}>{children}</main>

      {home ? (
        <footer class="home-foot">
          <div class="container f-inner">
            <span class="f-copy">
              © {year} {footerCopy}
              {settings.contact ? <span class="f-contact"> · {settings.contact}</span> : null}
              {settings.icp ? <span class="f-contact"> · {settings.icp}</span> : null}
            </span>
            <nav class="f-links" aria-label="页脚导航">
              <a href="/blog">文章</a>
              <a href="/shop">积分商城</a>
              <a href="/pickup">订单提货</a>
              <a href="/search">搜索</a>
              <a href="/tags">标签</a>
              <a href="/archive">归档</a>
              <a href="/about">关于</a>
              <a href="/rss.xml">RSS</a>
              {user ? <a href="/me">个人中心</a> : <a href="/login">登录</a>}
            </nav>
          </div>
        </footer>
      ) : (
        <footer class="site-footer">
          <div class="container footer-inner">
            <div class="footer-brand">
              <span class="brand-mark" aria-hidden="true">{logomark}</span>
              <div>
                <strong>{footerCopy}</strong>
                <p class="muted small">{settings.contact || subtitle}</p>
              </div>
            </div>
            <nav class="footer-links" aria-label="页脚导航">
              <a href="/blog">博客</a>
              <a href="/shop">积分商城</a>
              <a href="/pickup">订单提货</a>
              <a href="/me">个人中心</a>
              <a href="/search">搜索</a>
              <a href="/tags">标签</a>
              <a href="/archive">归档</a>
              <a href="/about">关于</a>
              <a href="/shipping">发货说明</a>
              <a href="/privacy">隐私政策</a>
              <a href="/terms">服务条款</a>
              <a href="/rss.xml">RSS</a>
              {settings.icp ? <span class="muted small">{settings.icp}</span> : null}
            </nav>
          </div>
        </footer>
      )}
      <button type="button" class="to-top" data-to-top aria-label="回到顶部" title="回到顶部" tabIndex={-1}>↑</button>
    </Doc>
  )
}

/* ------------------------------------------------------------------ */
/* Admin shell — 方案 A：深墨侧栏 · 经典分组                            */
/* ------------------------------------------------------------------ */
const ADMIN_TABS: Record<string, string> = {
  dashboard: '概览',
  posts: '文章',
  categories: '分类',
  comments: '评论',
  images: '图片',
  products: '商品',
  coupons: '优惠券',
  codes: '兑换码',
  orders: '订单',
  users: '用户',
  settings: '站点设置',
  keys: 'MCP 密钥',
  audit: '审计日志',
  system: '数据与运维',
}

export const ADMIN_NAV_GROUPS: Array<{
  label: string
  items: Array<{ key: string; label: string; href: string; icon: string; badge?: keyof NavCounts }>
}> = [
  {
    label: '内容',
    items: [
      { key: 'dashboard', label: '概览', href: '/admin', icon: 'dashboard' },
      { key: 'posts', label: '文章', href: '/admin/posts', icon: 'posts', badge: 'posts' },
      { key: 'categories', label: '分类', href: '/admin/categories', icon: 'categories' },
      { key: 'comments', label: '评论', href: '/admin/comments', icon: 'comments', badge: 'comments' },
      { key: 'images', label: '图片', href: '/admin/images', icon: 'images' },
    ],
  },
  {
    label: '经营',
    items: [
      { key: 'products', label: '商品', href: '/admin/products', icon: 'products', badge: 'products' },
      { key: 'coupons', label: '优惠券', href: '/admin/coupons', icon: 'coupons' },
      { key: 'codes', label: '兑换码', href: '/admin/codes', icon: 'codes', badge: 'codes' },
      { key: 'orders', label: '订单', href: '/admin/orders', icon: 'orders', badge: 'orders' },
    ],
  },
  {
    label: '系统',
    items: [
      { key: 'users', label: '用户', href: '/admin/users', icon: 'users' },
      { key: 'settings', label: '站点设置', href: '/admin/settings', icon: 'settings' },
      { key: 'keys', label: 'MCP 密钥', href: '/admin/keys', icon: 'keys' },
      { key: 'audit', label: '审计日志', href: '/admin/audit', icon: 'audit' },
      { key: 'system', label: '数据与运维', href: '/admin/system', icon: 'system' },
    ],
  },
]

export const AdminLayout: FC<AdminLayoutProps> = (props) => {
  const { title, settings, user, tab, ok, err, counts, nonce, children } = props
  const siteName = settings.site_name || '逆行者AI'
  const subtitle = settings.site_subtitle || ''
  const logomark = (settings.logo_mark || '逆').slice(0, 2)
  const email = user?.nickname || user?.email || '管理员'
  const avatar = (email || '管').trim().charAt(0).toUpperCase()
  const tabLabel = ADMIN_TABS[tab] || '管理后台'
  return (
    <Doc title={title} settings={settings} seo={{ noindex: true }} nonce={nonce} bodyClass="page-admin">
      <a class="skip-link" href="#main">跳到正文</a>
      <div class="adm">
        <aside class="adm-side">
          <a class="adm-brand" href="/admin">
            <span class="mark" aria-hidden="true">{logomark}</span>
            <span class="txt">
              <strong>{siteName}</strong>
              <small>管理后台</small>
            </span>
          </a>
          <nav class="adm-nav" aria-label="后台导航">
            {ADMIN_NAV_GROUPS.map((group) => (
              <div class="adm-nav-group">
                <p>{group.label}</p>
                {group.items.map((it) => {
                  const on = tab === it.key
                  const n = it.badge && counts ? counts[it.badge] : undefined
                  return (
                    <a
                      class={on ? 'adm-nav-item on' : 'adm-nav-item'}
                      href={it.href}
                      aria-current={on ? 'page' : undefined}
                      aria-label={it.label}
                      title={it.label}
                    >
                      <Icon name={it.icon} />
                      <span class="adm-nav-lbl">{it.label}</span>
                      {typeof n === 'number' && n > 0 ? <span class="adm-nav-badge">{n}</span> : null}
                    </a>
                  )
                })}
              </div>
            ))}
          </nav>
          <div class="adm-side-foot">
            <div class="adm-user">
              <span class="ava" aria-hidden="true">{avatar}</span>
              <span class="u-txt">
                <strong>{email}</strong>
                <small>{user?.role === 'admin' ? '管理员' : '成员'}</small>
              </span>
            </div>
            <div class="adm-side-links">
              <a href="/" target="_blank" rel="noopener">查看前台 <span aria-hidden="true">↗</span></a>
              <form method="post" action="/logout" class="inline-form">
                <button type="submit" class="link-btn">退出</button>
              </form>
            </div>
          </div>
        </aside>

        <div class="adm-main">
          <header class="adm-topbar">
            <div class="adm-crumb">
              <span class="adm-hide-sm">管理后台</span>
              <i class="adm-hide-sm" aria-hidden="true">/</i>
              <b>{tabLabel}</b>
            </div>
            <div class="adm-top-actions">
              <form class="adm-search" method="get" action="/admin/posts" role="search">
                <Icon name="search" class="ic ic-sm" />
                <label class="sr-only" for="adm-search-q">在后台搜索文章</label>
                <input id="adm-search-q" type="search" name="q" placeholder="搜索文章标题 / 标签…" autocomplete="off" enterkeyhint="search" data-admin-search />
                <kbd title="按 / 快速聚焦搜索">/</kbd>
              </form>
              <a class="btn ghost adm-hide-sm" href="/" target="_blank" rel="noopener">查看前台 <span aria-hidden="true">↗</span></a>
              <button
                type="button"
                class="theme-toggle adm-icon-btn"
                data-theme-toggle
                aria-label="切换主题（浅色 / 深色 / 跟随系统）"
                title="切换主题：浅色 / 深色 / 跟随系统"
              >
                <span class="tt tt-sun" aria-hidden="true">☀</span>
                <span class="tt tt-moon" aria-hidden="true">☾</span>
                <span class="tt tt-auto" aria-hidden="true">◐</span>
              </button>
              <a class="btn primary" href="/admin/posts/new"><Icon name="plus" class="ic ic-sm" />写文章</a>
            </div>
          </header>

          <main id="main" class="adm-content" tabIndex={-1}>
            {ok ? <div class="flash ok" role="status">{ok}</div> : null}
            {err ? <div class="flash err" role="alert" id="form-error" tabIndex={-1}>{err}</div> : null}
            {children}
          </main>

          <div class="adm-footnote">{siteName} · 管理后台{subtitle ? ` // ${subtitle}` : ''}</div>
        </div>
      </div>
    </Doc>
  )
}

export function noticeFrom(query: (k: string) => string | undefined): { ok?: string; err?: string } {
  return { ok: query('ok') || undefined, err: query('err') || undefined }
}

export function withMsg(base: string, key: 'ok' | 'err', msg: string): string {
  return `${base}${base.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(msg)}`
}
