'use strict';

const $ = (id) => document.getElementById(id);
const LS_SETTINGS = 'shortDramaStudio.settings.v1';
const LS_KEYS = 'shortDramaStudio.keys.v1';

let currentSource = null;
let currentRunId = null;
let pollTimer = null;
let lastEventIndex = 0;

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}

function saveJson(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

function sampleNovel() {
  return `雨夜，林晚抱着发烧的孩子冲进急诊走廊。三年前，她被豪门夫家赶出家门，理由是“生不出儿子”。如今孩子高烧不退，她身上只剩皱巴巴的二十块钱。\n\n抢救室的灯亮了一夜。凌晨三点，门开了，医生摘下口罩：“病人情况稳定，但需要进行骨髓配型。”林晚怔住，她只知道孩子的父亲是三年前那个雨夜的男人，却连他的名字都不知道。\n\n就在她准备签放弃治疗同意书时，走廊尽头传来皮鞋声。男人西装笔挺，眉眼冷峻，手里拿着一份亲子鉴定报告：“孩子是我的。治疗费，我出。”\n\n林晚抬头，眼泪终于掉下来：“你凭什么现在才出现？”\n\n他把报告撕碎，声音低沉：“因为我刚知道，我还有一个儿子。”`;
}

function initForm() {
  const settings = readJson(LS_SETTINGS, {});
  const keys = readJson(LS_KEYS, {});
  const put = (id, value) => { if (value !== undefined && value !== null && $(id)) $(id).value = value; };

  put('style', settings.style);
  put('shotCount', settings.shotCount);
  put('aspect', settings.aspect);
  put('videoDuration', settings.videoDuration);

  const llm = settings.llm || {};
  put('llmProvider', llm.provider); put('llmBase', llm.baseUrl); put('llmModel', llm.model);
  const image = settings.image || {};
  put('imageProvider', image.provider); put('imageBase', image.baseUrl); put('imageModel', image.model);
  const video = settings.video || {};
  put('videoProvider', video.provider); put('videoBase', video.baseUrl); put('videoModel', video.model);
  put('videoResolution', video.resolution); put('videoAudio', video.audio);
  put('imageConcurrency', settings.concurrency?.image);
  put('videoConcurrency', settings.concurrency?.video);
  put('billingEnabled', settings.billing?.enabled);

  const price = settings.billing?.price || {};
  put('priceImage', price.image); put('priceVideo', price.video); put('priceCompose', price.compose);

  put('llmKey', keys.llm); put('imageKey', keys.image); put('videoKey', keys.video);
  if (keys.llm) $('llmKey').type = 'password';
}

function collectSettings() {
  return {
    style: $('style').value.trim() || '电影感、写实、精致光影',
    shotCount: Number($('shotCount').value) || 12,
    aspect: $('aspect').value,
    videoDuration: Number($('videoDuration').value) || 5,
    customInstruction: $('customInstruction').value.trim(),
    llm: {
      provider: $('llmProvider').value,
      baseUrl: $('llmBase').value.trim(),
      model: $('llmModel').value.trim(),
    },
    image: {
      provider: $('imageProvider').value,
      baseUrl: $('imageBase').value.trim(),
      model: $('imageModel').value.trim(),
    },
    video: {
      provider: $('videoProvider').value,
      baseUrl: $('videoBase').value.trim(),
      model: $('videoModel').value.trim(),
      resolution: $('videoResolution').value,
      audio: $('videoAudio').value,
      duration: Number($('videoDuration').value) || 5,
      ratio: 'adaptive',
    },
    concurrency: {
      image: Number($('imageConcurrency').value) || 2,
      video: Number($('videoConcurrency').value) || 2,
    },
    billing: {
      enabled: $('billingEnabled').checked,
      price: {
        image: Number($('priceImage').value) || 0,
        video: Number($('priceVideo').value) || 0,
        compose: Number($('priceCompose').value) || 0,
      },
    },
  };
}

function collectKeys() {
  return {
    llm: $('llmKey').value.trim(),
    image: $('imageKey').value.trim(),
    video: $('videoKey').value.trim(),
  };
}

function saveSettings() {
  saveJson(LS_SETTINGS, collectSettings());
  saveJson(LS_KEYS, collectKeys());
  closeModal('settingsModal');
  toast('设置已保存到本机浏览器');
}

function closeModal(id) { $(id).classList.add('hidden'); }
function openModal(id) { $(id).classList.remove('hidden'); }

function resetRunUi() {
  $('logBox').innerHTML = '<div class="log-empty">运行已开始，正在连接流水线…</div>';
  $('progressFill').style.width = '0%';
  $('resultCard').classList.add('hidden');
  $('boardCard').classList.add('hidden');
  $('finalVideo').removeAttribute('src');
  document.querySelectorAll('.stage').forEach((el) => el.classList.remove('active', 'done'));
  lastEventIndex = 0;
}

function setBusy(busy) {
  $('btnRun').disabled = busy;
  $('btnStoryboard').disabled = busy;
  $('btnRun').textContent = busy ? '生成中…' : '一键生成正片';
}

function appendLog(event) {
  const empty = $('logBox').querySelector('.log-empty');
  if (empty) empty.remove();
  const line = document.createElement('div');
  line.className = `log-line ${event.level || 'info'}`;
  const time = document.createElement('time');
  time.textContent = (event.ts || '').slice(11, 19) || '--:--:--';
  const msg = document.createElement('span');
  msg.textContent = event.message || '';
  line.append(time, msg);
  $('logBox').appendChild(line);
  $('logBox').scrollTop = $('logBox').scrollHeight;
}

function updateStages(stage, level) {
  const order = ['script', 'image', 'video', 'compose', 'done'];
  const idx = order.indexOf(stage);
  if (idx < 0) return;
  document.querySelectorAll('.stage').forEach((el, i) => {
    el.classList.toggle('active', i === idx && level !== 'success');
    if (i < idx) el.classList.add('done');
    if (level === 'success' && i === idx) { el.classList.remove('active'); el.classList.add('done'); }
  });
}

function renderStoryboard(board) {
  $('boardMeta').textContent = `${board.shots.length} 镜 · ${board.title || '未命名短剧'}`;
  const container = $('shots');
  container.innerHTML = '';
  board.shots.forEach((shot, index) => {
    const card = document.createElement('div');
    card.className = 'shot-card';
    card.dataset.index = String(index);

    const mediaEl = document.createElement(shot.videoUrl ? 'video' : 'img');
    mediaEl.controls = Boolean(shot.videoUrl);
    if (shot.imageUrl) mediaEl.src = shot.imageUrl;
    else {
      const placeholder = document.createElement('div');
      placeholder.style.cssText = 'aspect-ratio:9/16;display:grid;place-items:center;color:#a3a9b8;background:#f3f4f7;font-size:12px';
      placeholder.textContent = `镜头 ${shot.id} · 等待图片`;
      card.appendChild(placeholder);
    }
    if (mediaEl.tagName === 'IMG' || mediaEl.tagName === 'VIDEO') card.appendChild(mediaEl);

    const body = document.createElement('div');
    body.className = 'shot-body';
    const title = document.createElement('div');
    title.className = 'shot-title';
    title.textContent = `${shot.id}. ${shot.scene || '场景'} · ${shot.shotType || ''}`;
    body.appendChild(title);
    const fields = [
      ['画面', shot.description], ['对白', shot.dialogue], ['旁白', shot.narration],
      ['图片提示词', shot.imagePrompt], ['视频提示词', shot.videoPrompt],
    ];
    fields.forEach(([label, value]) => {
      if (!value) return;
      const p = document.createElement('p');
      const strong = document.createElement('b');
      strong.textContent = `${label}：`;
      p.append(strong, document.createTextNode(value));
      if (label.includes('提示词')) p.className = 'prompt-line';
      body.appendChild(p);
    });
    card.appendChild(body);
    container.appendChild(card);
  });
  $('boardCard').classList.remove('hidden');
}

function applyShotUpdate(data) {
  const card = document.querySelector(`.shot-card[data-index="${data.index}"]`);
  if (!card) return;
  const url = data.imageUrl || data.videoUrl;
  if (!url) return;
  let el = card.querySelector('img') || card.querySelector('video');
  if (!el) {
    const placeholder = card.querySelector('div');
    if (placeholder) placeholder.remove();
    el = document.createElement(data.videoUrl ? 'video' : 'img');
    if (data.videoUrl) el.controls = true;
    card.insertBefore(el, card.firstChild);
  }
  if (data.videoUrl && el.tagName !== 'VIDEO') {
    const video = document.createElement('video');
    video.controls = true;
    video.src = url;
    el.replaceWith(video);
  } else {
    el.src = url;
  }
}

function showResult(result) {
  if (!result || !result.files) return;
  $('resultTitle').textContent = result.title || '成片';
  $('finalVideo').src = result.files.finalVideo;
  $('downloadVideo').href = `${result.files.finalVideo}?download=1`;
  $('downloadSrt').href = `${result.files.subtitles}?download=1`;
  $('downloadStoryboard').href = `${result.files.storyboard}?download=1`;
  $('resultCard').classList.remove('hidden');
}

function handleEvent(event) {
  appendLog(event);
  if (typeof event.progress === 'number') $('progressFill').style.width = `${event.progress}%`;
  if (event.stage) updateStages(event.stage, event.level);
  if (event.level === 'data' && event.message === 'storyboard') renderStoryboard(event.data);
  if (event.level === 'shot') applyShotUpdate(event.data);
  if (event.level === 'error') {
    toast(`任务失败：${event.message.slice(0, 100)}`);
    finishRun();
  }
  if (event.stage === 'done' && event.level === 'success') {
    toast('流水线完成！');
    fetch(`/api/runs/${currentRunId}`).then((r) => r.json()).then((run) => showResult(run.result));
    finishRun();
  }
}

function finishRun() {
  setBusy(false);
  if (currentSource) { currentSource.close(); currentSource = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function startPolling() {
  pollTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/runs/${currentRunId}/events?after=${lastEventIndex}`);
      const data = await res.json();
      (data.events || []).forEach((e) => { lastEventIndex += 1; handleEvent(e); });
    } catch { /* 网络波动时等待下一轮 */ }
  }, 1500);
}

async function startRun(mode) {
  const novel = $('novel').value.trim();
  if (novel.length < 20) { toast('请先输入至少 20 个字的小说正文'); return; }
  const keys = collectKeys();
  const effectiveImageKey = keys.image || keys.llm;
  const effectiveVideoKey = keys.video || keys.llm;
  if (!keys.llm || (mode === 'full' && (!effectiveImageKey || !effectiveVideoKey))) {
    toast('请先在“API 密钥设置”里填写 API Key（可只填一个，三个环节共用）');
    openModal('settingsModal');
    return;
  }

  resetRunUi();
  setBusy(true);
  const payload = {
    novel, mode, settings: collectSettings(), keys,
  };
  try {
    const res = await fetch('/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const run = await res.json();
    if (!res.ok) throw new Error(run.error || '启动失败');
    currentRunId = run.id;
    $('runId').textContent = run.id;

    if (typeof EventSource === 'undefined') {
      startPolling();
      return;
    }
    const source = new EventSource(`/api/events?id=${encodeURIComponent(run.id)}`);
    currentSource = source;
    ['info', 'success', 'warn', 'error', 'data', 'shot'].forEach((type) => {
      source.addEventListener(type, (e) => {
        try { handleEvent(JSON.parse(e.data)); } catch { /* 忽略坏数据 */ }
      });
    });
    source.onerror = () => {
      source.close();
      currentSource = null;
      startPolling();
    };
  } catch (err) {
    setBusy(false);
    toast(err.message);
  }
}

async function checkHealth() {
  try {
    const data = await fetch('/api/health').then((r) => r.json());
    const badge = $('ffmpegBadge');
    badge.textContent = data.ffmpeg ? 'ffmpeg 就绪' : 'ffmpeg 缺失';
    badge.className = `badge ${data.ffmpeg ? 'badge-ok' : 'badge-err'}`;
  } catch {
    $('ffmpegBadge').textContent = '服务未连接';
    $('ffmpegBadge').className = 'badge badge-err';
  }
}

let payConfig = null;
let orderTimer = null;
let activeOrder = null;

async function apiPost(url, body) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '请求失败');
  return data;
}

function showAuthTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('loginForm').classList.toggle('hidden', name !== 'login');
  $('registerForm').classList.toggle('hidden', name !== 'register');
}

function renderMiniList(el, rows, render) {
  el.innerHTML = '';
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'mini-empty';
    empty.textContent = '暂无记录';
    el.appendChild(empty);
    return;
  }
  rows.forEach((row) => {
    const line = document.createElement('div');
    line.className = 'mini-row';
    const left = document.createElement('span');
    left.textContent = render.left(row);
    const right = document.createElement('b');
    right.textContent = render.right(row);
    line.append(left, right);
    el.appendChild(line);
  });
}

async function loadPayConfig() {
  try {
    payConfig = await fetch('/api/pay/status').then((r) => r.json());
    const priceText = (payConfig.pricePerCreditFen / 100).toFixed(2);
    $('unitPrice').textContent = priceText;
    $('unitPriceManual').textContent = priceText;
    updatePayAmount();
    if (!payConfig.configured) {
      $('btnRecharge').disabled = true;
      $('btnRecharge').title = '微信支付商户凭证未配置';
    } else {
      $('btnRecharge').disabled = false;
      $('btnRecharge').title = '';
    }
  } catch { /* 状态查询失败时保留上一次结果 */ }
}

function updatePayAmount() {
  const price = payConfig?.pricePerCreditFen || 10;
  const merchant = Number($('rechargeCredits').value) || 0;
  const manual = Number($('rechargeCreditsManual').value) || 0;
  $('payAmount').textContent = `¥ ${((merchant * price) / 100).toFixed(2)}`;
  $('payAmountManual').textContent = `¥ ${((manual * price) / 100).toFixed(2)}`;
}

function showPayMode(mode) {
  document.querySelectorAll('[data-pay]').forEach((t) => t.classList.toggle('active', t.dataset.pay === mode));
  $('manualPayBox').classList.toggle('hidden', mode !== 'manual');
  $('merchantPayBox').classList.toggle('hidden', mode !== 'merchant');
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function loadAccount() {
  const data = await fetch('/api/auth/me').then((r) => r.json());
  const user = data.user;
  $('authBox').classList.toggle('hidden', Boolean(user));
  $('accountBox').classList.toggle('hidden', !user);
  if (!user) return;
  $('accountInfo').textContent = `${user.nickname} · ${user.email} · 当前额度 ${user.credits}${user.role === 'admin' ? ' · 管理员' : ''}`;
  $('adminBox').classList.toggle('hidden', user.role !== 'admin');
  const jobs = [loadOrders(), loadLedger()];
  if (user.role === 'admin') jobs.push(loadAdminOrders());
  await Promise.all(jobs);
}

async function loadOrders() {
  const rows = await fetch('/api/account/orders').then((r) => r.json());
  renderMiniList($('orderList'), rows, {
    left: (o) => `${o.out_trade_no} · ¥${(o.amount_fen / 100).toFixed(2)} · ${o.status}`,
    right: (o) => `${o.credits} 额度`,
  });
}

async function loadLedger() {
  const rows = await fetch('/api/account/ledger').then((r) => r.json());
  renderMiniList($('ledgerList'), rows, {
    left: (l) => `${l.reason} · ${new Date(l.created_at).toLocaleString('zh-CN')}`,
    right: (l) => `${l.delta > 0 ? '+' : ''}${l.delta}`,
  });
}

async function loadAdminOrders() {
  const rows = await fetch('/api/admin/manual-orders').then((r) => r.json());
  const el = $('adminOrders');
  el.innerHTML = '';
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'mini-empty';
    empty.textContent = '暂无待审核订单';
    el.appendChild(empty);
    return;
  }
  rows.forEach((o) => {
    const line = document.createElement('div');
    line.className = 'mini-row';
    const info = document.createElement('span');
    info.textContent = `${o.out_trade_no} · ${o.credits} 额度 · ${o.note || '无备注'}`;
    const actions = document.createElement('span');
    const approve = document.createElement('button');
    approve.className = 'btn btn-mini';
    approve.textContent = '通过';
    approve.addEventListener('click', async () => {
      await apiPost('/api/admin/manual-review', { outTradeNo: o.out_trade_no, approve: true });
      toast('已审核通过并到账');
      await Promise.all([loadAccount(), loadAdminOrders()]);
    });
    const reject = document.createElement('button');
    reject.className = 'btn btn-mini';
    reject.textContent = '拒绝';
    reject.addEventListener('click', async () => {
      await apiPost('/api/admin/manual-review', { outTradeNo: o.out_trade_no, approve: false, reason: '凭证不符' });
      toast('已拒绝');
      await loadAdminOrders();
    });
    actions.append(approve, reject);
    line.append(info, actions);
    el.appendChild(line);
  });
}

async function pollOrder(outTradeNo) {
  activeOrder = outTradeNo;
  if (orderTimer) clearInterval(orderTimer);
  orderTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/pay/order/${encodeURIComponent(outTradeNo)}`);
      const order = await res.json();
      if (order.status === 'PAID' || order.live?.tradeState === 'SUCCESS') {
        clearInterval(orderTimer);
        orderTimer = null;
        $('qrBox').classList.add('hidden');
        toast('支付成功，额度已到账');
        await Promise.all([loadAccount(), loadOrders(), loadLedger()]);
      }
    } catch { /* 轮询失败继续等待 */ }
  }, 3000);
}

