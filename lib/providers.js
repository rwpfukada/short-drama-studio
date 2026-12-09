'use strict';

/**
 * 多服务商 API 适配器
 * 只负责：分镜剧本生成、图片生成、图生视频任务的创建与轮询。
 * 密钥只在内存中短暂使用，不写文件、不记日志。
 */

const DEFAULT_ARK_BASE = 'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_KLING_BASE = 'https://api-beijing.klingai.com';

function redact(value) {
  if (!value) return '';
  const s = String(value);
  return s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-4)}` : '***';
}

async function httpJson(url, { method = 'GET', headers = {}, body, timeout = 120000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 2000) }; }
    if (!res.ok) {
      const err = new Error(
        `HTTP ${res.status} ${res.statusText}: ${JSON.stringify(data).slice(0, 800)}`
      );
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`请求超时：${url}`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function pick(obj, paths, fallback = undefined) {
  for (const p of paths) {
    const parts = p.split('.');
    let cur = obj;
    for (const part of parts) {
      if (cur == null) { cur = undefined; break; }
      cur = cur[part];
    }
    if (cur !== undefined && cur !== null) return cur;
  }
  return fallback;
}

function extractJson(text) {
  if (typeof text === 'object') return text;
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  try { return JSON.parse(s); } catch (err) {
    throw new Error(`模型返回的内容不是合法 JSON：${s.slice(0, 300)}`);
  }
}

function aspectToSize(aspect) {
  const map = {
    '9:16': '1080x1920',
    '16:9': '1920x1080',
    '1:1': '1024x1024',
    '4:3': '1440x1080',
    '3:4': '1080x1440',
  };
  return map[aspect] || '1080x1920';
}

function normalizeSettings(settings = {}) {
  const llm = settings.llm || {};
  const image = settings.image || {};
  const video = settings.video || {};
  return {
    style: settings.style || '电影感、写实、精致光影',
    shotCount: Math.max(1, Math.min(80, Number(settings.shotCount) || 12)),
    aspect: settings.aspect || '9:16',
    language: settings.language || 'zh-CN',
    customInstruction: settings.customInstruction || '',
    llm: {
      provider: llm.provider || 'ark',
      baseUrl: (llm.baseUrl || DEFAULT_ARK_BASE).replace(/\/+$/, ''),
      model: llm.model || 'doubao-seed-1-6-250615',
      temperature: Number(llm.temperature ?? 0.7),
    },
    image: {
      provider: image.provider || 'ark',
      baseUrl: (image.baseUrl || DEFAULT_ARK_BASE).replace(/\/+$/, ''),
      model: image.model || 'doubao-seedream-5-0-260128',
      size: image.size || aspectToSize(settings.aspect || '9:16'),
    },
    video: {
      provider: video.provider || 'ark',
      baseUrl: (video.baseUrl || (video.provider === 'kling' ? DEFAULT_KLING_BASE : DEFAULT_ARK_BASE)).replace(/\/+$/, ''),
      model: video.model || (video.provider === 'kling' ? 'kling-3.0' : 'doubao-seedance-2-0-260128'),
      duration: Math.max(4, Math.min(15, Number(video.duration) || 5)),
      resolution: video.resolution || '720p',
      ratio: video.ratio || 'adaptive',
      audio: video.audio || 'off',
    },
    concurrency: {
      image: Math.max(1, Math.min(8, Number(settings.concurrency?.image) || 2)),
      video: Math.max(1, Math.min(5, Number(settings.concurrency?.video) || 2)),
    },
    billing: {
      enabled: Boolean(settings.billing?.enabled),
      price: settings.billing?.price || {},
    },
  };
}

function getKey(keys, section, provider) {
  if (!keys) return '';
  return keys[section] || keys[provider] || keys.apiKey || keys.llm || '';
}

/* ---------------------------------- 分镜剧本 ---------------------------------- */

function buildStoryboardPrompt({ novel, settings }) {
  const shotCount = settings.shotCount;
  return `你是专业短剧编剧与分镜师。请把下面的小说改编成一部竖屏短剧的分镜剧本。

【严格要求】
1. 只输出一个 JSON 对象，不要输出任何解释文字、不要 markdown 代码块。
2. 必须包含 ${shotCount} 个镜头，每个镜头时长 ${settings.video.duration} 秒左右。
3. 所有角色在 imagePrompt 中必须写明一致的年龄、发型、服装与外貌特征，保证跨镜头一致性。
4. imagePrompt：中文，描述静态画面（主体、动作瞬间、场景、光影、色调、景别、机位、风格），不要出现“视频/动画/播放”等词。
5. videoPrompt：中文，描述镜头内的运动与变化（人物动作、运镜、节奏、情绪递进），适合直接送给图生视频模型。
6. dialogue 是对白，narration 是旁白，二者都要简短口语化；没有就填空字符串。
7. 风格基调：${settings.style}
8. 目标画幅：${settings.aspect}
9. 语言：${settings.language}
${settings.customInstruction ? `10. 用户补充要求：${settings.customInstruction}` : ''}

