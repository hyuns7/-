// FTC 카메라 코치 - 노트북에서 실행하는 중계 서버
//   폰(카메라/음성/채팅)  <->  이 서버  <->  Claude Code(claude CLI)
//                                  └──>  OnBot Java (Control Hub)
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { exec } = require('child_process');
const { WebSocketServer } = require('ws');

const { OnBot } = require('./lib/onbot');
const { ClaudeSession } = require('./lib/claude');
const { lineDiff } = require('./lib/diff');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
for (const d of ['', 'certs', 'backups', 'clips', 'logs']) fs.mkdirSync(path.join(DATA, d), { recursive: true });

// ---------------- 설정 ----------------
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DEFAULT_CONFIG = {
  port: 8443,
  onbotUrl: 'http://192.168.43.1:8080',
  claudeCommand: 'claude',
  model: '',
  requireApproval: true,
  openBrowserOnStart: true,
  observe: {
    liveAnalyzeEverySec: 6,
    liveAnalyzeFrames: 4,
    liveAnalyzeSpacingSec: 0.5,
  },
};
if (!fs.existsSync(CONFIG_PATH)) {
  const first = Object.assign({ pin: String(crypto.randomInt(100000, 1000000)) }, DEFAULT_CONFIG);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(first, null, 2));
}
const config = Object.assign({}, DEFAULT_CONFIG, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
if (!config.pin) config.pin = String(crypto.randomInt(100000, 1000000));
config.pin = String(config.pin);
config.observe = Object.assign({}, DEFAULT_CONFIG.observe, config.observe || {});
if (process.env.FTC_COACH_PORT) config.port = Number(process.env.FTC_COACH_PORT);
if (process.env.FTC_COACH_ONBOT) config.onbotUrl = process.env.FTC_COACH_ONBOT;
if (process.env.FTC_COACH_CLAUDE) config.claudeCommand = process.env.FTC_COACH_CLAUDE;
if (process.env.FTC_COACH_NO_BROWSER) config.openBrowserOnStart = false;

const onbot = new OnBot(config.onbotUrl);

// 폰/노트북이 함께 쓰는 설정
const settings = {
  askPhotos: 1,          // 질문할 때 붙일 사진 수 (0, 1, 3)
  autoPhotoSec: 0,       // 자동 사진 간격 (0 = 끔)
  liveView: false,       // 노트북으로 실시간 영상 보내기
  liveAnalyze: false,    // 라이브 관찰(Claude가 주기적으로 봄)
  facing: 'environment', // 후면 카메라
  autoApproveTuning: false, // 튜닝 값 파일은 승인 없이 저장
};

// ---------------- 로그 / 채팅 기록 ----------------
const chat = []; // 최근 기록 (화면 동기화용)
let chatSeq = 0;
const today = () => new Date().toISOString().slice(0, 10);
function logLine(obj) {
  fs.appendFile(path.join(DATA, 'logs', `chat-${today()}.jsonl`), JSON.stringify(obj) + '\n', () => {});
}
function addChat(entry) {
  entry.id = ++chatSeq;
  entry.t = Date.now();
  chat.push(entry);
  if (chat.length > 300) chat.shift();
  logLine(entry);
  broadcast({ type: 'chat', entry });
  return entry;
}
function sysLog(msg) { console.log(`[${new Date().toLocaleTimeString()}] ${msg}`); }

// ---------------- 카메라 프레임 ----------------
const frames = []; // { t, buf }
const FRAME_KEEP_MS = 30000;
function addFrame(buf) {
  const now = Date.now();
  frames.push({ t: now, buf });
  while (frames.length && now - frames[0].t > FRAME_KEEP_MS) frames.shift();
}
function latestFrameAge() { return frames.length ? Date.now() - frames[frames.length - 1].t : Infinity; }
function pickFrames(count, spacingSec) {
  // 최근 것부터 spacingSec 간격으로 count장 (오래된 것 -> 최근 순서로 돌려줌)
  const out = [];
  if (!frames.length) return out;
  let target = frames[frames.length - 1].t;
  let idx = frames.length - 1;
  for (let k = 0; k < count; k++) {
    while (idx > 0 && frames[idx].t > target) idx--;
    if (out.length && out[out.length - 1] === frames[idx]) break;
    if (frames[idx].t > target + 200 && k > 0) break;
    out.push(frames[idx]);
    target -= spacingSec * 1000;
  }
  return out.reverse();
}
function frameLabel(f, ref) {
  const ago = ((ref - f.t) / 1000).toFixed(1);
  return `${new Date(f.t).toLocaleTimeString('ko-KR')} (${ago}초 전)`;
}

// ---------------- 녹화 클립 ----------------
const clips = new Map(); // id -> { id, dir, frames:[{idx,t,file}], done, note, createdAt, sheet }
function clipSummary(c) {
  const n = c.frames.length;
  const duration = n > 1 ? (c.frames[n - 1].t - c.frames[0].t) / 1000 : 0;
  return { id: c.id, count: n, duration, fps: duration > 0 ? (n - 1) / duration : 0, note: c.note || '', done: c.done, createdAt: c.createdAt };
}
function loadClipFrame(c, f) { return fs.readFileSync(path.join(c.dir, f.file)); }
function pruneClips() {
  const list = [...clips.values()].sort((a, b) => a.createdAt - b.createdAt);
  while (list.length > 20) {
    const c = list.shift();
    clips.delete(c.id);
    fs.rm(c.dir, { recursive: true, force: true }, () => {});
  }
}

// ---------------- Claude Code ----------------
const INTERNAL_TOKEN = crypto.randomBytes(16).toString('hex');
let internalPort = 0;
const WORKSPACE = path.join(ROOT, 'workspace');
const MCP_CONFIG_PATH = path.join(DATA, 'mcp-config.json');

const claude = new ClaudeSession({
  cmd: config.claudeCommand,
  cwd: WORKSPACE,
  mcpConfigPath: MCP_CONFIG_PATH,
  model: config.model,
});
process.env.MCP_TOOL_TIMEOUT = process.env.MCP_TOOL_TIMEOUT || String(40 * 60 * 1000);
process.env.MCP_TIMEOUT = process.env.MCP_TIMEOUT || '30000';

let turnBuffer = []; // 관찰 턴의 답을 모았다가 '-'면 숨김
let lastObserveAt = 0;
let fatalError = null;

claude.on('log', m => sysLog(m));
claude.on('session', id => {
  fs.writeFileSync(path.join(DATA, 'session.txt'), id);
});
claude.on('fatal', m => { fatalError = m; addChat({ role: 'system', text: '⚠️ ' + m }); broadcastState(); });
claude.on('notice', m => addChat({ role: 'system', text: '⚠️ ' + m }));
claude.on('ready', () => { fatalError = null; broadcastState(); });
claude.on('status', () => broadcastState());
claude.on('turn_start', ({ meta }) => { turnBuffer = []; if (meta && meta.kind === 'observe') lastObserveAt = Date.now(); });
claude.on('text', ({ text, meta }) => {
  if (meta && meta.kind === 'observe') { turnBuffer.push(text); return; }
  addChat({ role: 'claude', text });
});
claude.on('tool', ({ name, input }) => {
  const short = name.replace(/^mcp__ftc__/, '');
  const labels = {
    onbot_list_files: '📂 OnBot 파일 목록 보는 중',
    onbot_read_file: '📄 파일 읽는 중',
    onbot_edit_file: '✏️ 코드 수정안 만드는 중',
    onbot_write_file: '✏️ 파일 쓰는 중',
    onbot_build: '🔨 빌드 중',
    camera_look: '📷 카메라 보는 중',
    clip_list: '🎬 클립 목록 보는 중',
    clip_frames: '🎞 녹화 프레임 보는 중',
  };
  let detail = '';
  if (input && input.path) detail = ' ' + String(input.path).split('/').pop();
  if (short === 'clip_frames' && input) detail = ` ${input.start_sec ?? 0}~${input.end_sec ?? '끝'}초`;
  addChat({ role: 'tool', text: (labels[short] || '🔧 ' + short) + detail });
});
claude.on('turn_end', ({ meta, error }) => {
  if (meta && meta.kind === 'observe') {
    const t = turnBuffer.join('\n').trim();
    if (!t || t === '-' || t === '—' || /^-+$/.test(t)) broadcast({ type: 'observe_quiet', t: Date.now() });
    else addChat({ role: 'claude', text: t, observe: true });
  }
  if (error && !(meta && meta.kind === 'observe' && /interrupt/i.test(error))) {
    addChat({ role: 'system', text: '⚠️ ' + error });
  }
  turnBuffer = [];
});

function imageBlock(buf) {
  return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') } };
}

function askClaude({ text, photos, clipId, from }) {
  const content = [];
  const now = Date.now();
  let header = `[팀 질문${from ? ' - ' + from : ''}] ${text || '(사진만 보냄)'}`;
  const notes = [];
  if (photos > 0) {
    if (latestFrameAge() < 5000) {
      const fs_ = pickFrames(photos, 1);
      notes.push(`카메라 사진 ${fs_.length}장(1초 간격, 마지막이 지금).`);
      fs_.forEach(f => { content.push({ type: 'text', text: '사진 ' + frameLabel(f, now) }); content.push(imageBlock(f.buf)); });
    } else notes.push('(카메라가 꺼져 있어서 사진 없음)');
  }
  if (clipId && clips.has(clipId)) {
    const c = clips.get(clipId);
    const s = clipSummary(c);
    notes.push(`녹화 클립 ${c.id}: ${s.duration.toFixed(2)}초, ${s.count}프레임(약 ${s.fps.toFixed(0)}fps). 아래는 16칸 요약(왼쪽 위부터 시간 순, 칸마다 시간 표시). 자세히 볼 구간은 clip_frames로 꺼내 보세요.`);
    if (c.sheet) content.push(imageBlock(c.sheet));
  }
  content.unshift({ type: 'text', text: header + (notes.length ? '\n' + notes.join('\n') : '') });
  claude.dropQueued(m => m.kind === 'observe');
  claude.send(content, { kind: 'ask' });
}

function observeTick() {
  if (fatalError) return;
  const st = claude.state();
  if (st.busy || st.queued) return;
  if (pendingApprovals.size) return;
  if (cameraClients() === 0 || latestFrameAge() > 3000) return;
  const now = Date.now();
  let count = 0, spacing = 1, why = '';
  if (settings.liveAnalyze && now - lastObserveAt >= config.observe.liveAnalyzeEverySec * 1000) {
    count = config.observe.liveAnalyzeFrames; spacing = config.observe.liveAnalyzeSpacingSec; why = '라이브 관찰';
  } else if (settings.autoPhotoSec > 0 && now - lastObserveAt >= settings.autoPhotoSec * 1000) {
    count = 1; why = `자동 사진(${settings.autoPhotoSec}초마다)`;
  }
  if (!count) return;
  const fs_ = pickFrames(count, spacing);
  if (!fs_.length) return;
  lastObserveAt = now;
  const content = [{
    type: 'text',
    text: `[관찰 - ${why}] 사진 ${fs_.length}장${fs_.length > 1 ? ` (${spacing}초 간격, 마지막이 지금)` : ''}. ` +
      '지난번과 비교해 새로 보이는 문제, 위험, 팀에게 알려야 할 게 있으면 1~2문장으로 말하세요. 없으면 "-" 한 글자만 답하세요.',
  }];
  fs_.forEach(f => { content.push({ type: 'text', text: frameLabel(f, now) }); content.push(imageBlock(f.buf)); });
  claude.send(content, { kind: 'observe' });
}
setInterval(observeTick, 1000);

// ---------------- 코드 승인 ----------------
const pendingApprovals = new Map(); // id -> { resolve, info }

async function proposeSave({ path: p, content, reason }) {
  const filePath = OnBot.normalizePath(p);
  let old = '';
  let isNew = false;
  try { old = await onbot.readFile(filePath); } catch (e) {
    const files = await onbot.listFiles(); // 연결 문제면 여기서 에러
    if (files.includes(filePath)) throw e;
    isNew = true;
  }
  if (!isNew && old.replace(/\r\n/g, '\n') === String(content).replace(/\r\n/g, '\n')) {
    return { message: '바뀐 내용이 없어 저장하지 않았습니다.' };
  }
  const diff = lineDiff(old, content);
  const id = crypto.randomBytes(6).toString('hex');
  const info = { id, path: filePath, reason: reason || '', isNew, diff, t: Date.now() };

  let decision;
  const autoOk = filePath === TUNE_PATH && settings.autoApproveTuning;
  if (config.requireApproval && !autoOk) {
    addChat({ role: 'system', text: `📝 코드 수정 승인 요청: ${filePath.split('/').pop()} (+${diff.added} −${diff.removed}) — ${reason || ''}` });
    decision = await new Promise(resolve => {
      pendingApprovals.set(id, { resolve, info });
      broadcast({ type: 'approval', info });
      broadcastState();
    });
    pendingApprovals.delete(id);
    broadcast({ type: 'approval_done', id, ok: decision.ok });
    broadcastState();
  } else decision = { ok: true };

  if (!decision.ok) {
    addChat({ role: 'system', text: `❌ 거절됨: ${filePath.split('/').pop()}${decision.comment ? ' — ' + decision.comment : ''}` });
    return { message: `팀이 이 수정을 거절했습니다.${decision.comment ? ' 이유: ' + decision.comment : ' (이유 없음)'} 저장하지 않았습니다.` };
  }
  if (!isNew) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const bname = `${stamp}__${filePath.replace(/^\/src\//, '').replace(/\//g, '~')}`;
    fs.writeFileSync(path.join(DATA, 'backups', bname), old);
  }
  await onbot.saveFile(filePath, content);
  addChat({ role: 'system', text: `✅ 저장됨: ${filePath.split('/').pop()}${isNew ? ' (새 파일)' : ' (이전 내용은 백업됨)'}` });
  return { message: `승인되어 저장했습니다: ${filePath}${decision.comment ? ' (팀 메모: ' + decision.comment + ')' : ''}. 빌드는 onbot_build로 하세요.` };
}

