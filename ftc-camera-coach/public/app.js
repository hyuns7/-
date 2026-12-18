// FTC 카메라 코치 - 폰(카메라) / 노트북(/view) 공용 화면
'use strict';

const $ = id => document.getElementById(id);
const ROLE = location.pathname.startsWith('/view') ? 'viewer' : 'camera';
document.body.classList.add(ROLE);
$('roleLabel').textContent = ROLE === 'camera' ? '· 폰 카메라' : '· 노트북 화면';

const store = {
  get(k, d) { try { const v = localStorage.getItem('coach.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('coach.' + k, JSON.stringify(v)); } catch {} },
};

let ws = null;
let state = null;
let settings = {};
let cameraOn = false;
let stream = null;
let attachedClip = null;
let lastApprovalShown = null;
let thinkingEl = null;
const clipsById = new Map();

// ---------------- 연결 ----------------
function connect() {
  ws = new WebSocket(`wss://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'hello', role: ROLE, device: navigator.userAgent.slice(0, 30) }));
    if (cameraOn) ws.send(JSON.stringify({ type: 'camera', on: true }));
  };
  ws.onclose = () => {
    setChip('chipClaude', '서버 끊김', 'bad');
    fetch('/api/info').then(r => { if (r.status === 401) location.reload(); }).catch(() => {});
    setTimeout(connect, 1500);
  };
  ws.onmessage = ev => {
    if (typeof ev.data !== 'string') { showRemoteFrame(ev.data); return; }
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'history':
        $('log').innerHTML = '';
        msg.chat.forEach(e => renderEntry(e, true));
        (msg.clips || []).forEach(c => clipsById.set(c.id, c));
        scrollLog(true);
        break;
      case 'chat': renderEntry(msg.entry); break;
      case 'state': applyState(msg); break;
      case 'approval': showApproval(msg.info); break;
      case 'approval_done': if (lastApprovalShown === msg.id) hideApproval(); break;
      case 'observe_quiet': pulseObserve(); break;
      case 'flash': flash(); break;
      case 'clips': (msg.clips || []).forEach(c => clipsById.set(c.id, c)); break;
      case 'clip_focus': if (!$('clipViewer').classList.contains('hidden') && cv.id === msg.clipId) cvSeekTime(msg.start); break;
    }
  };
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// ---------------- 상태 표시 ----------------
function setChip(id, text, cls) { const el = $(id); el.textContent = text; el.className = 'chip ' + (cls || ''); }
function applyState(s) {
  state = s;
  settings = s.settings;
  const c = s.claude;
  if (s.fatal) setChip('chipClaude', 'Claude 오류', 'bad');
  else if (!c.running) setChip('chipClaude', 'Claude 시작 중', 'busy');
  else if (c.busy) setChip('chipClaude', c.kind === 'observe' ? 'Claude 관찰 중' : 'Claude 생각 중', 'busy');
  else setChip('chipClaude', 'Claude 대기', 'ok');
  if (s.pending && s.pending.length) setChip('chipClaude', '승인 기다림', 'busy');

  if (s.onbot.ok === true) setChip('chipOnbot', `로봇 연결 ${s.onbot.ms}ms`, 'ok');
  else if (s.onbot.ok === false) { setChip('chipOnbot', '로봇 연결 안 됨', 'bad'); $('chipOnbot').title = s.onbot.error || ''; }

  if (s.camera.on && s.camera.age !== null && s.camera.age < 4000) setChip('chipCam', ROLE === 'viewer' && settings.liveView ? '카메라 라이브' : '카메라 켜짐', 'ok');
  else setChip('chipCam', '카메라 꺼짐', 'bad');

  // 생각 중 표시
  const showThinking = c.busy && c.kind !== 'observe';
  if (showThinking && !thinkingEl) { thinkingEl = document.createElement('div'); thinkingEl.className = 'thinking'; thinkingEl.textContent = 'Claude가 생각 중'; $('log').appendChild(thinkingEl); scrollLog(); }
  if (!showThinking && thinkingEl) { thinkingEl.remove(); thinkingEl = null; }

  // 설정 반영
  $('askPhotos').value = String(settings.askPhotos);
  if (![...$('autoPhoto').options].some(o => o.value === String(settings.autoPhotoSec))) {
    const o = document.createElement('option'); o.value = String(settings.autoPhotoSec); o.textContent = settings.autoPhotoSec + '초마다'; $('autoPhoto').appendChild(o);
  }
  $('autoPhoto').value = String(settings.autoPhotoSec);
  $('liveViewBtn').classList.toggle('on', !!settings.liveView);
  $('liveAnalyzeBtn').classList.toggle('on', !!settings.liveAnalyze);
  $('autoTuneChk').checked = !!settings.autoApproveTuning;

  // 승인 대기 중인데 창이 닫혀 있으면 다시 띄움
  if (s.pending && s.pending.length && $('approval').classList.contains('hidden')) showApproval(s.pending[0]);
  if ((!s.pending || !s.pending.length) && !$('approval').classList.contains('hidden')) hideApproval();

  // 노트북 화면: 영상 안내
  if (ROLE === 'viewer') {
    const live = settings.liveView && s.camera.on;
    $('remote').style.display = live && remoteHasFrame ? 'block' : 'none';
    $('placeholder').style.display = live && remoteHasFrame ? 'none' : 'flex';
    $('phText').innerHTML = !s.camera.on
      ? '폰에서 카메라를 켜 주세요.<br><span class="muted">폰 주소는 ☰ 메뉴에 있습니다.</span>'
      : (settings.liveView ? '영상 받는 중…' : '📡 라이브 영상을 켜면 폰 화면이 여기 보입니다.');
  }
  // 폰: 전송 속도 조절
  if (ROLE === 'camera') scheduleCapture();
}
function pushSettings(patch) { send({ type: 'settings', settings: Object.assign({}, settings, patch) }); }

// ---------------- 채팅 표시 ----------------
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function md(text) {
  const parts = String(text).split(/```(?:\w+)?\n?([\s\S]*?)```/g);
  return parts.map((p, i) => {
    if (i % 2 === 1) return `<pre><code>${esc(p.replace(/\n$/, ''))}</code></pre>`;
    return esc(p)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/^#{1,4} (.+)$/gm, '<b>$1</b>')
      .replace(/\n/g, '<br>');
  }).join('');
}
function scrollLog(force) {
  const log = $('log');
  const near = log.scrollHeight - log.scrollTop - log.clientHeight < 160;
  if (force || near) requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
}
function renderEntry(e, fromHistory) {
  const el = document.createElement('div');
  el.className = 'msg ' + e.role + (e.observe ? ' observe' : '');
  let html = '';
  if (e.role === 'user') {
    html = `<div class="meta">${esc(e.from || '')}${e.photos ? ` · 📷${e.photos}` : ''}${e.clipId ? ' · 🎬클립' : ''}</div>` + md(e.text);
  } else if (e.role === 'claude') {
    html = (e.observe ? '<div class="meta">👀 관찰</div>' : '') + md(e.text);
  } else {
    html = esc(e.text);
    if (e.clipId) html += ` <span class="cliplink" data-clip="${esc(e.clipId)}">보기</span>`;
    if (e.detail) html += `<details><summary>자세히</summary><pre>${esc(e.detail)}</pre></details>`;
  }
  el.innerHTML = html;
  const link = el.querySelector('.cliplink');
  if (link) link.onclick = () => openClipViewer(link.dataset.clip);
  if (thinkingEl && thinkingEl.parentNode) $('log').insertBefore(el, thinkingEl); else $('log').appendChild(el);
  scrollLog(!fromHistory && e.role === 'user');
  if (!fromHistory && e.role === 'claude') speak(e.text);
}

// ---------------- 음성 (읽기) ----------------
let ttsOn = store.get('tts', ROLE === 'camera');
$('ttsChk').checked = ttsOn;
$('ttsChk').onchange = () => { ttsOn = $('ttsChk').checked; store.set('tts', ttsOn); if (!ttsOn) speechSynthesis.cancel(); };
function speak(text) {
  if (!ttsOn || !('speechSynthesis' in window)) return;
  let t = String(text).replace(/```[\s\S]*?```/g, ' (코드는 화면을 보세요) ').replace(/[`*#>_]/g, '').replace(/\s+/g, ' ').trim();
  if (t.length > 400) t = t.slice(0, 400) + '… 나머지는 화면을 보세요.';
  const u = new SpeechSynthesisUtterance(t);
  u.lang = 'ko-KR';
  const v = speechSynthesis.getVoices().find(v => v.lang && v.lang.startsWith('ko'));
  if (v) u.voice = v;
  u.rate = 1.1;
  speechSynthesis.speak(u);
}

// ---------------- 음성 (듣기) ----------------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, listening = false;
$('autoSendChk').checked = store.get('autoSend', true);
$('autoSendChk').onchange = () => store.set('autoSend', $('autoSendChk').checked);
$('micBtn').onclick = () => {
  if (!SR) { alert('이 브라우저는 음성 인식을 지원하지 않습니다. 안드로이드 Chrome을 쓰세요.'); return; }
  if (listening) { rec.stop(); return; }
  speechSynthesis.cancel();
  rec = new SR();
  rec.lang = 'ko-KR';
  rec.interimResults = true;
  rec.continuous = false;
  const base = $('input').value ? $('input').value + ' ' : '';
  let finalText = '';
  rec.onresult = ev => {
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      if (ev.results[i].isFinal) finalText += ev.results[i][0].transcript;
      else interim += ev.results[i][0].transcript;
    }
    $('input').value = base + finalText + interim;
    autoGrow();
  };
  rec.onend = () => {
    listening = false; $('micBtn').classList.remove('listening');
    if (finalText && $('autoSendChk').checked) sendQuestion();
  };
  rec.onerror = ev => { if (ev.error === 'not-allowed') alert('마이크 권한을 허용해 주세요.'); };
  listening = true; $('micBtn').classList.add('listening');
  rec.start();
};

// ---------------- 질문 보내기 ----------------
function autoGrow() { const t = $('input'); t.style.height = 'auto'; t.style.height = Math.min(120, t.scrollHeight) + 'px'; }
$('input').addEventListener('input', autoGrow);
$('input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendQuestion(); } });
$('sendBtn').onclick = sendQuestion;
document.querySelectorAll('#quick [data-q]').forEach(b => b.onclick = () => { $('input').value = b.dataset.q; sendQuestion(true); });
$('stopBtn').onclick = () => { speechSynthesis.cancel(); send({ type: 'interrupt' }); };

function sendQuestion(forcePhoto) {
  const text = $('input').value.trim();
  let photos = Number(settings.askPhotos || 0);
  if (forcePhoto === true && !photos) photos = 1;
  if (!text && !attachedClip && !photos) return;
  speechSynthesis.cancel();
  send({ type: 'ask', text, photos, clipId: attachedClip || undefined });
  $('input').value = ''; autoGrow();
  setAttach(null);
}
function setAttach(clipId) {
  attachedClip = clipId;
  $('attach').classList.toggle('hidden', !clipId);
  if (clipId) {
    const c = clipsById.get(clipId);
    $('attachText').textContent = `🎬 녹화 클립 첨부됨${c ? ` (${c.duration.toFixed(1)}초, ${c.count}프레임)` : ''} — 질문을 쓰고 보내기`;
  }
}
$('attachX').onclick = () => setAttach(null);

// ---------------- 모드 버튼 ----------------
$('askPhotos').onchange = () => pushSettings({ askPhotos: Number($('askPhotos').value) });
$('autoPhoto').onchange = () => pushSettings({ autoPhotoSec: Number($('autoPhoto').value) });
$('liveViewBtn').onclick = () => pushSettings({ liveView: !settings.liveView });
$('liveAnalyzeBtn').onclick = () => {
  if (!settings.liveAnalyze && !confirm('라이브 관찰을 켜면 Claude가 몇 초마다 사진을 계속 봅니다.\n사용량이 빨리 줄어드니 필요할 때만 켜세요.')) return;
  pushSettings({ liveAnalyze: !settings.liveAnalyze });
};
$('autoTuneChk').onchange = () => pushSettings({ autoApproveTuning: $('autoTuneChk').checked });

// ---------------- 카메라 (폰) ----------------
const video = $('video');
const cap = $('cap');
let captureTimer = null;
let curRate = null;

async function startCamera() {
  try {
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: store.get('facing', 'environment') }, width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    cameraOn = true;
    $('placeholder').style.display = 'none';
    send({ type: 'camera', on: true });
    scheduleCapture(true);
    try { await navigator.wakeLock.request('screen'); } catch {}
  } catch (e) {
    let m = e.message;
    if (!window.isSecureContext) m = 'https 주소로 열어야 카메라를 쓸 수 있습니다.';
    else if (e.name === 'NotAllowedError') m = '카메라 권한을 허용해 주세요 (주소창 왼쪽 자물쇠 → 권한).';
    alert('카메라를 켤 수 없습니다: ' + m);
  }
}
$('startCam').onclick = startCamera;
$('flipBtn').onclick = () => { store.set('facing', store.get('facing', 'environment') === 'environment' ? 'user' : 'environment'); startCamera(); };
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && cameraOn) navigator.wakeLock && navigator.wakeLock.request('screen').catch(() => {});
});

