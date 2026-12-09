'use strict';

/**
 * 增强模拟：不消耗任何 API Key，用本地 ffmpeg 生成带画面/文字/音频的素材，
 * 走完整流水线（分镜→图片→视频→合成），产出一条可直接观看的 MP4。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const providers = require('../lib/providers');
const media = require('../lib/media');
const pipeline = require('../lib/pipeline');

const ROOT = path.join(__dirname, '..');
const tmp = path.join(ROOT, '.tmp-sim');
fs.mkdirSync(tmp, { recursive: true });
const FONT = 'C\\:/Windows/Fonts/msyh.ttc';

const novel = '深夜，年轻的画师林墨在旧书店发现一本会自己翻页的古籍。翻开后，一股不可抗的吸力将他卷入画中世界。他必须在天亮前画完一百张脸，才能回到现实。';

const storyboard = {
  title: '画中夜',
  synopsis: '画师林墨误入画中世界，必须在天亮前完成百张面孔才能归来。',
  characters: [{ name: '林墨', appearance: '白衣长发，年轻画师' }],
  shots: [
    { id: 1, scene: '旧书店·深夜', shotType: '全景', description: '雨夜，孤灯下的旧书店，林墨推开木门',
      dialogue: '这家店……白天明明没有见过。', narration: '深夜，城西旧书店。',
      imagePrompt: '雨夜旧书店暖光', videoPrompt: '镜头缓推', duration: 4 },
    { id: 2, scene: '古籍前·诡异', shotType: '特写', description: '古籍无风自动，书页翻飞，微光溢出',
      dialogue: '它在……自己翻页？', narration: '',
      imagePrompt: '发光古籍特写', videoPrompt: '书页翻动', duration: 4 },
    { id: 3, scene: '画中世界·幻境', shotType: '中景', description: '林墨被卷入水墨画中，百张面孔环绕',
      dialogue: '天亮之前，画完一百张脸……', narration: '他进入了画中。',
      imagePrompt: '水墨幻境百脸', videoPrompt: '镜头旋转上升', duration: 4 },
  ],
};

// 每镜的视觉配置：渐变底色 + 场景标题 + 对白
const visuals = [
  { c1: '0x1a2744', c2: '0x3a2a1a', title: '第一幕 · 雨夜旧书店', cap: '林墨推开那扇木门' },
  { c1: '0x2a1640', c2: '0x402a10', title: '第二幕 · 会翻页的古籍', cap: '书页无风自动' },
  { c1: '0x103030', c2: '0x2a1a40', title: '第三幕 · 画中世界', cap: '百张面孔在黑暗中浮现' },
];

function esc(s) { return String(s).replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/%/g, '\\%'); }

// 生成一张带标题的静帧图片
function makeImage(i, dest) {
  const v = visuals[i];
  const vf = [
    `drawbox=x=0:y=0:w=iw:h=ih:color=${v.c1}@1:t=fill`,
    `drawbox=x=0:y=0:w=iw:h=ih/2:color=${v.c2}@0.5:t=fill`,
    `drawtext=fontfile='${FONT}':text='${esc(v.title)}':fontcolor=white:fontsize=52:x=(w-text_w)/2:y=h*0.30:box=1:boxcolor=black@0.4:boxborderw=16`,
    `drawtext=fontfile='${FONT}':text='${esc(v.cap)}':fontcolor=0xF0D080:fontsize=36:x=(w-text_w)/2:y=h*0.44`,
    `drawtext=fontfile='${FONT}':text='短剧 · 画中夜':fontcolor=white@0.6:fontsize=26:x=(w-text_w)/2:y=h*0.88`,
  ].join(',');
  execFileSync(ffmpeg, ['-hide_banner','-loglevel','error','-y',
    '-f','lavfi','-i','color=c=black:s=720x1280','-frames:v','1','-vf',vf,dest]);
}

// 生成一段带画面、字幕、背景音的视频片段
function makeVideo(i, dest) {
  const v = visuals[i];
  const shot = storyboard.shots[i];
  const vf = [
    `drawbox=x=0:y=0:w=iw:h=ih:color=${v.c1}@1:t=fill`,
    `drawbox=x=0:y=0:w=iw:h=ih/2:color=${v.c2}@0.5:t=fill`,
    `drawtext=fontfile='${FONT}':text='${esc(v.title)}':fontcolor=white:fontsize=48:x=(w-text_w)/2:y=h*0.22:box=1:boxcolor=black@0.4:boxborderw=14`,
    `drawtext=fontfile='${FONT}':text='${esc(shot.description)}':fontcolor=0xE8E8E8:fontsize=30:x=(w-text_w)/2:y=h*0.42`,
    `drawtext=fontfile='${FONT}':text='${esc(shot.dialogue)}':fontcolor=0xFFD570:fontsize=34:x=(w-text_w)/2:y=h-220:box=1:boxcolor=black@0.5:boxborderw=14`,
    `drawtext=fontfile='${FONT}':text='短剧 · 画中夜':fontcolor=white@0.5:fontsize=24:x=(w-text_w)/2:y=h-80`,
  ].join(',');
  const freq = 220 + i * 80;
  execFileSync(ffmpeg, ['-hide_banner','-loglevel','error','-y',
    '-f','lavfi','-i',`color=c=black:s=720x1280:d=${shot.duration}:r=24`,
    '-f','lavfi','-i',`sine=frequency=${freq}:duration=${shot.duration}`,
    '-vf',vf,'-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast',
    '-c:a','aac','-shortest',dest]);
}

// 注入模拟服务商：分镜用上面的故事，图片/视频指向本地生成的文件
// pipeline 传入参数不含镜头号，用 prompt 匹配 imagePrompt 反查镜头序号
function shotIndexByPrompt(prompt) {
  const i = storyboard.shots.findIndex((s) => s.imagePrompt === prompt || s.videoPrompt === prompt);
  return i >= 0 ? i : 0;
}
function shotIndexByTask(taskId) {
  const m = /sim-task-(\d+)/.exec(String(taskId));
  return m ? Number(m[1]) - 1 : 0;
}
providers.generateStoryboard = async () => storyboard;
providers.generateImage = async ({ prompt }) => {
  const i = shotIndexByPrompt(prompt);
  return { url: `sim://image/${i + 1}`, providerUrl: null };
};
providers.createVideoTask = async ({ prompt }) => {
  const i = shotIndexByPrompt(prompt);
  return { taskId: `sim-task-${i + 1}`, provider: 'sim' };
};
providers.pollVideoTask = async ({ taskId }) => ({ status: 'succeeded', videoUrl: `sim://video/${shotIndexByTask(taskId) + 1}` });

media.downloadAsset = async (url, dest) => {
  const m = /^sim:\/\/(image|video)\/(\d+)$/.exec(String(url));
  if (m) {
    const i = Number(m[2]) - 1;
    const isImage = m[1] === 'image';
    const ext = isImage ? '.png' : '.mp4';
    const cached = path.join(tmp, `${m[1]}-${m[2]}${ext}`);
    if (!fs.existsSync(cached)) {
      if (isImage) makeImage(i, cached); else makeVideo(i, cached);
    }
    fs.copyFileSync(cached, dest);
    return dest;
  }
  fs.copyFileSync(url, dest);
  return dest;
};

(async () => {
  console.log('=== 开始模拟生成（本地素材，不消耗 API Key）===');
  const run = await pipeline.start({
    novel, mode: 'full',
    settings: { shotCount: 3, aspect: '9:16', video: { duration: 4 } },
    keys: { llm: 'sim', image: 'sim', video: 'sim' },
  });
  pipeline.subscribe(run.id, (event) => {
    console.log(`[${event.stage}/${event.level}] ${event.message}`);
  });
  const deadline = Date.now() + 240000;
  let state = run;
  while (state.status === 'running' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    state = pipeline.getRun(run.id);
  }
  if (state.status !== 'succeeded') {
    console.error('FAILED:', state.error || 'timeout');
    process.exit(1);
  }
  const finalRel = state.result.files.finalVideo.replace('/media/', `${ROOT}/output/`);
  const size = fs.statSync(finalRel).size;
  console.log('SIM_RUN_OK', JSON.stringify({
    runId: run.id,
    title: storyboard.title,
    shots: state.result.shots.length,
    finalVideoBytes: size,
    mediaPath: state.result.files.finalVideo,
    subtitlePath: state.result.files.subtitles,
  }, null, 2));
})().catch((e) => { console.error('SIM_RUN_FAILED', e.stack || e.message); process.exit(1); });
