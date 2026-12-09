'use strict';

/** 幂等创建测试用户：已存在则重置密码与额度，便于反复体验。 */
process.env.ADMIN_EMAILS = process.env.ADMIN_EMAILS || '3033147014@qq.com';

const crypto = require('crypto');
const { db, now } = require('../lib/db');
const account = require('../lib/account');

const EMAIL = process.env.TEST_USER_EMAIL || 'tester@example.com';
const PASSWORD = process.env.TEST_USER_PASSWORD || 'change-me-123456';
const CREDITS = Number(process.env.TEST_USER_CREDITS) || 500;

try {
  let user = db.prepare('SELECT * FROM users WHERE email = ?').get(EMAIL);
  if (!user) {
    user = account.register({ email: EMAIL, password: PASSWORD, nickname: '体验账号' });
    console.log('已创建测试账号:', user.id);
  } else {
    db.prepare('UPDATE users SET password_hash = ? WHERE email = ?')
      .run(account.hashPassword(PASSWORD), EMAIL);
    console.log('已重置测试账号密码:', user.id);
  }

  // 将额度调整到目标值，并记录账本
  const current = db.prepare('SELECT credits FROM users WHERE id = ?').get(user.id).credits;
  const delta = CREDITS - current;
  if (delta !== 0) {
    account.credit(user.id, delta, '测试账号额度配置', 'test-setup');
    console.log(`额度已调整 ${current} -> ${CREDITS}`);
  } else {
    console.log(`额度已是 ${CREDITS}`);
  }

  // 清除旧会话，避免遗留登录态
  account.purgeSessions(user.id);

  console.log(JSON.stringify({ email: EMAIL, password: PASSWORD, credits: CREDITS, id: user.id }, null, 2));
  console.log('TEST_USER_READY');
} catch (err) {
  console.error('TEST_USER_FAILED', err.stack || err.message);
  process.exit(1);
}