function scheduleCapture(force) {
  if (ROLE !== 'camera' || !cameraOn) return;
  // 라이브 영상이면 초당 8장(작게), 아니면 초당 1장(크게): Claude가 질문 때 쓰는 사진
  const rate = settings.liveView ? { fps: 8, w: 800, q: 0.6 } : { fps: 1, w: 1024, q: 0.75 };
  const key = rate.fps + ':' + rate.w;
  if (!force && curRate === key) return;
  curRate = key;
  clearInterval(captureTimer);
  captureTimer = setInterval(() => captureAndSend(rate), 1000 / rate.fps);
}
let sending = false;
function captureAndSend(rate) {
  if (!cameraOn || sending || !ws || ws.readyState !== 1 || ws.bufferedAmount > 1_000_000) return;
  if (!video.videoWidth) return;
  const scale = Math.min(1, rate.w / video.videoWidth);
  cap.width = Math.round(video.videoWidth * scale);
  cap.height = Math.round(video.videoHeight * scale);
  cap.getContext('2d').drawImage(video, 0, 0, cap.width, cap.height);
  sending = true;
  cap.toBlob(b => {
    sending = false;
    if (b && ws.readyState === 1) b.arrayBuffer().then(buf => ws.send(buf));
  }, 'image/jpeg', rate.q);
}

