'use strict';

/**
 * 微信支付 V3（Native 扫码支付）正式接口
 * 依赖商户凭证：APPID、商户号、商户证书序列号、商户私钥、APIv3 密钥、平台证书、支付回调地址。
 * 全部从环境变量 / .env 读取，代码里没有硬编码密钥。
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { config, wechatConfigured } = require('./config');
const account = require('./account');

const API_BASE = 'https://api.mch.weixin.qq.com';

function assertConfigured() {
  if (!wechatConfigured()) {
    const err = new Error(
      '微信支付未配置：请设置 WECHAT_PAY_APPID / WECHAT_PAY_MCHID / WECHAT_PAY_SERIAL_NO / ' +
      'WECHAT_PAY_PRIVATE_KEY(或 _PATH) / WECHAT_PAY_APIV3_KEY / WECHAT_PAY_PLATFORM_CERT(或 _PATH) / WECHAT_PAY_NOTIFY_URL'
    );
    err.code = 'PAYMENT_NOT_CONFIGURED';
    throw err;
  }
}

function nonce() { return crypto.randomBytes(16).toString('hex'); }

function signString(method, urlPath, timestamp, nonceStr, body) {
  return `${method}\n${urlPath}\n${timestamp}\n${nonceStr}\n${body}\n`;
}

function authorization(method, urlPath, body) {
  const w = config.wechat;
  const ts = String(Math.floor(Date.now() / 1000));
  const n = nonce();
  const signature = crypto.createSign('RSA-SHA256')
    .update(signString(method, urlPath, ts, n, body))
    .sign(w.privateKey, 'base64');
  return 'WECHATPAY2-SHA256-RSA2048 ' +
    `mchid="${w.mchId}",nonce_str="${n}",signature="${signature}",timestamp="${ts}",serial_no="${w.serialNo}"`;
}

async function request(method, urlPath, body = '') {
  assertConfigured();
  const res = await fetch(`${API_BASE}${urlPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: authorization(method, urlPath, body),
      'User-Agent': 'short-drama-studio/1.0',
    },
    body: method === 'GET' ? undefined : body,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 1000) }; }
  if (!res.ok) {
    const err = new Error(`微信支付接口错误 ${res.status}：${JSON.stringify(data).slice(0, 800)}`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

function outTradeNo() {
  const d = new Date();
  const stamp = [
    d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'),
    String(d.getHours()).padStart(2, '0'), String(d.getMinutes()).padStart(2, '0'), String(d.getSeconds()).padStart(2, '0'),
  ].join('');
  return `SD${stamp}${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

async function createNativeOrder({ userId, credits, description = '短剧工坊额度充值' }) {
  assertConfigured();
  const value = Math.round(Number(credits));
  if (!Number.isFinite(value) || value < 1 || value > 100000) throw new Error('充值额度必须在 1–100000 之间');
  const amountFen = value * Math.max(1, Number(config.pricePerCreditFen) || 10);
  const tradeNo = outTradeNo();
  const body = JSON.stringify({
    appid: config.wechat.appId,
    mchid: config.wechat.mchId,
    description: String(description).slice(0, 120),
    out_trade_no: tradeNo,
    notify_url: config.notifyUrl,
    amount: { total: amountFen, currency: 'CNY' },
  });
  const order = account.createOrder({ userId, credits: value, amountFen, outTradeNo: tradeNo });

  try {
    const data = await request('POST', '/v3/pay/transactions/native', body);
    if (!data.code_url) throw new Error(`微信支付未返回二维码：${JSON.stringify(data).slice(0, 300)}`);
    account.updateOrderCode(outTradeNo, data.code_url);
    const qrDataUrl = await QRCode.toDataURL(data.code_url, {
      width: 360, margin: 1, errorCorrectionLevel: 'M',
    });
    return { ...account.getOrder(outTradeNo), qrDataUrl };
  } catch (err) {
    account.closeOrder(outTradeNo);
    throw err;
  }
}

function platformPublicKey() {
  if (config.wechat.platformPublicKey) return crypto.createPublicKey(config.wechat.platformPublicKey);
  return new crypto.X509Certificate(config.wechat.platformCert).publicKey;
}

function platformSerial() {
  if (config.wechat.platformSerial) return config.wechat.platformSerial.replace(/^0+/, '').toUpperCase();
  return new crypto.X509Certificate(config.wechat.platformCert).serialNumber.replace(/^0+/, '').toUpperCase();
}

function decryptResource(resource) {
  if (!resource || resource.algorithm !== 'AEAD_AES_256_GCM') throw new Error('不支持的回调加密算法');
  const key = Buffer.from(config.wechat.apiV3Key, 'utf8');
  const nonceBuf = Buffer.from(resource.nonce, 'utf8');
  const aad = Buffer.from(resource.associated_data || '', 'utf8');
  const raw = Buffer.from(resource.ciphertext, 'base64');
  if (raw.length < 16) throw new Error('回调密文长度不合法');
  const tag = raw.subarray(raw.length - 16);
  const data = raw.subarray(0, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonceBuf);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
}

/** 处理微信支付回调：验签 → 解密 → 校验金额 → 幂等发货。 */
function handleNotify({ headers = {}, rawBody = '' }) {
  assertConfigured();
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  const signature = h['wechatpay-signature'];
  const timestamp = h['wechatpay-timestamp'];
  const nonceStr = h['wechatpay-nonce'];
  const serial = h['wechatpay-serial'];
  if (!signature || !timestamp || !nonceStr || !rawBody) throw new Error('回调头缺失');
  if (serial && serial.toUpperCase() !== platformSerial().toUpperCase()) {
    throw new Error('回调平台证书序列号不匹配');
  }

  const message = `${timestamp}\n${nonceStr}\n${rawBody}\n`;
  const verified = crypto.createVerify('RSA-SHA256')
    .update(message)
    .verify(platformPublicKey(), Buffer.from(signature, 'base64'));
  if (!verified) throw new Error('回调签名验证失败');

  const payload = JSON.parse(rawBody);
  const decrypted = decryptResource(payload.resource);
  const tradeNo = decrypted.out_trade_no;
  const order = account.getOrder(tradeNo);
  if (!order) throw new Error(`回调订单不存在：${tradeNo}`);

  const total = Number(decrypted.amount?.total);
  if (total !== Number(order.amount_fen)) throw new Error('回调金额与订单金额不一致');
  if (decrypted.trade_state !== 'SUCCESS') return { ignored: true, tradeState: decrypted.trade_state };

  const result = account.markOrderPaid({
    outTradeNo: tradeNo,
    transactionId: decrypted.transaction_id || '',
    amountFen: total,
  });
  return { paid: result.paid, order: result.order, transactionId: decrypted.transaction_id };
}

/** 主动查询订单状态，用于前端轮询补偿回调丢失。 */
async function queryOrder(outTradeNo) {
  assertConfigured();
  const urlPath = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(config.wechat.mchId)}`;
  const data = await request('GET', urlPath, '');
  if (data.trade_state === 'SUCCESS') {
    const order = account.getOrder(outTradeNo);
    if (order && order.status === 'CREATED') {
      account.markOrderPaid({
        outTradeNo,
        transactionId: data.transaction_id || '',
        amountFen: Number(data.amount?.total),
      });
    }
  }
  return {
    outTradeNo,
    tradeState: data.trade_state,
    transactionId: data.transaction_id || '',
    paid: Boolean(account.getOrder(outTradeNo)?.status === 'PAID'),
  };
}

function status() {
  return {
    configured: wechatConfigured(),
    mchId: config.wechat.mchId ? `${config.wechat.mchId.slice(0, 4)}***` : '',
    notifyUrlSet: Boolean(config.notifyUrl),
    pricePerCreditFen: Math.max(1, Number(config.pricePerCreditFen) || 10),
  };
}

module.exports = {
  assertConfigured, createNativeOrder, handleNotify, queryOrder, status,
  signString, authorization, decryptResource, platformSerial,
};
