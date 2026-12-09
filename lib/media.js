'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

let ffmpegPath = null;
function getFfmpeg() {
  if (ffmpegPath && fs.existsSync(ffmpegPath)) return ffmpegPath;
  try {
    ffmpegPath = require('ffmpeg-static');
  } catch {
    ffmpegPath = process.env.FFMPEG_BIN || 'ffmpeg';
  }
  return ffmpegPath;
}

function runFfmpeg(args, timeout = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn(getFfmpeg(), args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-20000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg 退出码 ${code}：${stderr.slice(-1200)}`));
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`ffmpeg 超时：${stderr.slice(-600)}`));
    }, timeout);
    child.on('close', () => clearTimeout(timer));
  });
}

function probeVideo(file) {
  return new Promise((resolve) => {
    execFile(getFfmpeg(), ['-hide_banner', '-i', file], { windowsHide: true, timeout: 30000 }, (err, stdout, stderr) => {
      const text = `${stdout || ''}\n${stderr || ''}`;
      const durationMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const duration = durationMatch
        ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + parseFloat(durationMatch[3])
        : 5;
      resolve({ duration: duration > 0.1 ? duration : 5, hasAudio: /Audio:/.test(text) });
    });
  });
}

async function downloadAsset(url, dest, { referer = '' } = {}) {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  if (String(url).startsWith('data:')) {
    const match = String(url).match(/^data:([^;,]+);base64,(.+)$/s);
    if (!match) throw new Error('无法解析 data URI 素材');
    await fs.promises.writeFile(dest, Buffer.from(match[2], 'base64'));
    return dest;
  }
  const headers = {};
  if (referer) headers.Referer = referer;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`下载素材失败 HTTP ${res.status}: ${url.slice(0, 160)}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100) throw new Error(`素材文件过小，可能下载失败：${url.slice(0, 160)}`);
    await fs.promises.writeFile(dest, buf);
    return dest;
  } finally {
    clearTimeout(timer);
  }
}

function fileToDataUri(file) {
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  const buf = fs.readFileSync(file);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function srtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  const milli = String(ms % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${milli}`;
}

function cleanLine(text, max = 36) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function generateSrt(storyboard, outputPath) {
  let cursor = 0;
  const blocks = [];
  for (const shot of storyboard.shots || []) {
    const duration = Number(shot.duration) || 5;
    const text = [shot.narration, shot.dialogue].filter(Boolean).map((t) => cleanLine(t)).join('\n');
    if (text) {
      blocks.push(`${blocks.length + 1}\n${srtTime(cursor)} --> ${srtTime(cursor + duration)}\n${text}\n`);
    }
    cursor += duration;
  }
  fs.writeFileSync(outputPath, blocks.join('\n'), 'utf8');
  return outputPath;
}

function outputSize(aspect) {
  if (aspect === '16:9') return { w: 1280, h: 720 };
  if (aspect === '1:1') return { w: 960, h: 960 };
  if (aspect === '4:3') return { w: 960, h: 720 };
  if (aspect === '3:4') return { w: 720, h: 960 };
  return { w: 720, h: 1280 };
}

async function composeVideo({ videoPaths, outputPath, aspect = '9:16', onLog = () => {} }) {
  if (!videoPaths.length) throw new Error('没有可合成的分镜视频');
  for (const file of videoPaths) {
    if (!fs.existsSync(file)) throw new Error(`分镜视频不存在：${file}`);
  }
  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });

  // 优先尝试无损拼接：同一模型生成的片段通常规格一致，速度快。
  const listPath = path.join(path.dirname(outputPath), 'concat.txt');
  const list = videoPaths.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
  await fs.promises.writeFile(listPath, list, 'utf8');
  onLog('正在拼接分镜视频（快速模式）…');
  try {
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-c', 'copy', '-movflags', '+faststart', outputPath,
    ]);
    onLog('正片合成完成');
    return { outputPath, mode: 'stream-copy' };
  } catch (err) {
    onLog('快速拼接不可用，改用统一规格重编码…');
  }

  // 降级：统一分辨率/帧率并补齐缺失音轨后重编码。
  const infos = await Promise.all(videoPaths.map(probeVideo));
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const file of videoPaths) args.push('-i', file);
  let audioInputBase = videoPaths.length;
  for (let i = 0; i < infos.length; i += 1) {
    if (!infos[i].hasAudio) {
      args.push('-f', 'lavfi', '-t', String(infos[i].duration), '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000');
    }
  }
  const { w, h } = outputSize(aspect);
  const filters = [];
  const streams = [];
  let audioInput = audioInputBase;
  for (let i = 0; i < videoPaths.length; i += 1) {
    filters.push(
      `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v${i}]`
    );
    const aIdx = infos[i].hasAudio ? i : audioInput++;
    filters.push(`[${aIdx}:a]aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
    streams.push(`[v${i}][a${i}]`);
  }
  filters.push(`${streams.join('')}concat=n=${videoPaths.length}:v=1:a=1[outv][outa]`);
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[outv]', '-map', '[outa]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
    outputPath
  );
  onLog('正在重编码合成正片，镜头较多时需要几分钟…');
  await runFfmpeg(args, 30 * 60 * 1000);
  onLog('正片合成完成');
  return { outputPath, mode: 'reencode' };
}

function ffmpegAvailable() {
  try {
    const p = getFfmpeg();
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

module.exports = {
  downloadAsset,
  fileToDataUri,
  generateSrt,
  composeVideo,
  ffmpegAvailable,
  getFfmpeg,
};
