'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');

const providers = require('./providers');
const media = require('./media');
const account = require('./account');

const OUTPUT_ROOT = path.join(__dirname, '..', 'output');
const runs = new Map();

function pad(n) { return String(n).padStart(2, '0'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function emit(run, event) {
  const item = { ts: new Date().toISOString(), ...event };
  run.events.push(item);
  if (run.events.length > 2000) run.events.shift();
  run.emitter.emit('event', item);
}

function log(run, stage, message, level = 'info', progress) {
  emit(run, { stage, level, message, ...(progress === undefined ? {} : { progress }) });
}

function getRun(id) {
  const run = runs.get(id);
  if (!run) return null;
  const { emitter, ...rest } = run;
  return rest;
}

function subscribe(id, listener) {
  const run = runs.get(id);
  if (!run) return () => {};
  run.emitter.on('event', listener);
  return () => run.emitter.off('event', listener);
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runner));
  return results;
}

async function withRetry(run, stage, label, fn, attempts = 2) {
  let lastError;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (i < attempts) {
        log(run, stage, `${label} 第 ${i} 次失败：${err.message.slice(0, 180)}，准备重试`, 'warn');
        await sleep(2500);
      }
    }
  }
  throw lastError;
}

function sanitizeNovel(novel) {
  return String(novel || '').replace(/\r\n/g, '\n').trim();
}

