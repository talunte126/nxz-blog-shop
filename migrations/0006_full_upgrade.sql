-- 2026-12 全面补齐：用户状态/头像、评论回复、退订令牌、301 重定向、
-- 商品分类、文章点赞收藏、访问统计（PV/UV）

-- 用户：封禁状态（active | banned）与头像
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '';

-- 评论：回复关系（仅一层楼中楼）、审核/回复通知标记
ALTER TABLE comments ADD COLUMN parent_id INTEGER;
ALTER TABLE comments ADD COLUMN notified_at TEXT;

-- 到货提醒：退订令牌
ALTER TABLE stock_alerts ADD COLUMN unsub_token TEXT NOT NULL DEFAULT '';

-- 301 重定向（改 slug 后旧链接自动跳转新地址）
CREATE TABLE IF NOT EXISTS redirects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_path TEXT NOT NULL UNIQUE,
  to_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 商品分类（受管分类，前台按名称筛选；products.category 仍存名称）
CREATE TABLE IF NOT EXISTS product_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 文章点赞 / 收藏
CREATE TABLE IF NOT EXISTS post_likes (
  user_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, post_id)
);
CREATE TABLE IF NOT EXISTS post_favs (
  user_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_post_favs_user ON post_favs(user_id, created_at);

-- 访问统计：按天 + 路径的 PV，按天去重的访客指纹（UV）
CREATE TABLE IF NOT EXISTS page_views (
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, path)
);
CREATE TABLE IF NOT EXISTS daily_visitors (
  day TEXT NOT NULL,
  vhash TEXT NOT NULL,
  PRIMARY KEY (day, vhash)
);