// ---------------- 녹화 (프레임 단위) ----------------
let recording = null;
$('recBtn').onclick = () => { if (recording) stopRecording(); else startRecording(); };

function startRecording() {
  if (!cameraOn) { alert('먼저 카메라를 켜 주세요.'); return; }
  const maxSec = Number($('recLen').value) || 5;
  const id = 'c' + Date.now().toString(36);
  const scale = Math.min(1, 640 / video.videoWidth);
  const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  recording = { id, frames: [], t0: performance.now(), maxSec, encoding: 0, stopped: false, w, h };
  $('recBtn').classList.add('on'); $('recBtn').textContent = '⏹ 정지';
  $('recBadge').classList.remove('hidden');
  const r = recording;

  const grab = (now) => {
    if (r.stopped) return;
    const t = now - r.t0;
    if (t > r.maxSec * 1000) { stopRecording(); return; }
    ctx.drawImage(video, 0, 0, w, h);
    const idx = r.frames.length;
    const entry = { idx, t, blob: null };
    r.frames.push(entry);
    r.encoding++;
    canvas.toBlob(b => { entry.blob = b; r.encoding--; }, 'image/jpeg', 0.72);
    $('recTime').textContent = (t / 1000).toFixed(1);
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback((n) => grab(performance.now()));
    else setTimeout(() => grab(performance.now()), 33);
  };
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => grab(performance.now()));
  else grab(performance.now());
}

