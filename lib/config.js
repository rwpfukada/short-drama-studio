'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENV_FILE = process.env.ENV_FILE || path.join(ROOT, '.env');

function loadEnvFile(file = ENV_FILE) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile();

function get(name, fallback = '') {
  return process.env[name] !== undefined ? process.env[name] : fallback;
}
function bool(name, fallback = false) {
  const v = get(name, '');
  if (v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}
function int(name, fallback = 0) {
  const v = Number(get(name, ''));
  return Number.isFinite(v) && v !== 0 ? v : fallback;
}

function readPem(name, pathName) {
  const inline = get(name, '').replace(/\\n/g, '\n').trim();
  if (inline) return inline;
  const file = get(pathName, '');
  if (!file) return '';
  const target = path.isAbsolute(file) ? file : path.join(ROOT, file);
  try { return fs.readFileSync(target, 'utf8'); } catch { return ''; }
}

const config = {
  port: int('PORT', 8787),
  host: get('HOST', '127.0.0.1'),
  publicOrigin: get('PUBLIC_ORIGIN', ''),
  sessionSecret: get('SESSION_SECRET', ''),
  initialCredits: int('INITIAL_CREDITS', 0),
  adminEmails: get('ADMIN_EMAILS', '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  pricePerCreditFen: int('PRICE_PER_CREDIT_FEN', 10),
  notifyUrl: get('WECHAT_PAY_NOTIFY_URL', ''),
  wechat: {
    appId: get('WECHAT_PAY_APPID', ''),
    mchId: get('WECHAT_PAY_MCHID', ''),
    serialNo: get('WECHAT_PAY_SERIAL_NO', ''),
    apiV3Key: get('WECHAT_PAY_APIV3_KEY', ''),
    privateKey: readPem('WECHAT_PAY_PRIVATE_KEY', 'WECHAT_PAY_PRIVATE_KEY_PATH'),
    platformCert: readPem('WECHAT_PAY_PLATFORM_CERT', 'WECHAT_PAY_PLATFORM_CERT_PATH'),
    platformPublicKey: readPem('WECHAT_PAY_PLATFORM_PUBLIC_KEY', 'WECHAT_PAY_PLATFORM_PUBLIC_KEY_PATH'),
    platformSerial: get('WECHAT_PAY_PLATFORM_SERIAL', ''),
  },
};

function wechatConfigured() {
  const w = config.wechat;
  return Boolean(w.appId && w.mchId && w.serialNo && w.apiV3Key && w.privateKey &&
    (w.platformCert || w.platformPublicKey) && config.notifyUrl);
}

module.exports = { config, get, bool, int, readPem, wechatConfigured, ROOT };
