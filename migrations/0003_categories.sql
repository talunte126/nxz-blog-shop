-- 2026-12-22: 文章分类
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE posts ADD COLUMN category_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_posts_category ON posts(category_id, status, published_at);