// ---------------- 튜닝 값 파일 (빌드 없이 값 바꾸기) ----------------
const TUNE_PATH = '/src/tuning/values.properties';

async function tuneSet(values, reason) {
  const keys = Object.keys(values || {});
  if (!keys.length) throw new Error('바꿀 값이 없습니다.');
  for (const k of keys) {
    if (!/^[A-Za-z_][\w.]*$/.test(k)) throw new Error(`이름 "${k}"는 쓸 수 없습니다 (영문/숫자/_ 만).`);
    const v = values[k];
    if (v !== null && !['number', 'boolean', 'string'].includes(typeof v)) throw new Error(`"${k}" 값은 숫자/true/false/글자만 됩니다.`);
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`"${k}" 값이 숫자가 아닙니다.`);
    if (typeof v === 'string' && /[\r\n]/.test(v)) throw new Error(`"${k}" 값에 줄바꿈은 안 됩니다.`);
  }
  let old = '';
  try { old = await onbot.readFile(TUNE_PATH); } catch {
    const files = await onbot.listFiles();
    if (files.includes(TUNE_PATH)) throw new Error('값 파일을 읽지 못했습니다.');
    old = '# FTC 카메라 코치 튜닝 값 (로봇 코드에서 Tune.get("이름", 기본값)으로 읽음)\n# 값을 다 찾으면 코드 상수에 확정해 넣으세요.\n_version=0\n';
  }
  const lines = old.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const keyOf = l => { const m = l.match(/^\s*([^#!\s=:][^=:\s]*)\s*[=:]/); return m ? m[1] : null; };
  const fmt = v => (typeof v === 'string' ? v.replace(/\\/g, '\\\\') : String(v));
  let ver = 0;
  const verLine = lines.findIndex(l => keyOf(l) === '_version');
  if (verLine >= 0) ver = parseInt(lines[verLine].split(/[=:]/)[1], 10) || 0;
  for (const k of keys) {
    const idx = lines.findIndex(l => keyOf(l) === k);
    if (values[k] === null) { if (idx >= 0) lines.splice(idx, 1); continue; }
    const line = `${k}=${fmt(values[k])}`;
    if (idx >= 0) lines[idx] = line; else lines.push(line);
  }
  const vIdx = lines.findIndex(l => keyOf(l) === '_version');
  if (vIdx >= 0) lines[vIdx] = `_version=${ver + 1}`; else lines.push(`_version=${ver + 1}`);
  const content = lines.join('\n') + '\n';
  const summary = keys.map(k => `${k}=${values[k] === null ? '(삭제)' : values[k]}`).join(', ');
  const r = await proposeSave({ path: TUNE_PATH, content, reason: `튜닝 값: ${summary}${reason ? ' — ' + reason : ''}` });
  if (/^승인되어/.test(r.message)) {
    r.message = `튜닝 값 저장됨 (v${ver + 1}): ${summary}. 빌드는 필요 없습니다. 코드가 loop에서 Tune.update()를 부르면 바로, 아니면 다음 INIT에서 적용됩니다.`;
  }
  return r;
}

function listBackups() {
  return fs.readdirSync(path.join(DATA, 'backups')).filter(f => f.includes('__')).sort().reverse().slice(0, 100).map(f => {
    const [stamp, rest] = f.split('__');
    return { file: f, time: stamp.replace(/T/, ' ').replace(/-(\d\d)-(\d\d)$/, ':$1:$2'), path: '/src/' + rest.replace(/~/g, '/') };
  });
}

// ---------------- 내부 API (MCP 도구 전용, 127.0.0.1) ----------------
function readJson(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const internal = http.createServer(async (req, res) => {
  if (req.headers['x-token'] !== INTERNAL_TOKEN) return sendJson(res, 403, { error: 'forbidden' });
  try {
    const body = req.method === 'POST' ? await readJson(req) : {};
    const url = new URL(req.url, 'http://x');
    switch (url.pathname) {
      case '/i/onbot/list': return sendJson(res, 200, { files: await onbot.listFiles() });
      case '/i/onbot/read': {
        const p = OnBot.normalizePath(body.path);
        return sendJson(res, 200, { path: p, content: await onbot.readFile(p) });
      }
      case '/i/onbot/propose': return sendJson(res, 200, await proposeSave(body));
      case '/i/onbot/build': {
        addChat({ role: 'system', text: '🔨 OnBot Java 빌드 시작' });
        const r = await onbot.build();
        const errs = (r.log.match(/error/gi) || []).length;
        addChat({ role: 'system', text: r.successful ? '✅ 빌드 성공' : `❌ 빌드 실패 (오류 ${errs}개)`, detail: r.successful ? undefined : r.log.slice(-3000) });
        return sendJson(res, 200, r);
      }
      case '/i/tune/get': {
        let content = null;
        try { content = await onbot.readFile(TUNE_PATH); } catch {
          const files = await onbot.listFiles();
          if (files.includes(TUNE_PATH)) throw new Error('값 파일을 읽지 못했습니다.');
        }
        const files = await onbot.listFiles();
        return sendJson(res, 200, { exists: content !== null, content, helperInstalled: files.some(f => f.endsWith('/Tune.java')) });
      }
      case '/i/tune/set': return sendJson(res, 200, await tuneSet(body.values || {}, body.reason));
      case '/i/tune/install': {
        const src = fs.readFileSync(path.join(ROOT, 'java', 'Tune.java'), 'utf8');
        const files = await onbot.listFiles();
        const existing = files.find(f => f.endsWith('/Tune.java'));
        const target = existing || '/src/org/firstinspires/ftc/teamcode/Tune.java';
        const r = await proposeSave({ path: target, content: src, reason: 'Tune.java 설치 (빌드 없이 값 바꾸기 도우미)' });
        return sendJson(res, 200, r);
      }
      case '/i/camera': {
        const age = latestFrameAge();
        if (age === Infinity) return sendJson(res, 200, { note: '카메라가 켜져 있지 않습니다. 팀에게 폰에서 카메라를 켜 달라고 하세요.', frames: [] });
        const count = Math.max(1, Math.min(8, Number(body.count) || 1));
        const spacing = Math.max(0.1, Math.min(5, Number(body.spacing_sec) || 1));
        const now = Date.now();
        const fs_ = pickFrames(count, spacing);
        broadcast({ type: 'flash' });
        return sendJson(res, 200, {
          note: `사진 ${fs_.length}장${age > 5000 ? ` (주의: 마지막 사진이 ${(age / 1000).toFixed(0)}초 전 것, 카메라가 멈췄을 수 있음)` : ''}`,
          frames: fs_.map(f => ({ label: frameLabel(f, now), b64: f.buf.toString('base64') })),
        });
      }
      case '/i/clips': return sendJson(res, 200, { clips: [...clips.values()].filter(c => c.done).sort((a, b) => b.createdAt - a.createdAt).map(clipSummary) });
      case '/i/clip_frames': {
        const c = clips.get(String(body.clip_id || ''));
        if (!c) return sendJson(res, 200, { error: '그런 클립이 없습니다. clip_list로 확인하세요.' });
        const n = c.frames.length;
        if (!n) return sendJson(res, 200, { error: '클립에 프레임이 없습니다.' });
        const t0 = c.frames[0].t;
        const dur = (c.frames[n - 1].t - t0) / 1000;
        let s = Number.isFinite(body.start_sec) ? body.start_sec : 0;
        let e = Number.isFinite(body.end_sec) ? body.end_sec : dur;
        s = Math.max(0, Math.min(dur, s)); e = Math.max(s, Math.min(dur, e));
        const inRange = c.frames.filter(f => (f.t - t0) / 1000 >= s - 1e-6 && (f.t - t0) / 1000 <= e + 1e-6);
        const max = Math.max(1, Math.min(16, Number(body.max_frames) || 8));
        let chosen = inRange;
        if (inRange.length > max) {
          chosen = [];
          for (let k = 0; k < max; k++) chosen.push(inRange[Math.round(k * (inRange.length - 1) / (max - 1 || 1))]);
          chosen = [...new Set(chosen)];
        }
        broadcast({ type: 'clip_focus', clipId: c.id, start: s, end: e });
        return sendJson(res, 200, {
          note: `클립 ${c.id} ${s.toFixed(3)}~${e.toFixed(3)}초: 구간 안 ${inRange.length}프레임 중 ${chosen.length}장 (클립 전체 ${dur.toFixed(2)}초, ${n}프레임)`,
          frames: chosen.map(f => ({ label: `프레임 #${f.idx} t=${((f.t - t0) / 1000).toFixed(3)}초`, b64: loadClipFrame(c, f).toString('base64') })),
        });
      }
      default: return sendJson(res, 404, { error: 'not found' });
    }
  } catch (e) {
    sysLog('내부 API 오류: ' + e.message);
    return sendJson(res, 200, { error: e.message });
  }
});

// ---------------- 웹 서버 (폰/노트북 화면) ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

// ---------------- 접속 PIN ----------------
function isLocal(req) {
  const a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function hasPin(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)coach_pin=(\d+)/);
  return !!m && m[1] === config.pin;
}
function authorized(req) { return isLocal(req) || hasPin(req); }
const PIN_PAGE = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FTC 코치 - PIN</title><style>body{background:#111418;color:#e8edf2;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
form{display:flex;flex-direction:column;gap:12px;align-items:center}input{font-size:28px;width:200px;text-align:center;padding:8px;border-radius:10px;border:1px solid #2e3742;background:#1a1f26;color:#fff}
button{font-size:18px;padding:10px 24px;border-radius:10px;border:none;background:#3d8bfd;color:#fff}p{color:#8b97a5;text-align:center}</style></head>
<body><form method="GET"><h2>FTC 카메라 코치</h2><p>노트북 검은 창(서버)에 나온<br>6자리 PIN을 입력하세요</p><input name="pin" inputmode="numeric" maxlength="6" autofocus><button>들어가기</button>__ERR__</form></body></html>`;

async function handleWeb(req, res) {
  const url = new URL(req.url, 'https://x');
  const p = url.pathname;
  try {
    const qpin = url.searchParams.get('pin');
    if (qpin !== null) {
      if (qpin === config.pin) {
        url.searchParams.delete('pin');
        res.writeHead(302, { 'Set-Cookie': `coach_pin=${config.pin}; Path=/; Max-Age=31536000; Secure; SameSite=Strict`, Location: url.pathname + (url.search || '') });
        return res.end();
      }
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PIN_PAGE.replace('__ERR__', '<p style="color:#ffb4ae">PIN이 틀렸습니다</p>'));
    }
    if (!authorized(req)) {
      if (p.startsWith('/api/')) return sendJson(res, 401, { error: 'PIN 필요' });
      if (p === '/' || p === '/view' || p === '/phone' || p.endsWith('.html')) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(PIN_PAGE.replace('__ERR__', ''));
      }
      if (!/\.(css|js|png|svg)$/.test(p)) { res.writeHead(401); return res.end(); }
    }
    // 클립 업로드: POST /api/clip/<id>/frame?idx=&t=   POST /api/clip/<id>/sheet   POST /api/clip/<id>/done
    let m;
    if ((m = p.match(/^\/api\/clip\/([\w-]{4,40})\/(frame|sheet|done)$/)) && req.method === 'POST') {
      const id = m[1];
      let c = clips.get(id);
      if (!c) {
        const dir = path.join(DATA, 'clips', id);
        fs.mkdirSync(dir, { recursive: true });
        c = { id, dir, frames: [], done: false, note: '', createdAt: Date.now(), sheet: null };
        clips.set(id, c);
        pruneClips();
      }
      if (m[2] === 'frame') {
        const buf = await readBody(req, 3 * 1024 * 1024);
        const idx = Number(url.searchParams.get('idx'));
        const t = Number(url.searchParams.get('t'));
        const file = `f${String(idx).padStart(4, '0')}.jpg`;
        fs.writeFileSync(path.join(c.dir, file), buf);
        c.frames.push({ idx, t, file });
        return sendJson(res, 200, { ok: true });
      }
      if (m[2] === 'sheet') {
        c.sheet = await readBody(req, 5 * 1024 * 1024);
        fs.writeFileSync(path.join(c.dir, 'sheet.jpg'), c.sheet);
        return sendJson(res, 200, { ok: true });
      }
      const body = await readJson(req);
      c.frames.sort((a, b) => a.idx - b.idx);
      c.done = true;
      c.note = String(body.note || '').slice(0, 200);
      const s = clipSummary(c);
      addChat({ role: 'system', text: `🎬 녹화 클립 올라옴: ${s.duration.toFixed(1)}초, ${s.count}프레임 (약 ${s.fps.toFixed(0)}fps)`, clipId: id });
      broadcast({ type: 'clips', clips: [...clips.values()].filter(x => x.done).map(clipSummary) });
      return sendJson(res, 200, { ok: true, clip: s });
    }
    if ((m = p.match(/^\/api\/clip\/([\w-]{4,40})\/(\d+)\.jpg$/))) {
      const c = clips.get(m[1]);
      const f = c && c.frames.find(x => x.idx === Number(m[2]));
      if (!f) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' });
      return res.end(loadClipFrame(c, f));
    }
    if ((m = p.match(/^\/api\/clip\/([\w-]{4,40})$/))) {
      const c = clips.get(m[1]);
      if (!c) return sendJson(res, 404, { error: 'no clip' });
      return sendJson(res, 200, { clip: clipSummary(c), frames: c.frames.map(f => ({ idx: f.idx, t: f.t - c.frames[0].t })) });
    }
    if (p === '/api/backups') return sendJson(res, 200, { backups: listBackups() });
    if (p === '/api/restore' && req.method === 'POST') {
      const body = await readJson(req);
      const b = listBackups().find(x => x.file === body.file);
      if (!b) return sendJson(res, 404, { error: '백업을 찾을 수 없습니다.' });
      const content = fs.readFileSync(path.join(DATA, 'backups', b.file), 'utf8');
      // 지금 내용도 백업해 둔다
      try {
        const cur = await onbot.readFile(b.path);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        fs.writeFileSync(path.join(DATA, 'backups', `${stamp}__${b.path.replace(/^\/src\//, '').replace(/\//g, '~')}`), cur);
      } catch {}
      await onbot.saveFile(b.path, content);
      addChat({ role: 'system', text: `↩️ 되돌림: ${b.path.split('/').pop()} → ${b.time} 버전 (빌드는 아직 안 함)` });
      claude.send([{ type: 'text', text: `[알림] 팀이 ${b.path} 파일을 ${b.time} 백업 버전으로 되돌렸습니다(빌드 전). 이후 수정은 이 내용을 기준으로 하세요. 답은 짧게 확인만 하세요.` }], { kind: 'notice' });
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/info') {
      return sendJson(res, 200, { urls: phoneUrls(), onbotUrl: config.onbotUrl, pin: isLocal(req) ? config.pin : undefined });
    }

    // 정적 파일
    let file = p === '/' || p === '/view' || p === '/phone' ? '/index.html' : p;
    file = path.normalize(file).replace(/^([/\\])+/, '');
    const full = path.join(ROOT, 'public', file);
    if (!full.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  } catch (e) {
    sysLog('웹 오류: ' + e.message);
    sendJson(res, 500, { error: e.message });
  }
}

// ---------------- WebSocket ----------------
let wss;
function broadcast(msg) {
  if (!wss) return;
  const s = JSON.stringify(msg);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(s);
}
function cameraClients() {
  if (!wss) return 0;
  let n = 0; for (const ws of wss.clients) if (ws.role === 'camera' && ws.cameraOn) n++; return n;
}
let onbotState = { ok: null, ms: null, error: null };
function stateMsg() {
  const viewers = wss ? [...wss.clients].filter(w => w.role === 'viewer').length : 0;
  return {
    type: 'state',
    claude: claude.state(),
    fatal: fatalError,
    onbot: onbotState,
    camera: { on: cameraClients() > 0, age: latestFrameAge() === Infinity ? null : latestFrameAge() },
    viewers,
    settings,
    pending: [...pendingApprovals.values()].map(p => p.info),
    requireApproval: config.requireApproval,
  };
}
function broadcastState() { broadcast(stateMsg()); }

function setupWs(server) {
  wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 * 1024, verifyClient: ({ req }) => authorized(req) });
  wss.on('connection', ws => {
    ws.role = 'viewer';
    ws.cameraOn = false;
    ws.send(JSON.stringify({ type: 'history', chat: chat.slice(-150), clips: [...clips.values()].filter(c => c.done).map(clipSummary) }));
    ws.send(JSON.stringify(stateMsg()));
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        // 카메라 프레임(JPEG)
        addFrame(Buffer.from(data));
        if (settings.liveView) {
          for (const v of wss.clients) {
            if (v !== ws && v.readyState === 1 && v.role === 'viewer' && v.bufferedAmount < 400000) v.send(data, { binary: true });
          }
        }
        return;
      }
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      switch (msg.type) {
        case 'hello':
          ws.role = msg.role === 'camera' ? 'camera' : 'viewer';
          ws.device = String(msg.device || '').slice(0, 30);
          broadcastState();
          break;
        case 'camera':
          ws.cameraOn = !!msg.on;
          broadcastState();
          break;
        case 'ask':
          if (!msg.text && !msg.photos && !msg.clipId) return;
          addChat({ role: 'user', text: msg.text || (msg.clipId ? '(녹화 클립을 봐 줘)' : '(사진을 봐 줘)'), from: ws.role === 'camera' ? '폰' : '노트북', photos: msg.photos || 0, clipId: msg.clipId });
          askClaude({ text: msg.text, photos: Number(msg.photos) || 0, clipId: msg.clipId, from: ws.role === 'camera' ? '폰' : '노트북' });
          break;
        case 'settings':
          for (const k of Object.keys(settings)) if (k in (msg.settings || {})) settings[k] = msg.settings[k];
          settings.autoApproveTuning = !!settings.autoApproveTuning;
          settings.liveView = !!settings.liveView;
          settings.liveAnalyze = !!settings.liveAnalyze;
          settings.askPhotos = [0, 1, 3].includes(Number(settings.askPhotos)) ? Number(settings.askPhotos) : 1;
          settings.autoPhotoSec = Math.max(0, Number(settings.autoPhotoSec) || 0);
          if (settings.autoPhotoSec && settings.autoPhotoSec < 3) settings.autoPhotoSec = 3;
          broadcastState();
          break;
        case 'approve': {
          const p = pendingApprovals.get(msg.id);
          if (p) p.resolve({ ok: !!msg.ok, comment: String(msg.comment || '').slice(0, 500) });
          break;
        }
        case 'interrupt':
          for (const p of pendingApprovals.values()) p.resolve({ ok: false, comment: '팀이 중지 버튼을 눌렀습니다.' });
          claude.interrupt();
          addChat({ role: 'system', text: '🛑 중지' });
          break;
        case 'new_conversation':
          for (const p of pendingApprovals.values()) p.resolve({ ok: false, comment: '새 대화 시작' });
          claude.restart(true);
          try { fs.unlinkSync(path.join(DATA, 'session.txt')); } catch {}
          addChat({ role: 'system', text: '🆕 새 대화를 시작했습니다.' });
          break;
      }
    });
    ws.on('close', () => broadcastState());
  });
  // 상태 주기적으로
  setInterval(broadcastState, 2000);
}