async function stopRecording() {
  const r = recording;
  if (!r || r.stopped) return;
  r.stopped = true;
  recording = null;
  $('recBtn').classList.remove('on'); $('recBtn').textContent = '🎬 녹화';
  $('recBadge').classList.add('hidden');
  // 인코딩 끝날 때까지
  while (r.encoding > 0) await new Promise(res => setTimeout(res, 30));
  const frames = r.frames.filter(f => f.blob);
  if (frames.length < 2) { alert('녹화된 프레임이 너무 적습니다.'); return; }

  const note = `${frames.length}프레임`;
  const status = document.createElement('div');
  status.className = 'msg system';
  $('log').appendChild(status); scrollLog(true);
  // 업로드 (4개씩 동시에)
  let done = 0;
  const queue = frames.slice();
  async function worker() {
    while (queue.length) {
      const f = queue.shift();
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(`/api/clip/${r.id}/frame?idx=${f.idx}&t=${Math.round(f.t)}`, { method: 'POST', body: f.blob, headers: { 'Content-Type': 'image/jpeg' } });
          if (res.ok) break;
        } catch {}
        await new Promise(res => setTimeout(res, 300));
      }
      done++;
      status.textContent = `🎬 클립 올리는 중 ${done}/${frames.length}`;
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  // 16칸 요약 그림
  const sheet = await makeContactSheet(frames, r.w, r.h);
  await fetch(`/api/clip/${r.id}/sheet`, { method: 'POST', body: sheet, headers: { 'Content-Type': 'image/jpeg' } });
  const resp = await fetch(`/api/clip/${r.id}/done`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note }) }).then(x => x.json());
  status.remove();
  if (resp.clip) clipsById.set(r.id, resp.clip);
  setAttach(r.id);
  $('input').focus();
}