【输出 JSON 结构】
{
  "title": "短剧标题",
  "synopsis": "150字以内剧情梗概",
  "characters": [{"name":"角色名","appearance":"外貌与服装描述"}],
  "shots": [
    {
      "id": 1,
      "scene": "场景名称",
      "shotType": "景别与机位，如 近景/推镜",
      "description": "画面内容描述",
      "dialogue": "角色对白，没有则空",
      "narration": "旁白，没有则空",
      "imagePrompt": "完整的图片生成提示词",
      "videoPrompt": "完整的图生视频提示词",
      "duration": ${settings.video.duration}
    }
  ]
}

【小说原文】
${novel}`;
}

async function generateStoryboard({ novel, settings, keys, onLog = () => {} }) {
  const cfg = settings.llm;
  const apiKey = getKey(keys, 'llm', cfg.provider);
  if (!apiKey) throw new Error(`缺少 ${cfg.provider} 的文本模型 API Key`);
  const prompt = buildStoryboardPrompt({ novel, settings });
  const url = `${cfg.baseUrl}/chat/completions`;
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: '你是严谨的影视分镜助手，只输出合法 JSON。' },
      { role: 'user', content: prompt },
    ],
    temperature: cfg.temperature,
    response_format: { type: 'json_object' },
  };
  onLog(`调用文本模型 ${redact(cfg.model)} 生成 ${settings.shotCount} 个镜头…`);

  let data;
  try {
    data = await httpJson(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body,
      timeout: 300000,
    });
  } catch (err) {
    if (err.status === 400 && body.response_format) {
      onLog('模型不支持 response_format，改用普通模式重试');
      delete body.response_format;
      data = await httpJson(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body,
        timeout: 300000,
      });
    } else throw err;
  }

  const content = pick(data, ['choices.0.message.content', 'content', 'output.text', 'output'], '');
  const json = extractJson(content);
  if (!Array.isArray(json.shots) || json.shots.length === 0) {
    throw new Error('模型返回的 JSON 中没有 shots 数组');
  }
  json.title = json.title || '未命名短剧';
  json.synopsis = json.synopsis || '';
  json.characters = Array.isArray(json.characters) ? json.characters : [];
  json.shots = json.shots.slice(0, settings.shotCount).map((shot, i) => ({
    id: Number(shot.id) || i + 1,
    scene: String(shot.scene || ''),
    shotType: String(shot.shotType || ''),
    description: String(shot.description || ''),
    dialogue: String(shot.dialogue || ''),
    narration: String(shot.narration || ''),
    imagePrompt: String(shot.imagePrompt || shot.description || ''),
    videoPrompt: String(shot.videoPrompt || shot.description || ''),
    duration: Number(shot.duration) || settings.video.duration,
  }));
  onLog(`分镜剧本生成完成：${json.shots.length} 个镜头`);
  return json;
}

/* ---------------------------------- 图片生成 ---------------------------------- */

async function generateImage({ prompt, settings, keys, aspect, onLog = () => {} }) {
  const cfg = settings.image;
  const apiKey = getKey(keys, 'image', cfg.provider);
  if (!apiKey) throw new Error(`缺少 ${cfg.provider} 的图片模型 API Key`);
  const size = cfg.size || aspectToSize(aspect || settings.aspect);

  let url;
  let body;
  let headers = { Authorization: `Bearer ${apiKey}` };

  if (cfg.provider === 'openai' || cfg.provider === 'custom') {
    url = `${cfg.baseUrl.replace(/\/v3$/, '')}/v1/images/generations`;
    if (cfg.provider === 'custom' && /^https?:\/\//.test(cfg.baseUrl) && !cfg.baseUrl.endsWith('/v1')) {
      url = cfg.baseUrl;
    }
    body = { model: cfg.model, prompt, size, n: 1, response_format: 'url' };
  } else {
    // 火山方舟 / 默认兼容 OpenAI 图片接口
    url = `${cfg.baseUrl}/images/generations`;
    body = { model: cfg.model, prompt, size, response_format: 'url', output_format: 'png', watermark: false };
  }

  onLog(`生成图片：${prompt.slice(0, 40)}…`);
  let data;
  try {
    data = await httpJson(url, { method: 'POST', headers, body, timeout: 300000 });
  } catch (err) {
    if (JSON.stringify(err.payload || {}).includes('response_format')) {
      delete body.response_format;
      data = await httpJson(url, { method: 'POST', headers, body, timeout: 300000 });
    } else throw err;
  }

  const imageUrl = pick(data, ['data.0.url', 'data.0.image_url', 'images.0.url', 'url']);
  const b64 = pick(data, ['data.0.b64_json', 'images.0.b64_json']);
  if (imageUrl) {
    return { url: String(imageUrl), providerUrl: String(imageUrl) };
  }
  if (b64) {
    return { url: `data:image/png;base64,${b64}`, providerUrl: null };
  }
  throw new Error(`图片接口未返回 url：${JSON.stringify(data).slice(0, 400)}`);
}

/* ---------------------------------- 图生视频 ---------------------------------- */

async function createVideoTask({ prompt, imageUrl, localDataUri, settings, keys, onLog = () => {} }) {
  const cfg = settings.video;
  const apiKey = getKey(keys, 'video', cfg.provider);
  if (!apiKey) throw new Error(`缺少 ${cfg.provider} 的视频模型 API Key`);

  if (cfg.provider === 'kling') {
    const base = cfg.baseUrl || DEFAULT_KLING_BASE;
    const firstFrame = /^https?:\/\//.test(imageUrl || '') ? imageUrl : localDataUri;
    if (!/^https?:\/\//.test(firstFrame || '')) {
      throw new Error('可灵图生视频需要公网可访问的图片地址；请改用火山方舟视频模型，或为图片目录配置公网地址。');
    }
    const body = {
      contents: [
        { type: 'prompt', text: prompt },
        { type: 'first_frame', url: firstFrame },
      ],
      settings: {
        resolution: cfg.resolution,
        duration: cfg.duration,
        audio: cfg.audio === 'native' ? 'native' : 'off',
        multi_shot: false,
      },
      options: { watermark_info: { enabled: false } },
    };
    onLog('提交可灵图生视频任务…');
    const data = await httpJson(`${base}/image-to-video/kling-3.0`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body,
      timeout: 300000,
    });
    if (String(data.code ?? 0) !== '0' && data.code !== 0) {
      throw new Error(`可灵创建任务失败：${data.message || JSON.stringify(data).slice(0, 300)}`);
    }
    return { taskId: data.data?.id, provider: 'kling' };
  }

  // 火山方舟 / OpenAI 兼容 / 自定义：统一使用 Ark contents/generations/tasks 结构
  const base = cfg.baseUrl || DEFAULT_ARK_BASE;
  const frame = /^https?:\/\//.test(imageUrl || '') ? imageUrl : localDataUri;
  const body = {
    model: cfg.model,
    content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: frame }, role: 'first_frame' },
    ],
    ratio: cfg.ratio || 'adaptive',
    duration: cfg.duration,
    resolution: cfg.resolution,
    generate_audio: cfg.audio === 'native',
    watermark: false,
  };
  onLog(`提交视频任务：${redact(cfg.model)}…`);
  const data = await httpJson(`${base}/contents/generations/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body,
    timeout: 300000,
  });
  const taskId = data.id || data.task_id || data.data?.id;
  if (!taskId) throw new Error(`创建视频任务失败：${JSON.stringify(data).slice(0, 400)}`);
  return { taskId, provider: cfg.provider };
}

