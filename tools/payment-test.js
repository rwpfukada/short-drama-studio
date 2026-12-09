'use strict';

/** 本地正式逻辑验证：用临时 RSA 密钥验证签名、回调解密、幂等发货与人工审核流程。 */

const crypto = require('crypto');

const merchant = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const platform = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (key) => key.export({ type: 'pkcs8', format: 'pem' }).toString();
const pub = (key) => key.export({ type: 'spki', format: 'pem' }).toString();
const apiV3Key = 'test-api-v3-key-32-bytes-long!!!';

process.env.WECHAT_PAY_APPID = 'wx-test-appid';
process.env.WECHAT_PAY_MCHID = '1234567890';
process.env.WECHAT_PAY_SERIAL_NO = 'MERCHANT-SERIAL';
process.env.WECHAT_PAY_PRIVATE_KEY = pem(merchant.privateKey);
process.env.WECHAT_PAY_APIV3_KEY = apiV3Key;
process.env.WECHAT_PAY_PLATFORM_PUBLIC_KEY = pub(platform.publicKey);
process.env.WECHAT_PAY_PLATFORM_SERIAL = 'PLATFORM-SERIAL';
process.env.WECHAT_PAY_NOTIFY_URL = 'https://example.com/api/pay/notify';
const adminEmail = `admin-${Date.now()}@example.com`;
process.env.ADMIN_EMAILS = adminEmail;
process.env.PRICE_PER_CREDIT_FEN = '10';

const wechatpay = require('../lib/wechatpay');
const account = require('../lib/account');

function encryptResource(obj, nonce) {
  const aad = Buffer.from('transaction', 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    algorithm: 'AEAD_AES_256_GCM',
    associated_data: aad.toString('utf8'),
    nonce,
    ciphertext: Buffer.concat([data, tag]).toString('base64'),
  };
}

function signedNotify(payload) {
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'abcdef0123456789';
  const signature = crypto.createSign('RSA-SHA256')
    .update(`${timestamp}\n${nonce}\n${rawBody}\n`)
    .sign(platform.privateKey, 'base64');
  return {
    headers: {
      'Wechatpay-Signature': signature,
      'Wechatpay-Timestamp': timestamp,
      'Wechatpay-Nonce': nonce,
      'Wechatpay-Serial': 'PLATFORM-SERIAL',
    },
    rawBody,
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

(async () => {
  // 1. 商户请求签名可验
  const method = 'POST';
  const urlPath = '/v3/pay/transactions/native';
  const body = '{"test":1}';
  const auth = wechatpay.authorization(method, urlPath, body);
  const signature = /signature="([^"]+)"/.exec(auth)[1];
  const nonce = /nonce_str="([^"]+)"/.exec(auth)[1];
  const timestamp = /timestamp="([^"]+)"/.exec(auth)[1];
  assert(crypto.createVerify('RSA-SHA256')
    .update(wechatpay.signString(method, urlPath, timestamp, nonce, body))
    .verify(merchant.publicKey, Buffer.from(signature, 'base64')), '商户请求签名验证失败');

  // 2. 回调验签 + 解密 + 幂等发货
  const stamp = Date.now().toString().slice(-8);
  const userEmail = `buyer-${stamp}@example.com`;
  const user = account.register({ email: userEmail, password: 'password123', nickname: '测试买家' });
  const tradeNo = `TEST${stamp}`;
  account.createOrder({ userId: user.id, credits: 100, amountFen: 1000, outTradeNo: tradeNo });
  const resource = encryptResource({
    out_trade_no: tradeNo,
    transaction_id: `TX${stamp}`,
    trade_state: 'SUCCESS',
    amount: { total: 1000, currency: 'CNY' },
  }, '1234567890abcdef');
  const first = signedNotify({ resource });
  const result = wechatpay.handleNotify(first);
  assert(result.paid === true, '首次回调未发货');
  assert(account.getUser(user.id).credits === 100, '额度未到账');
  const second = signedNotify({ resource });
  wechatpay.handleNotify(second);
  assert(account.getUser(user.id).credits === 100, '重复回调被重复发货');

  // 3. 个人收款码人工审核流程
  const manualUser = account.register({ email: `manual-${stamp}@example.com`, password: 'password123', nickname: '人工充值' });
  const order = account.createManualOrder({ userId: manualUser.id, credits: 50, amountFen: 500 });
  account.submitManualProof({ outTradeNo: order.out_trade_no, userId: manualUser.id, proofPath: '.data/proofs/test.png', note: '已转账' });
  assert(account.pendingManualOrders().some((o) => o.out_trade_no === order.out_trade_no), '订单未进入待审核');
  const admin = account.register({ email: adminEmail, password: 'password123', nickname: '管理员' });
  assert(admin.role === 'admin', '管理员角色未生效');
  account.reviewManualOrder({ outTradeNo: order.out_trade_no, adminId: admin.id, approve: true });
  assert(account.getUser(manualUser.id).credits === 50, '人工审核未到账');

  console.log('PAYMENT_TEST_OK', JSON.stringify({
    signature: 'verified', callback: 'verified', idempotent: true, manualReview: 'verified',
  }));
})().catch((err) => { console.error('PAYMENT_TEST_FAILED', err.stack || err.message); process.exit(1); });
