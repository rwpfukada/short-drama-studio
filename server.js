'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { config } = require('./lib/config');
const pipeline = require('./lib/pipeline');
const media = require('./lib/media');
const account = require('./lib/account');
const wechatpay = require('./lib/wechatpay');

const PORT = config.port;
const HOST = config.host;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const OUTPUT_DIR = path.join(ROOT, 'output');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.srt': 'application/x-subrip; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function json(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readRaw(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readBody(req, limit = 2 * 1024 * 1024) {
  const buf = await readRaw(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('请求体不是合法 JSON'); }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function currentUser(req) {
  return account.sessionUser(parseCookies(req).sid);
}

function requireUser(req, res) {
  const user = currentUser(req);
  if (!user) { json(res, 401, { error: '请先登录' }); return null; }
  return user;
}

function sessionCookie(token) {
  const secure = config.publicOrigin.startsWith('https://') ? ' Secure;' : '';
  return `sid=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600};${secure}`;
}

function checkOrigin(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  try {
    const u = new URL(origin);
    if (u.host === host) return true;
  } catch { /* 无效 Origin 直接拒绝 */ }
  json(res, 403, { error: '跨站请求被拒绝' });
  return false;
}

function serveFile(res, filePath, { download = false } = {}) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) { json(res, 404, { error: '文件不存在' }); return; }
  const stat = fs.statSync(filePath);
  const headers = {
    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache',
  };
  if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`;
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function safeResolve(base, relative) {
  const root = path.resolve(base);
  const target = path.resolve(base, `.${relative}`);
  if (!target.startsWith(root + path.sep) && target !== root) return null;
  return target;
}

function handleSse(req, res, url, user) {
  const id = url.searchParams.get('id');
  const run = pipeline.getRun(id);
  if (!run) { json(res, 404, { error: '任务不存在' }); return; }
  if (user && run.userId && run.userId !== user.id) { json(res, 403, { error: '无权访问该任务' }); return; }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  const send = (event) => { res.write(`event: ${event.level || 'log'}\n`); res.write(`data: ${JSON.stringify(event)}\n\n`); };
  run.events.forEach(send);
  const unsubscribe = pipeline.subscribe(id, send);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  const finish = () => { clearInterval(heartbeat); unsubscribe(); };
  req.on('close', finish);
  req.on('error', finish);
}

async function handleApi(req, res, url, user) {
  const { pathname, searchParams } = url;
  const method = req.method;

  if (pathname === '/api/health' && method === 'GET') {
    return json(res, 200, { ok: true, ffmpeg: media.ffmpegAvailable(), node: process.version, pay: wechatpay.status() });
  }

  if (pathname === '/api/pay/notify' && method === 'POST') {
    try {
      const raw = (await readRaw(req)).toString('utf8');
      const result = wechatpay.handleNotify({ headers: req.headers, rawBody: raw });
      return json(res, 200, { code: 'SUCCESS', message: '成功', ...result });
    } catch (err) {
      return json(res, 400, { code: 'FAIL', message: String(err.message || err).slice(0, 200) });
    }
  }

  if (pathname === '/api/auth/register' && method === 'POST') {
    const body = await readBody(req);
    const newUser = account.register(body);
    const token = account.createSession(newUser.id);
    return json(res, 200, { user: newUser }, { 'Set-Cookie': sessionCookie(token) });
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readBody(req);
    const logged = account.login(body);
    const token = account.createSession(logged.id);
    return json(res, 200, { user: logged }, { 'Set-Cookie': sessionCookie(token) });
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    account.deleteSession(parseCookies(req).sid);
    return json(res, 200, { ok: true }, {
      'Set-Cookie': 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    });
  }
  if (pathname === '/api/auth/me' && method === 'GET') {
    return json(res, 200, { user });
  }
  if (pathname === '/api/pay/status' && method === 'GET') {
    return json(res, 200, wechatpay.status());
  }

  if (!user) return json(res, 401, { error: '请先登录' });

  if (pathname === '/api/account/ledger' && method === 'GET') {
    return json(res, 200, account.ledger(user.id, Number(searchParams.get('limit')) || 100));
  }
  if (pathname === '/api/account/orders' && method === 'GET') {
    return json(res, 200, account.listOrders(user.id, Number(searchParams.get('limit')) || 50));
  }

  /* 个人收款码人工审核充值（真实转账，非自动到账） */
  if (pathname === '/api/pay/manual/create' && method === 'POST') {
    const body = await readBody(req);
    const credits = Math.round(Number(body.credits));
    if (!Number.isFinite(credits) || credits < 1 || credits > 100000) return json(res, 400, { error: '充值额度必须在 1–100000 之间' });
    const amountFen = credits * Math.max(1, Number(config.pricePerCreditFen) || 10);
    const order = account.createManualOrder({ userId: user.id, credits, amountFen, note: body.note });
    return json(res, 200, {
      outTradeNo: order.out_trade_no, credits: order.credits, amountFen: order.amount_fen,
      status: order.status, qrUrl: '/assets/payment-qr.jpg',
    });
  }
  if (pathname === '/api/pay/manual/proof' && method === 'POST') {
    const body = await readBody(req, 8 * 1024 * 1024);
    const match = String(body.imageBase64 || '').match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/s);
    if (!match) return json(res, 400, { error: '请上传 PNG/JPG/WEBP 格式的付款凭证' });
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 5 * 1024 * 1024) return json(res, 400, { error: '付款凭证不能超过 5MB' });
    const dir = path.join(ROOT, '.data', 'proofs');
    fs.mkdirSync(dir, { recursive: true });
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const file = path.join(dir, `${path.basename(String(body.outTradeNo || ''))}.${ext}`);
    fs.writeFileSync(file, buf);
    const order = account.submitManualProof({
      outTradeNo: body.outTradeNo, userId: user.id,
      proofPath: path.relative(ROOT, file), note: body.note,
    });
    return json(res, 200, { ok: true, status: order.status });
  }

  if (pathname.startsWith('/api/admin/') && user.role !== 'admin') {
    return json(res, 403, { error: '需要管理员权限' });
  }
  if (pathname === '/api/admin/manual-orders' && method === 'GET') {
    return json(res, 200, account.pendingManualOrders());
  }
  if (pathname === '/api/admin/proof/' && method === 'GET') {
    const name = path.basename(searchParams.get('file') || '');
    const file = path.join(ROOT, '.data', 'proofs', name);
    if (!fs.existsSync(file)) return json(res, 404, { error: '凭证不存在' });
    return serveFile(res, file);
  }
  if (pathname === '/api/admin/manual-review' && method === 'POST') {
    const body = await readBody(req);
    const order = account.reviewManualOrder({
      outTradeNo: body.outTradeNo, adminId: user.id,
      approve: Boolean(body.approve), rejectionReason: body.reason,
    });
    return json(res, 200, { ok: true, status: order.status, credits: order.credits });
  }

  if (pathname === '/api/pay/native' && method === 'POST') {
    const body = await readBody(req);
    const order = await wechatpay.createNativeOrder({ userId: user.id, credits: body.credits });
    return json(res, 200, {
      outTradeNo: order.out_trade_no, credits: order.credits, amountFen: order.amount_fen,
      qrDataUrl: order.qrDataUrl, status: order.status,
    });
  }
  if (pathname.startsWith('/api/pay/order/') && method === 'GET') {
    const tradeNo = pathname.split('/')[4];
    const order = account.getOrder(tradeNo);
    if (!order || order.user_id !== user.id) return json(res, 404, { error: '订单不存在' });
    if (order.status === 'CREATED' && wechatpay.status().configured) {
      try {
        const live = await wechatpay.queryOrder(tradeNo);
        return json(res, 200, { ...account.getOrder(tradeNo), live });
      } catch (err) {
        return json(res, 200, { ...order, queryError: err.message });
      }
    }
    return json(res, 200, order);
  }

  if (pathname === '/api/run' && method === 'POST') {
    const body = await readBody(req);
    body.userId = user.id;
    const run = await pipeline.start(body);
    if (run.userId !== user.id) return json(res, 403, { error: '无权访问该任务' });
    return json(res, 200, run);
  }
  if (pathname.startsWith('/api/runs/') && method === 'GET') {
    const id = pathname.split('/')[3];
    const run = pipeline.getRun(id);
    if (!run) return json(res, 404, { error: '任务不存在' });
    if (run.userId && run.userId !== user.id) return json(res, 403, { error: '无权访问该任务' });
    if (pathname.endsWith('/events')) {
      const after = Number(searchParams.get('after') || 0);
      return json(res, 200, { status: run.status, stage: run.stage, events: run.events.slice(after), result: run.result, error: run.error });
    }
    return json(res, 200, run);
  }
  if (pathname === '/api/events' && method === 'GET') {
    return handleSse(req, res, url, user);
  }

  return json(res, 404, { error: '未知接口' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname.startsWith('/api/')) {
      if (['POST', 'PUT', 'DELETE'].includes(req.method) && !checkOrigin(req, res)) return;
      return await handleApi(req, res, url, currentUser(req));
    }

    if (pathname.startsWith('/media/')) {
      const target = safeResolve(OUTPUT_DIR, `/${pathname.slice('/media/'.length)}`);
      if (!target) return json(res, 403, { error: '路径不合法' });
      return serveFile(res, target, { download: url.searchParams.get('download') === '1' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: '不支持的方法' });
    const target = safeResolve(PUBLIC_DIR, pathname === '/' ? '/index.html' : pathname);
    if (!target) return json(res, 403, { error: '路径不合法' });
    return serveFile(res, target);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: err.message || '服务内部错误' });
    else res.end();
  }
});

account.purgeSessions();
server.listen(PORT, HOST, () => {
  console.log(`短剧工坊已启动：http://${HOST}:${PORT}`);
  console.log(`ffmpeg：${media.ffmpegAvailable() ? '可用' : '未找到（无法合成正片）'}`);
  console.log(`微信支付：${wechatpay.status().configured ? '已配置' : '未配置（充值不可用，不会模拟成功）'}`);
});
