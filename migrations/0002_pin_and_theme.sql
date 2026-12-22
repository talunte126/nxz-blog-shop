-- 2026-12-22: 后台主题/站点配置增强 + 文章置顶
ALTER TABLE posts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_posts_pinned ON posts(pinned, status, published_at);