async function makeContactSheet(frames, w, h) {
  const cols = 4, rows = 4, n = cols * rows;
  const cw = 360, ch = Math.round(cw * h / w);
  const c = document.createElement('canvas');
  c.width = cols * cw; c.height = rows * ch;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, c.width, c.height);
  const picks = [];
  for (let k = 0; k < n; k++) picks.push(frames[Math.round(k * (frames.length - 1) / (n - 1))]);
  const t0 = frames[0].t;
  for (let k = 0; k < n; k++) {
    const f = picks[k];
    const bmp = await createImageBitmap(f.blob);
    const x = (k % cols) * cw, y = Math.floor(k / cols) * ch;
    ctx.drawImage(bmp, x, y, cw, ch);
    bmp.close && bmp.close();
    const label = `#${f.idx} ${((f.t - t0) / 1000).toFixed(2)}s`;
    ctx.font = 'bold 20px sans-serif';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(0,0,0,.7)'; ctx.fillRect(x, y, tw + 12, 28);
    ctx.fillStyle = '#ffeb3b'; ctx.fillText(label, x + 6, y + 21);
    ctx.strokeStyle = '#000'; ctx.lineWidth = 2; ctx.strokeRect(x, y, cw, ch);
  }
  return new Promise(res => c.toBlob(res, 'image/jpeg', 0.8));
}

// ---------------- 라이브 영상 (노트북) ----------------
let remoteHasFrame = false;
let remoteUrl = null;
function showRemoteFrame(buf) {
  if (ROLE !== 'viewer') return;
  const url = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
  const img = $('remote');
  img.onload = () => { if (remoteUrl) URL.revokeObjectURL(remoteUrl); remoteUrl = url; };
  img.src = url;
  if (!remoteHasFrame) { remoteHasFrame = true; if (state) applyState(state); }
}

// ---------------- 효과 ----------------
function flash() { const f = $('flash'); f.classList.add('on'); setTimeout(() => f.classList.remove('on'), 60); }
let observeTimer = null;
function pulseObserve() { const d = $('observeDot'); d.classList.add('on'); clearTimeout(observeTimer); observeTimer = setTimeout(() => d.classList.remove('on'), 1500); }

// ---------------- 승인 창 ----------------
function showApproval(info) {
  lastApprovalShown = info.id;
  $('apPath').textContent = info.path + (info.isNew ? '  (새 파일)' : '');
  $('apReason').textContent = info.reason || '';
  $('apStats').textContent = `+${info.diff.added}줄  −${info.diff.removed}줄`;
  $('apDiff').innerHTML = info.diff.lines.map(l => {
    if (l.op === '~') return `<span class="l skip">${esc(l.text)}</span>`;
    const cls = l.op === '+' ? 'add' : l.op === '-' ? 'del' : '';
    const num = l.op === '-' ? l.o : l.n;
    return `<span class="l ${cls}"><span class="n">${l.op === ' ' ? ' ' : l.op} ${num ?? ''}</span>${esc(l.text)}</span>`;
  }).join('');
  $('apComment').value = '';
  const more = state && state.pending ? state.pending.length - 1 : 0;
  $('apMore').textContent = more > 0 ? `대기 중인 요청 ${more}개 더` : '승인하면 로봇(OnBot Java)에 바로 저장됩니다. 이전 내용은 노트북에 백업됩니다.';
  $('approval').classList.remove('hidden');
  if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
}
function hideApproval() { $('approval').classList.add('hidden'); lastApprovalShown = null; }
$('apApprove').onclick = () => { send({ type: 'approve', id: lastApprovalShown, ok: true, comment: $('apComment').value }); hideApproval(); };
$('apReject').onclick = () => { send({ type: 'approve', id: lastApprovalShown, ok: false, comment: $('apComment').value }); hideApproval(); };

