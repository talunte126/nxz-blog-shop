import type { FC, PropsWithChildren } from 'hono/jsx'
import type { User } from './core'

export interface SeoProps {
  path?: string
  description?: string
  image?: string
  type?: 'website' | 'article'
  noindex?: boolean
}

export interface LayoutProps {
  title?: string
  settings: Record<string, string>
  user: User | null
  active?: string
  ok?: string
  err?: string
  seo?: SeoProps
}

function navClass(active: string | undefined, key: string): string {
  return active === key ? 'active' : ''
}

// Runs before first paint: resolves light/dark/auto without a flash.
const THEME_BOOT = `(function(){try{var d=document.documentElement;var m=localStorage.getItem('nxz_theme')||d.getAttribute('data-theme-mode')||'light';if(m!=='light'&&m!=='dark'&&m!=='auto')m='light';var t=m==='auto'?(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):m;d.setAttribute('data-theme-mode',m);d.setAttribute('data-theme',t);}catch(e){}})();`

export const Layout: FC<PropsWithChildren<LayoutProps>> = (props) => {
  const { title, settings, user, active, ok, err, seo, children } = props
  const siteName = settings.site_name || '逆行者AI'
  const subtitle = settings.site_subtitle || ''
  const mode = ['light', 'dark', 'auto'].includes(settings.theme_mode) ? settings.theme_mode : 'light'
  const accent = ['orange', 'blue', 'emerald', 'violet', 'rose'].includes(settings.accent_preset) ? settings.accent_preset : 'orange'
  const width = settings.layout_width === 'wide' ? 'wide' : 'standard'
  const logomark = (settings.logo_mark || '逆').slice(0, 2)
  const base = (settings.site_url || '').replace(/\/+$/, '')
  const canonical = base && seo?.path ? `${base}${seo.path}` : ''
  const desc = seo?.description || settings.seo_keywords || subtitle
  const ogImage = seo?.image || ''
  return (
    <html lang="zh-CN" data-theme={mode} data-theme-mode={mode} data-accent={accent} data-width={width}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title ? `${title} · ${siteName}` : `${siteName} · ${subtitle}`}</title>
        <meta name="description" content={desc} />
        {settings.seo_keywords ? <meta name="keywords" content={settings.seo_keywords} /> : null}
        <meta name="theme-color" content={mode === 'dark' ? '#0f0e0d' : '#faf8f4'} />
        {seo?.noindex ? <meta name="robots" content="noindex" /> : null}
        {canonical ? <link rel="canonical" href={canonical} /> : null}
        {canonical ? <meta property="og:url" content={canonical} /> : null}
        <meta property="og:site_name" content={siteName} />
        <meta property="og:title" content={title || siteName} />
        <meta property="og:description" content={desc} />
        <meta property="og:type" content={seo?.type || 'website'} />
        {ogImage ? <meta property="og:image" content={ogImage} /> : null}
        <meta name="twitter:card" content={ogImage ? 'summary_large_image' : 'summary'} />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="alternate" type="application/rss+xml" title={`${siteName} · RSS`} href="/rss.xml" />
        <link rel="preload" href="/fonts/bricolage-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="stylesheet" href="/style.css" />
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
      </head>
      <body>
        <a class="skip-link" href="#main">跳到正文</a>
        <header class="site-header">
          <div class="container header-inner">
            <a class="brand" href="/">
              <span class="brand-mark">{logomark}</span>
              <span class="brand-text">
                <strong>{siteName}</strong>
                <small>{subtitle}</small>
              </span>
            </a>
            <nav class="site-nav" aria-label="主导航">
              <a class={navClass(active, 'home')} href="/">首页</a>
              <a class={navClass(active, 'blog')} href="/blog">博客</a>
              <a class={navClass(active, 'shop')} href="/shop">积分商城</a>
              <a class={navClass(active, 'search')} href="/search">搜索</a>
              {user ? (
                <>
                  <a class={navClass(active, 'me')} href="/me">个人中心</a>
                  {user.role === 'admin' ? (
                    <a class={navClass(active, 'admin')} href="/admin">管理后台</a>
                  ) : null}
                  <form method="post" action="/logout" class="inline-form">
                    <button type="submit" class="link-btn">退出</button>
                  </form>
                </>
              ) : (
                <>
                  <a class={navClass(active, 'login')} href="/login">登录</a>
                  <a class="btn btn-sm" href="/register">注册</a>
                </>
              )}
              <button type="button" class="theme-toggle" data-theme-toggle aria-label="切换主题（浅色 / 深色 / 跟随系统）" title="切换主题：浅色 / 深色 / 跟随系统">
                <span class="tt tt-sun" aria-hidden="true">☀</span>
                <span class="tt tt-moon" aria-hidden="true">☾</span>
                <span class="tt tt-auto" aria-hidden="true">◐</span>
              </button>
            </nav>
          </div>
        </header>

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
            <div class="flash err" role="alert">{err}</div>
          </div>
        ) : null}

        <main id="main" class="container main">{children}</main>

        <footer class="site-footer">
          <div class="container footer-inner">
            <div class="footer-brand">
              <span class="brand-mark" aria-hidden="true">{logomark}</span>
              <div>
                <strong>{settings.footer_text || siteName}</strong>
                <p class="muted small">{settings.contact || subtitle}</p>
              </div>
            </div>
            <div class="footer-links">
              <a href="/blog">博客</a>
              <a href="/shop">积分商城</a>
              <a href="/me">个人中心</a>
              <a href="/search">搜索</a>
              <a href="/rss.xml">RSS</a>
              {settings.icp ? <span class="muted small">{settings.icp}</span> : null}
            </div>
          </div>
        </footer>
        <button type="button" class="to-top" data-to-top aria-label="回到顶部" title="回到顶部">↑</button>
        <script src="/app.js"></script>
      </body>
    </html>
  )
}

export function noticeFrom(query: (k: string) => string | undefined): { ok?: string; err?: string } {
  return { ok: query('ok') || undefined, err: query('err') || undefined }
}

export function withMsg(base: string, key: 'ok' | 'err', msg: string): string {
  return `${base}${base.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(msg)}`
}