async function pollOnbot() {
  try { const ms = await onbot.ping(); onbotState = { ok: true, ms, error: null }; }
  catch (e) { onbotState = { ok: false, ms: null, error: e.message }; }
}
setInterval(pollOnbot, 5000);

// ---------------- 주소 / 인증서 ----------------
function localIPv4s() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
  }
  return out;
}
const VIRTUAL_RE = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|Loopback|Tailscale|ZeroTier|docker|br-|veth/i;
function phoneUrls() {
  // 폰이 접속할 만한 주소 순서: USB 테더링(실제 어댑터, 로봇망 아님) → 로봇 Wi-Fi(192.168.43.x) → 나머지(가상 어댑터)
  const score = a => (VIRTUAL_RE.test(a.name) ? 2 : a.address.startsWith('192.168.43.') ? 1 : 0);
  return localIPv4s().sort((x, y) => score(x) - score(y))
    .map(a => ({ name: a.name, url: `https://${a.address}:${config.port}/`, virtual: VIRTUAL_RE.test(a.name) }));
}

async function getCert() {
  const ips = localIPv4s().map(a => a.address);
  const certPath = path.join(DATA, 'certs', 'cert.pem');
  const keyPath = path.join(DATA, 'certs', 'key.pem');
  const ipsPath = path.join(DATA, 'certs', 'ips.json');
  let oldIps = [];
  try { oldIps = JSON.parse(fs.readFileSync(ipsPath, 'utf8')); } catch {}
  if (fs.existsSync(certPath) && fs.existsSync(keyPath) && ips.every(ip => oldIps.includes(ip))) {
    return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  }
  const selfsigned = require('selfsigned');
  const allIps = [...new Set(['127.0.0.1', ...ips, ...oldIps])];
  const notAfter = new Date(); notAfter.setFullYear(notAfter.getFullYear() + 5);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'FTC Camera Coach' }], {
    keySize: 2048, algorithm: 'sha256', notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, ...allIps.map(ip => ({ type: 7, ip }))] },
    ],
  });
  fs.writeFileSync(certPath, pems.cert);
  fs.writeFileSync(keyPath, pems.private);
  fs.writeFileSync(ipsPath, JSON.stringify(allIps));
  return { cert: pems.cert, key: pems.private };
}