async function pollVideoTask({ taskId, settings, keys, onLog = () => {}, timeoutMs = 30 * 60 * 1000 }) {
  const cfg = settings.video;
  const apiKey = getKey(keys, 'video', cfg.provider);
  if (!apiKey) throw new Error(`缺少 ${cfg.provider} 的视频模型 API Key`);
  const deadline = Date.now() + timeoutMs;
  let idle = 0;

  while (Date.now() < deadline) {
    if (cfg.provider === 'kling') {
      const base = cfg.baseUrl || DEFAULT_KLING_BASE;
      const data = await httpJson(`${base}/tasks?task_ids=${encodeURIComponent(taskId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 120000,
      });
      const task = Array.isArray(data.data) ? data.data[0] : null;
      if (!task) throw new Error(`查询可灵任务失败：${JSON.stringify(data).slice(0, 300)}`);
      const status = String(task.status || '');
      if (status === 'succeeded') {
        const output = (task.outputs || []).find((o) => o.type === 'video');
        if (!output?.url) throw new Error('可灵任务成功但没有返回视频地址');
        return { status: 'succeeded', videoUrl: output.url, raw: task };
      }
      if (status === 'failed') throw new Error(`可灵任务失败：${task.message || '未知原因'}`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }

    const base = cfg.baseUrl || DEFAULT_ARK_BASE;
    const data = await httpJson(`${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 120000,
    });
    const status = String(data.status || '');
    if (status === 'succeeded') {
      const videoUrl = pick(data, ['content.video_url', 'content.file_url', 'video_url', 'url']);
      if (!videoUrl) throw new Error(`视频任务成功但没有返回地址：${JSON.stringify(data).slice(0, 400)}`);
      return { status: 'succeeded', videoUrl: String(videoUrl), raw: data };
    }
    if (status === 'failed' || status === 'expired' || status === 'cancelled') {
      throw new Error(`视频任务${status}：${JSON.stringify(data.error || data).slice(0, 400)}`);
    }
    idle += 1;
    if (idle % 6 === 0) onLog(`视频任务 ${taskId.slice(0, 12)}… 状态 ${status || 'queued'}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`视频任务超时：${taskId}`);
}

module.exports = {
  normalizeSettings,
  generateStoryboard,
  generateImage,
  createVideoTask,
  pollVideoTask,
  aspectToSize,
  redact,
};
