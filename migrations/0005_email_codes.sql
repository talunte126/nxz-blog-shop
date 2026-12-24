-- 2026-12-25: SMTP 发信通道 + 邮箱验证码（注册验证 / 登录二步验证 / 找回密码）
-- 验证码只保存 SHA-256 哈希，不落明文；attempts 记录错误次数（达到上限即作废需重发）。
CREATE TABLE IF NOT EXISTS email_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,                    -- register | login | reset
  user_id INTEGER,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_codes_email ON email_codes(email, purpose, id DESC);