async function start(payload) {
  const novel = sanitizeNovel(payload.novel);
  if (novel.length < 20) throw new Error('小说内容太短，请至少输入 20 个字');
  if (novel.length > 200000) throw new Error('小说内容过长，请控制在 20 万字以内');

  const settings = providers.normalizeSettings(payload.settings || {});
  const keys = payload.keys || {};
  const mode = payload.mode === 'storyboard' ? 'storyboard' : 'full';
  const id = `drama-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const runDir = path.join(OUTPUT_ROOT, id);
  const emitter = new EventEmitter();
  emitter.setMaxListeners(200);
  const run = {
    id, userId: payload.userId || null, status: 'running', stage: 'prepare', mode,
    events: [], result: null, error: null,
    createdAt: new Date().toISOString(), runDir, emitter,
  };
  runs.set(id, run);
  account.saveRun({ id, userId: payload.userId || null, status: 'running', stage: 'prepare', mode });
  if (runs.size > 60) {
    const oldest = runs.keys().next().value;
    runs.delete(oldest);
  }

  let charged = false;
  let chargeAmount = 0;
  let chargeUser = null;

  (async () => {
    try {
      fs.mkdirSync(path.join(runDir, 'images'), { recursive: true });
      fs.mkdirSync(path.join(runDir, 'videos'), { recursive: true });
      fs.mkdirSync(path.join(runDir, 'final'), { recursive: true });

      if (settings.billing?.enabled && payload.userId) {
        chargeUser = payload.userId;
        chargeAmount = account.estimateCost(settings.shotCount, settings.billing.price);
        account.deduct(chargeUser, chargeAmount, `短剧流水线 ${id} 预估额度（失败自动退还）`);
        charged = true;
        log(run, 'prepare', `已预扣 ${chargeAmount} 额度，任务失败将自动退还`, 'info', 1);
      }

      log(run, 'prepare', '流水线启动', 'info', 2);

      /* 1. 小说 → 分镜剧本 */
      run.stage = 'script';
      log(run, 'script', '开始：小说 → 分镜剧本', 'info', 4);
      const storyboard = await withRetry(run, 'script', '分镜生成', () =>
        providers.generateStoryboard({
          novel, settings, keys,
          onLog: (m) => log(run, 'script', m),
        })
      );
      fs.writeFileSync(path.join(runDir, 'storyboard.json'), JSON.stringify(storyboard, null, 2), 'utf8');
      account.saveRun({ id, userId: payload.userId || null, status: 'running', stage: 'script', mode, title: storyboard.title });
      log(run, 'script', `分镜剧本已保存，共 ${storyboard.shots.length} 镜`, 'success', 18);
      emit(run, { stage: 'script', level: 'data', message: 'storyboard', progress: 18, data: storyboard });

      if (mode === 'storyboard') {
        run.status = 'succeeded';
        run.result = {
          id, mode, title: storyboard.title, synopsis: storyboard.synopsis,
          characters: storyboard.characters, shots: storyboard.shots,
          storyboardUrl: `/media/${id}/storyboard.json`,
          outputDir: runDir,
        };
        if (charged) account.refund(chargeUser, chargeAmount, `仅生成分镜，退还 ${id} 预扣额度`);
        account.saveRun({ id, userId: payload.userId || null, status: 'succeeded', stage: 'done', mode, title: storyboard.title, result: run.result });
        log(run, 'done', '分镜剧本生成完成', 'success', 100);
        return;
      }

      if (!media.ffmpegAvailable()) {
        throw new Error('未检测到 ffmpeg，无法合成正片。请设置 FFMPEG_BIN 指向可执行文件，或重新安装 ffmpeg-static。');
      }

      /* 2. 分镜 → 图片 */
      run.stage = 'image';
      log(run, 'image', '开始：分镜 → 图片', 'info', 20);
      const localAssets = new Array(storyboard.shots.length);
      const imageTotal = storyboard.shots.length;
      let imageDone = 0;
      await mapWithConcurrency(storyboard.shots, settings.concurrency.image, async (shot, index) => {
        const image = await withRetry(run, 'image', `第 ${shot.id} 张图`, () =>
          providers.generateImage({
            prompt: shot.imagePrompt,
            settings, keys, aspect: settings.aspect,
            onLog: (m) => log(run, 'image', `镜头 ${shot.id}：${m}`),
          })
        );
        const dest = path.join(runDir, 'images', `shot-${pad(shot.id)}.png`);
        await media.downloadAsset(image.url, dest, {
          referer: settings.image.provider === 'kling' ? 'https://klingai.com/' : '',
        });
        localAssets[index] = {
          dataUri: media.fileToDataUri(dest),
          providerUrl: image.providerUrl,
          file: `/media/${id}/images/${path.basename(dest)}`,
        };
        shot.imageUrl = localAssets[index].file;
        imageDone += 1;
        log(run, 'image', `图片 ${imageDone}/${imageTotal} 完成`, 'info', 20 + Math.round((imageDone / imageTotal) * 30));
        emit(run, { stage: 'image', level: 'shot', message: `镜头 ${shot.id} 图片完成`, data: { index, imageUrl: shot.imageUrl } });
      });
      log(run, 'image', '全部图片生成完毕', 'success', 50);

      /* 3. 图片 → 分镜视频 */
      run.stage = 'video';
      log(run, 'video', '开始：图片 → 分镜视频（异步任务，请耐心等待）', 'info', 51);
      const videoPaths = new Array(storyboard.shots.length);
      let videoDone = 0;
      await mapWithConcurrency(storyboard.shots, settings.concurrency.video, async (shot, index) => {
        const asset = localAssets[index];
        const task = await withRetry(run, 'video', `镜头 ${shot.id} 创建任务`, () =>
          providers.createVideoTask({
            prompt: shot.videoPrompt,
            imageUrl: asset.providerUrl,
            localDataUri: asset.dataUri,
            settings, keys,
            onLog: (m) => log(run, 'video', `镜头 ${shot.id}：${m}`),
          })
        );
        if (!task.taskId) throw new Error(`镜头 ${shot.id} 没有拿到视频任务 ID`);
        const result = await providers.pollVideoTask({
          taskId: task.taskId, settings, keys,
          onLog: (m) => log(run, 'video', `镜头 ${shot.id}：${m}`),
        });
        const dest = path.join(runDir, 'videos', `shot-${pad(shot.id)}.mp4`);
        await media.downloadAsset(result.videoUrl, dest, {
          referer: settings.video.provider === 'kling' ? 'https://klingai.com/' : '',
        });
        videoPaths[index] = dest;
        shot.videoUrl = `/media/${id}/videos/${path.basename(dest)}`;
        videoDone += 1;
        log(run, 'video', `视频 ${videoDone}/${imageTotal} 完成`, 'info', 51 + Math.round((videoDone / imageTotal) * 40));
        emit(run, { stage: 'video', level: 'shot', message: `镜头 ${shot.id} 视频完成`, data: { index, videoUrl: shot.videoUrl } });
      });
      log(run, 'video', '全部分镜视频生成完毕', 'success', 91);

      /* 4. 合成正片 */
      run.stage = 'compose';
      log(run, 'compose', '开始：合成完整正片', 'info', 92);
      const srtPath = path.join(runDir, 'final', 'subtitles.srt');
      media.generateSrt(storyboard, srtPath);
      const finalPath = path.join(runDir, 'final', `${id}.mp4`);
      const composed = await media.composeVideo({
        videoPaths, outputPath: finalPath, aspect: settings.aspect,
        onLog: (m) => log(run, 'compose', m),
      });
      fs.writeFileSync(path.join(runDir, 'final', 'storyboard.json'), JSON.stringify(storyboard, null, 2), 'utf8');

      run.status = 'succeeded';
      run.result = {
        id, mode: 'full',
        title: storyboard.title,
        synopsis: storyboard.synopsis,
        characters: storyboard.characters,
        shots: storyboard.shots,
        files: {
          finalVideo: `/media/${id}/final/${path.basename(composed.outputPath)}`,
          subtitles: `/media/${id}/final/subtitles.srt`,
          storyboard: `/media/${id}/storyboard.json`,
        },
        outputDir: runDir,
        composeMode: composed.mode,
      };
      account.saveRun({ id, userId: payload.userId || null, status: 'succeeded', stage: 'done', mode, title: storyboard.title, result: run.result });
      log(run, 'done', '一键流水线完成，正片已生成', 'success', 100);
    } catch (err) {
      run.status = 'failed';
      run.error = String(err.message || err);
      log(run, run.stage, `任务失败：${run.error}`, 'error');
      if (charged) account.refund(chargeUser, chargeAmount, `${id} 任务失败退还`);
      account.saveRun({ id, userId: payload.userId || null, status: 'failed', stage: run.stage, mode, error: run.error });
    }
  })();

  return getRun(id);
}

module.exports = { start, getRun, subscribe, runs };
