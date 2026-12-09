'use strict';

/**
 * 正式账户与额度账本（SQLite 持久化）
 * - 注册/登录使用 scrypt 加盐哈希，会话令牌存库，cookie HttpOnly。
 * - 所有额度变动写入 credit_ledger，可审计；订单发货幂等。
 * - 没有任何模拟充值接口，真实额度只能由微信支付商户回调或管理员人工调整产生。
 */

const crypto = require('crypto');
const { db, now } = require('./db');
const { config } = require('./config');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    nickname: row.nickname,
    credits: row.credits,
    role: row.role,
    createdAt: row.created_at,
  };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const [saltHex, hashHex] = String(stored).split(':');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '')) && String(email).length <= 120;
}

function register({ email, password, nickname }) {
  const mail = String(email || '').trim().toLowerCase();
  if (!validateEmail(mail)) throw new Error('邮箱格式不正确');
  if (String(password || '').length < 8 || String(password).length > 128) throw new Error('密码长度需在 8–128 位之间');
  const name = String(nickname || '').trim().slice(0, 40) || mail.split('@')[0];
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(mail)) throw new Error('该邮箱已注册');
  const id = `u_${crypto.randomBytes(12).toString('hex')}`;
  const initial = Math.max(0, Number(config.initialCredits) || 0);
  const role = config.adminEmails.includes(mail) ? 'admin' : 'user';
  db.prepare('INSERT INTO users (id,email,password_hash,nickname,credits,role,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, mail, hashPassword(password), name, initial, role, now());
  if (initial > 0) addLedger(id, initial, '注册赠送额度', 'register');
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

function login({ email, password }) {
  const mail = String(email || '').trim().toLowerCase();
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(mail);
  if (!row || !verifyPassword(password, row.password_hash)) throw new Error('邮箱或密码错误');
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), row.id);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(row.id));
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token,user_id,expires_at,created_at) VALUES (?,?,?,?)')
    .run(token, userId, Date.now() + SESSION_TTL_MS, now());
  return token;
}

function sessionUser(token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > ?
  `).get(token, Date.now());
  return publicUser(row);
}

function deleteSession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

function purgeSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
}

function getUser(id) {
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

function listUsers() {
  return db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 200').all().map(publicUser);
}

function addLedger(userId, delta, reason, ref = null) {
  db.prepare('INSERT INTO credit_ledger (user_id,delta,reason,ref,created_at) VALUES (?,?,?,?,?)')
    .run(userId, delta, reason, ref, now());
}

function ledger(userId, limit = 100) {
  return db.prepare('SELECT * FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit);
}

function credit(userId, amount, reason, ref = null) {
  const value = Math.round(Number(amount));
  if (!Number.isFinite(value) || value === 0) throw new Error('额度变动必须是非零整数');
  db.exec('BEGIN');
  try {
    const user = db.prepare('SELECT credits FROM users WHERE id = ?').get(userId);
    if (!user) throw new Error('用户不存在');
    const next = user.credits + value;
    if (next < 0) throw new Error('额度不足');
    db.prepare('UPDATE users SET credits = ? WHERE id = ?').run(next, userId);
    addLedger(userId, value, reason, ref);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getUser(userId);
}

function canDeduct(userId, amount) {
  const user = getUser(userId);
  return Boolean(user && user.credits >= Math.max(0, Number(amount) || 0));
}

function deduct(userId, amount, reason) {
  const value = Math.max(0, Math.round(Number(amount)));
  if (!Number.isFinite(value)) throw new Error('扣费数值无效');
  try {
    return credit(userId, -value, reason, null);
  } catch (err) {
    if (String(err.message).includes('额度不足')) {
      const tooLow = new Error(`额度不足：需要 ${value}，当前 ${getUser(userId)?.credits || 0}`);
      tooLow.code = 'INSUFFICIENT_CREDITS';
      throw tooLow;
    }
    throw err;
  }
}

function refund(userId, amount, reason) {
  return credit(userId, Math.max(0, Math.round(Number(amount))), reason, null);
}

function estimateCost(shotCount, price = {}) {
  return Math.max(1, Math.round(
    shotCount * (Number(price.image) || 0) +
    shotCount * (Number(price.video) || 0) +
    (Number(price.compose) || 0)
  ));
}

/* --------------------------- 支付订单（供 wechatpay 调用） --------------------------- */

function createOrder({ userId, credits, amountFen, outTradeNo, codeUrl = '' }) {
  db.prepare(`INSERT INTO orders (out_trade_no,user_id,credits,amount_fen,status,code_url,created_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run(outTradeNo, userId, credits, amountFen, 'CREATED', codeUrl, now());
  return getOrder(outTradeNo);
}

function updateOrderCode(outTradeNo, codeUrl) {
  db.prepare('UPDATE orders SET code_url = ? WHERE out_trade_no = ?').run(codeUrl, outTradeNo);
  return getOrder(outTradeNo);
}

function getOrder(outTradeNo) {
  return db.prepare('SELECT * FROM orders WHERE out_trade_no = ?').get(outTradeNo) || null;
}

function listOrders(userId, limit = 50) {
  return db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit);
}

