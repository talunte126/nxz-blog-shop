-- 按订单号自动发货：记录订单交付邮件的发送状态，后台可见、可重试
ALTER TABLE orders ADD COLUMN mail_status TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN mail_sent_at TEXT;
ALTER TABLE orders ADD COLUMN mail_error TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN mail_attempts INTEGER NOT NULL DEFAULT 0;
