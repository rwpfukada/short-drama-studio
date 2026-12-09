'use strict';

/** 不消耗真实 API 额度的端到端冒烟测试：用本地素材模拟服务商返回结果。 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const providers = require('../lib/providers');
const media = require('../lib/media');
const pipeline = require('../lib/pipeline');

const tmp = path.join(__dirname, '..', '.tmp-smoke');
fs.mkdirSync(tmp, { recursive: true });
const fixtureVideo = path.join(tmp, 'clip.mp4');
const fixtureImage = path.join(tmp, 'frame.png');

execFileSync(ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'color=c=red:s=720x1280:d=1',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', fixtureVideo,
]);
execFileSync(ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'color=c=blue:s=720x1280',
  '-frames:v', '1', fixtureImage,
]);

providers.generateStoryboard = async () => ({
  title: '冒烟测试短剧',
  synopsis: '测试流水线是否完整跑通。',
  characters: [{ name: '测试角色', appearance: '红衣短发' }],
  shots: [1, 2].map((id) => ({
    id, scene: '测试场景', shotType: '近景', description: '测试画面',
    dialogue: `第${id}句对白`, narration: '', imagePrompt: '蓝色背景',
    videoPrompt: '镜头缓慢推进', duration: 4,
  })),
});
providers.generateImage = async () => ({ url: 'mock://image', providerUrl: null });
providers.createVideoTask = async () => ({ taskId: 'mock-task', provider: 'mock' });
providers.pollVideoTask = async () => ({ status: 'succeeded', videoUrl: 'mock://video' });
media.downloadAsset = async (url, dest) => {
  fs.copyFileSync(url === 'mock://video' ? fixtureVideo : fixtureImage, dest);
  return dest;
};

const novel = '这是一段用于冒烟测试的虚构小说正文，内容长度超过二十个字，足以触发流水线启动条件。主角在雨夜遇到神秘人，随后展开一段离奇故事。';

(async () => {
  const run = await pipeline.start({
    novel,
    mode: 'full',
    settings: { shotCount: 2, aspect: '9:16', video: { duration: 4 } },
    keys: { llm: 'mock', image: 'mock', video: 'mock' },
  });
  pipeline.subscribe(run.id, (event) => {
    console.log(`[${event.stage}/${event.level}] ${event.message}`);
    if (event.level === 'error') console.error('ERROR EVENT:', event.message);
  });
  const deadline = Date.now() + 180000;
  let state = run;
  while (state.status === 'running' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    state = pipeline.getRun(run.id);
  }
  if (state.status !== 'succeeded') {
    console.error('FAILED:', state.error || 'timeout');
    process.exit(1);
  }
  const finalPath = state.result.files.finalVideo.replace('/media/', `${path.join(__dirname, '..', 'output')}/`);
  const srtPath = state.result.files.subtitles.replace('/media/', `${path.join(__dirname, '..', 'output')}/`);
  const size = fs.statSync(finalPath).size;
  if (!fs.existsSync(srtPath) || size < 1000) throw new Error('合成结果异常');
  console.log('SMOKE_OK', JSON.stringify({
    runId: run.id,
    composeMode: state.result.composeMode,
    finalVideoBytes: size,
    shots: state.result.shots.length,
  }));
})();