function allPendingOrders(limit = 100) {
  return db.prepare("SELECT * FROM orders WHERE status = 'CREATED' ORDER BY created_at DESC LIMIT ?").all(limit);
}

/** 幂等发货：只有 CREATED 订单会被置为 PAID 并加额度。 */
function markOrderPaid({ outTradeNo, transactionId, amountFen }) {
  db.exec('BEGIN');
  try {
    const order = db.prepare('SELECT * FROM orders WHERE out_trade_no = ?').get(outTradeNo);
    if (!order) throw new Error('订单不存在');
    if (order.status === 'PAID') { db.exec('COMMIT'); return { paid: false, order }; }
    if (order.status === 'CLOSED') throw new Error('订单已关闭');
    db.prepare("UPDATE orders SET status = 'PAID', transaction_id = ?, paid_at = ? WHERE out_trade_no = ?")
      .run(transactionId || '', now(), outTradeNo);
    db.prepare('UPDATE users SET credits = credits + ? WHERE id = ?').run(order.credits, order.user_id);
    addLedger(order.user_id, order.credits, '微信支付充值', outTradeNo);
    db.exec('COMMIT');
    return { paid: true, order: getOrder(outTradeNo) };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function closeOrder(outTradeNo) {
  db.prepare("UPDATE orders SET status = 'CLOSED' WHERE out_trade_no = ? AND status = 'CREATED'").run(outTradeNo);
  return getOrder(outTradeNo);
}

/* --------------------- 个人收款码 + 人工审核充值 --------------------- */

function manualOrderNo() {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  return `M${stamp}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function createManualOrder({ userId, credits, amountFen, note = '' }) {
  const tradeNo = manualOrderNo();
  db.prepare(`INSERT INTO orders (out_trade_no,user_id,credits,amount_fen,status,note,created_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run(tradeNo, userId, credits, amountFen, 'PENDING_MANUAL', String(note).slice(0, 300), now());
  return getOrder(tradeNo);
}

function submitManualProof({ outTradeNo, userId, proofPath, note }) {
  const order = getOrder(outTradeNo);
  if (!order || order.user_id !== userId) throw new Error('订单不存在');
  if (order.status !== 'PENDING_MANUAL') throw new Error('订单状态不允许提交凭证');
  db.prepare('UPDATE orders SET proof_path = ?, note = ?, status = ? WHERE out_trade_no = ?')
    .run(proofPath, String(note || '').slice(0, 300), 'UNDER_REVIEW', outTradeNo);
  return getOrder(outTradeNo);
}

function pendingManualOrders(limit = 100) {
  return db.prepare("SELECT * FROM orders WHERE status = 'UNDER_REVIEW' ORDER BY created_at ASC LIMIT ?").all(limit);
}

function reviewManualOrder({ outTradeNo, adminId, approve, rejectionReason = '' }) {
  db.exec('BEGIN');
  try {
    const order = getOrder(outTradeNo);
    if (!order) throw new Error('订单不存在');
    if (order.status !== 'UNDER_REVIEW') throw new Error('订单不在待审核状态');
    if (approve) {
      db.prepare("UPDATE orders SET status='PAID', reviewed_by=?, paid_at=? WHERE out_trade_no=?")
        .run(adminId, now(), outTradeNo);
      db.prepare('UPDATE users SET credits = credits + ? WHERE id = ?').run(order.credits, order.user_id);
      addLedger(order.user_id, order.credits, '人工审核充值到账', outTradeNo);
    } else {
      db.prepare("UPDATE orders SET status='REJECTED', reviewed_by=?, note=? WHERE out_trade_no=?")
        .run(adminId, `已拒绝：${String(rejectionReason).slice(0, 200)}`, outTradeNo);
    }
    db.exec('COMMIT');
    return getOrder(outTradeNo);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function saveRun({ id, userId, status, stage, mode, title, error, result }) {
  db.prepare(`INSERT INTO runs (id,user_id,status,stage,mode,title,error,result_json,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(id) DO UPDATE SET status=excluded.status, stage=excluded.stage,
              error=excluded.error, result_json=excluded.result_json, updated_at=excluded.updated_at`)
    .run(id, userId || null, status, stage || '', mode || '', title || '', error || null,
      result ? JSON.stringify(result) : null, now(), now());
}

module.exports = {
  register, login, createSession, sessionUser, deleteSession, purgeSessions,
  getUser, listUsers, ledger, credit, canDeduct, deduct, refund, estimateCost,
  createOrder, updateOrderCode, getOrder, listOrders, allPendingOrders,
  markOrderPaid, closeOrder, saveRun, hashPassword, verifyPassword,
  createManualOrder, submitManualProof, pendingManualOrders, reviewManualOrder,
};