// ---------------- 메뉴 ----------------
$('menuBtn').onclick = async () => {
  $('menu').classList.remove('hidden');
  try {
    const info = await fetch('/api/info').then(r => r.json());
    $('infoBox').innerHTML = '폰에서 열 주소:<br>' + info.urls.map(u => `<code>${esc(u.url)}</code> <span class="muted">(${esc(u.name)})</span>`).join('<br>') +
      (info.pin ? `<br>접속 PIN: <b>${esc(info.pin)}</b>` : '') +
      `<br>노트북 화면: <code>https://localhost:${location.port}/view</code><br>OnBot Java: <code>${esc(info.onbotUrl)}</code>`;
  } catch {}
};
$('menuClose').onclick = () => $('menu').classList.add('hidden');
$('newConvBtn').onclick = () => {
  if (confirm('지금까지의 대화를 끝내고 새로 시작할까요? (Claude가 앞 내용을 잊습니다)')) { send({ type: 'new_conversation' }); $('menu').classList.add('hidden'); }
};
$('backupsBtn').onclick = async () => {
  $('menu').classList.add('hidden');
  $('backups').classList.remove('hidden');
  const { backups } = await fetch('/api/backups').then(r => r.json());
  $('backupList').innerHTML = backups.length ? '' : '<div class="muted">아직 백업이 없습니다.</div>';
  backups.forEach(b => {
    const row = document.createElement('div'); row.className = 'item';
    row.innerHTML = `<div><b>${esc(b.path.split('/').pop())}</b><br><span class="muted">${esc(b.time)} 저장 전</span></div>`;
    const btn = document.createElement('button'); btn.textContent = '되돌리기';
    btn.onclick = async () => {
      if (!confirm(`${b.path}\n이 파일을 ${b.time} 저장 전 내용으로 되돌릴까요? (빌드는 따로 해야 합니다)`)) return;
      const r = await fetch('/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: b.file }) }).then(r => r.json());
      alert(r.ok ? '되돌렸습니다. 빌드는 따로 해 주세요.' : '실패: ' + r.error);
    };
    row.appendChild(btn);
    $('backupList').appendChild(row);
  });
};
$('backupsClose').onclick = () => $('backups').classList.add('hidden');

// ---------------- 클립 보기 ----------------
const cv = { id: null, frames: [], pos: 0 };
$('clipsBtn').onclick = () => { $('menu').classList.add('hidden'); openClipViewer(null); };
async function openClipViewer(id) {
  const list = [...clipsById.values()].sort((a, b) => b.createdAt - a.createdAt);
  if (!list.length) { alert('녹화된 클립이 없습니다. 폰에서 🎬 녹화를 눌러 보세요.'); return; }
  $('cvSelect').innerHTML = list.map(c => `<option value="${esc(c.id)}">${new Date(c.createdAt).toLocaleTimeString('ko-KR')} · ${c.duration.toFixed(1)}초 · ${c.count}프레임</option>`).join('');
  id = id || list[0].id;
  $('cvSelect').value = id;
  $('clipViewer').classList.remove('hidden');
  await loadClip(id);
}
async function loadClip(id) {
  const d = await fetch('/api/clip/' + id).then(r => r.json());
  cv.id = id; cv.frames = d.frames || []; cv.pos = 0;
  $('cvTitle').textContent = `클립 ${id}`;
  $('cvRange').max = Math.max(0, cv.frames.length - 1);
  cvShow(0);
}
function cvShow(pos) {
  if (!cv.frames.length) return;
  cv.pos = Math.max(0, Math.min(cv.frames.length - 1, pos));
  const f = cv.frames[cv.pos];
  $('cvImg').src = `/api/clip/${cv.id}/${f.idx}.jpg`;
  $('cvRange').value = cv.pos;
  $('cvInfo').textContent = `#${f.idx}  ${(f.t / 1000).toFixed(3)}초`;
}
function cvSeekTime(sec) {
  const i = cv.frames.findIndex(f => f.t / 1000 >= sec - 1e-6);
  if (i >= 0) cvShow(i);
}
$('cvSelect').onchange = () => loadClip($('cvSelect').value);
$('cvRange').oninput = () => cvShow(Number($('cvRange').value));
$('cvPrev').onclick = () => cvShow(cv.pos - 1);
$('cvNext').onclick = () => cvShow(cv.pos + 1);
$('cvAsk').onclick = () => {
  setAttach(cv.id);
  const f = cv.frames[cv.pos];
  if (f && cv.pos > 0) $('input').value = `${(f.t / 1000).toFixed(2)}초(프레임 #${f.idx}) 쯤 봐 줘. `;
  $('clipViewer').classList.add('hidden');
  $('input').focus();
};
$('cvClose').onclick = () => $('clipViewer').classList.add('hidden');

// ---------------- 시작 ----------------
if (ROLE === 'viewer') {
  $('video').style.display = 'none';
  $('startCam').style.display = 'none';
} else {
  $('phText').textContent = '버튼을 눌러 카메라를 켜세요.';
}
connect();