function bindEvents() {
  $('novel').addEventListener('input', () => {
    $('novelCount').textContent = `${$('novel').value.length} 字`;
  });
  $('novelFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    $('novel').value = await file.text();
    $('novelCount').textContent = `${$('novel').value.length} 字`;
    e.target.value = '';
  });
  $('btnSample').addEventListener('click', () => {
    $('novel').value = sampleNovel();
    $('novel').dispatchEvent(new Event('input'));
  });
  $('btnSettings').addEventListener('click', () => openModal('settingsModal'));
  $('btnAccount').addEventListener('click', () => {
    openModal('accountModal');
    loadPayConfig();
    loadAccount();
  });
  document.querySelectorAll('[data-close]').forEach((el) => {
    el.addEventListener('click', () => closeModal(el.dataset.close));
  });
  $('btnSaveSettings').addEventListener('click', saveSettings);
  $('btnClearKeys').addEventListener('click', () => {
    saveJson(LS_KEYS, {});
    ['llmKey', 'imageKey', 'videoKey'].forEach((id) => { $(id).value = ''; });
    toast('本机密钥已清除');
  });
  $('btnRun').addEventListener('click', () => startRun('full'));
  $('btnStoryboard').addEventListener('click', () => startRun('storyboard'));

  document.querySelectorAll('.tab[data-tab]').forEach((tab) => tab.addEventListener('click', () => showAuthTab(tab.dataset.tab)));
  document.querySelectorAll('.tab[data-pay]').forEach((tab) => tab.addEventListener('click', () => showPayMode(tab.dataset.pay)));
  $('btnRegister').addEventListener('click', async () => {
    try {
      await apiPost('/api/auth/register', {
        email: $('registerEmail').value, password: $('registerPassword').value,
        nickname: $('registerNickname').value,
      });
      toast('账户创建成功');
      $('registerPassword').value = '';
      await loadAccount();
    } catch (err) { toast(err.message); }
  });
  $('btnLogin').addEventListener('click', async () => {
    try {
      await apiPost('/api/auth/login', {
        email: $('loginEmail').value, password: $('loginPassword').value,
      });
      $('loginPassword').value = '';
      toast('登录成功');
      await loadAccount();
    } catch (err) { toast(err.message); }
  });
  $('btnLogout').addEventListener('click', async () => {
    await apiPost('/api/auth/logout');
    orderTimer && clearInterval(orderTimer);
    orderTimer = null;
    await loadAccount();
    toast('已退出登录');
  });
  $('rechargeCredits').addEventListener('input', updatePayAmount);
  $('rechargeCreditsManual').addEventListener('input', updatePayAmount);
  $('btnManualRecharge').addEventListener('click', async () => {
    const file = $('proofFile').files[0];
    if (!file) { toast('请先上传付款凭证截图'); return; }
    try {
      const credits = Number($('rechargeCreditsManual').value);
      const order = await apiPost('/api/pay/manual/create', { credits });
      const imageBase64 = await readFileAsDataUrl(file);
      await apiPost('/api/pay/manual/proof', { outTradeNo: order.out_trade_no, imageBase64 });
      $('manualOrderHint').textContent = `订单 ${order.out_trade_no} 已提交，等待管理员审核后到账。`;
      $('proofFile').value = '';
      toast('付款凭证已提交，请等待管理员审核');
      await loadOrders();
    } catch (err) { toast(err.message); }
  });
  $('btnRefreshAdmin').addEventListener('click', () => loadAdminOrders());
  $('btnRecharge').addEventListener('click', async () => {
    try {
      const order = await apiPost('/api/pay/native', { credits: Number($('rechargeCredits').value) });
      $('qrImage').src = order.qrDataUrl;
      $('qrOrder').textContent = `订单 ${order.outTradeNo} · 应付 ¥${(order.amountFen / 100).toFixed(2)}`;
      $('qrBox').classList.remove('hidden');
      await loadOrders();
      pollOrder(order.outTradeNo);
    } catch (err) { toast(err.message); }
  });
  $('btnRefreshOrders').addEventListener('click', async () => {
    await Promise.all([loadOrders(), loadLedger(), loadAccount()]);
  });
}

initForm();
bindEvents();
checkHealth();
$('novel').dispatchEvent(new Event('input'));