// ---------------- 시작 ----------------
async function main() {
  // 내부 API
  await new Promise(r => internal.listen(0, '127.0.0.1', r));
  internalPort = internal.address().port;
  fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify({
    mcpServers: {
      ftc: {
        type: 'stdio',
        command: process.execPath,
        args: [path.join(ROOT, 'mcp', 'ftc-tools.js')],
        env: { FTC_COACH_INTERNAL: `http://127.0.0.1:${internalPort}`, FTC_COACH_TOKEN: INTERNAL_TOKEN },
      },
    },
  }, null, 2));

  const { cert, key } = await getCert();
  const server = https.createServer({ cert, key }, handleWeb);
  setupWs(server);
  await new Promise((resolve, reject) => {
    server.once('error', err => {
      if (err.code === 'EADDRINUSE') reject(new Error(`포트 ${config.port}를 이미 쓰고 있습니다. 서버가 이미 켜져 있는지 확인하거나 config.json의 port를 바꾸세요.`));
      else reject(err);
    });
    server.listen(config.port, '0.0.0.0', resolve);
  });

  // 이전 대화 이어가기
  try { claude.sessionId = fs.readFileSync(path.join(DATA, 'session.txt'), 'utf8').trim() || null; } catch {}
  claude.start();
  pollOnbot();

  console.log('');
  console.log('==============================================');
  console.log('  FTC 카메라 코치 서버가 켜졌습니다');
  console.log('==============================================');
  console.log(`  노트북 화면:  https://localhost:${config.port}/view`);
  console.log('  폰에서 열 주소 (같은 네트워크/USB 테더링):');
  const urls = phoneUrls();
  urls.forEach(u => console.log(`    ${u.url}    (${u.name})`));
  console.log(`  접속 PIN:     ${config.pin}   (QR로 열면 자동 입력)`);
  console.log(`  OnBot Java:   ${config.onbotUrl}`);
  console.log('  끄려면 이 창에서 Ctrl+C');
  console.log('==============================================');
  const best = urls[0];
  if (best) {
    try {
      require('qrcode-terminal').generate(best.url + '?pin=' + config.pin, { small: true }, q => {
        console.log(`\n  폰 카메라로 찍으면 열립니다: ${best.url}\n` + q);
      });
    } catch {}
  }
  if (config.openBrowserOnStart && process.platform === 'win32') {
    exec(`start "" "https://localhost:${config.port}/view"`);
  }
}

process.on('SIGINT', () => { claude.stop(); process.exit(0); });
process.on('uncaughtException', e => sysLog('오류: ' + (e && e.stack || e)));
process.on('unhandledRejection', e => sysLog('오류: ' + (e && e.stack || e)));

main().catch(e => { console.error('\n시작 실패: ' + e.message); process.exit(1); });
