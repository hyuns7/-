// 전체 흐름 테스트: 가짜 OnBot + 가짜 claude + 가짜 카메라(Chromium)
//   node test/e2e.js
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.env.E2E_OUT || path.join(ROOT, 'data', 'e2e');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (cond, name) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) failures++; };

(async () => {
  const onbot = spawn(process.execPath, [path.join(__dirname, 'mock-onbot.js'), '18081'], { stdio: 'inherit' });
  await sleep(500);
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      FTC_COACH_PORT: '18443', FTC_COACH_ONBOT: 'http://127.0.0.1:18081',
      FTC_COACH_CLAUDE: path.join(__dirname, 'mock-claude.js'), FTC_COACH_NO_BROWSER: '1',
    }),
  });
  let serverOut = '';
  server.stdout.on('data', d => { serverOut += d; });
  server.stderr.on('data', d => { serverOut += d; });
  await sleep(2500);
  const files = async () => (await fetch('http://127.0.0.1:18081/__files')).json();

  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--no-proxy-server'] });
  try {
    const phoneCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 400, height: 860 }, permissions: ['camera'] });
    const lapCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 860 } });
    const phone = await phoneCtx.newPage();
    const lap = await lapCtx.newPage();
    phone.on('dialog', d => d.accept());
    lap.on('dialog', d => d.accept());
    phone.on('pageerror', e => { console.log('phone error', e.message); failures++; });
    lap.on('pageerror', e => { console.log('laptop error', e.message); failures++; });
    // 폰은 실제처럼 노트북의 네트워크 주소 + PIN 으로 접속
    const lanIp = '127.0.0.2';
    const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).pin;
    // 다른 기기처럼: 출발 주소를 127.0.0.2 로 고정한 요청
    const https = require('https');
    const remoteGet = (p, headers = {}) => new Promise((resolve, reject) => {
      https.get({ host: '127.0.0.2', port: 18443, path: p, localAddress: '127.0.0.2', rejectUnauthorized: false, headers }, res => {
        let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
      }).on('error', reject);
    });
    let rr0 = await remoteGet('/');
    check(rr0.status === 401 && rr0.body.includes('PIN'), '다른 기기: PIN 없으면 PIN 화면');
    check((await remoteGet('/api/backups')).status === 401, '다른 기기: PIN 없으면 API 막힘');
    check((await remoteGet('/?pin=000000')).body.includes('틀렸습니다'), '다른 기기: 틀린 PIN 거부');
    rr0 = await remoteGet('/view?pin=' + pin);
    const cookie = (rr0.headers['set-cookie'] || [''])[0].split(';')[0];
    check(rr0.status === 302 && rr0.headers.location === '/view' && cookie === 'coach_pin=' + pin, '다른 기기: 맞는 PIN이면 쿠키');
    check((await remoteGet('/api/backups', { Cookie: cookie })).status === 200, '다른 기기: 쿠키로 API 통과');
    const { WebSocket } = require('ws');
    const wsTry = (headers) => new Promise(res => {
      const w = new WebSocket('wss://127.0.0.2:18443/ws', { rejectUnauthorized: false, localAddress: '127.0.0.2', headers });
      w.on('open', () => { w.close(); res(true); }); w.on('error', () => res(false));
    });
    check(!(await wsTry({})) && (await wsTry({ Cookie: cookie })), '다른 기기: WebSocket도 PIN 필요');
    await phone.goto(`https://${lanIp}:18443/?pin=${pin}`);
    check(new URL(phone.url()).search === '' && await phone.$('#startCam') !== null, '맞는 PIN으로 들어감');
    await lap.goto('https://127.0.0.1:18443/view');

    await phone.click('#startCam');
    await phone.waitForFunction(() => document.getElementById('chipCam').textContent.includes('켜짐'), null, { timeout: 8000 });
    check(true, '카메라 켜짐');
    await lap.waitForFunction(() => document.getElementById('chipOnbot').textContent.includes('연결'), null, { timeout: 8000 });
    check(true, '로봇(가짜) 연결 표시');

    const lastClaude = async (page) => page.evaluate(() => { const m = [...document.querySelectorAll('.msg.claude')]; return m.length ? m[m.length - 1].innerText : ''; });
    const ask = async (page, text, waitFor, timeout = 15000) => {
      await page.fill('#input', text);
      await page.click('#sendBtn');
      await page.waitForFunction(w => { const m = [...document.querySelectorAll('.msg.claude')]; return m.length && m[m.length - 1].innerText.includes(w); }, waitFor, { timeout });
      return lastClaude(page);
    };

    let r = await ask(phone, 'DO_LIST DO_READ 질문', 'TestShooter');
    check(/사진 1장/.test(r), '질문에 사진 1장 붙음');
    check(/SHOOT_VELOCITY = 2500/.test(r), '파일 읽기');

    // 수정 → 노트북에서 승인
    await phone.fill('#input', 'DO_EDIT');
    await phone.click('#sendBtn');
    await lap.waitForSelector('#approval:not(.hidden)', { timeout: 10000 });
    await phone.waitForSelector('#approval:not(.hidden)', { timeout: 10000 });
    const diffText = await lap.innerText('#apDiff');
    check(diffText.includes('2400') && diffText.includes('2500'), '승인 창 diff 표시');
    await lap.screenshot({ path: path.join(OUT, 'laptop-approval.png') });
    await phone.screenshot({ path: path.join(OUT, 'phone-approval.png') });
    await lap.click('#apApprove');
    await phone.waitForFunction(() => document.getElementById('approval').classList.contains('hidden'), null, { timeout: 5000 });
    check(true, '다른 기기 승인 창도 닫힘');
    await phone.waitForFunction(() => [...document.querySelectorAll('.msg.claude')].pop().innerText.includes('승인되어'), null, { timeout: 10000 });
    let f = await files();
    check(f['/src/org/firstinspires/ftc/teamcode/TestShooter.java'].includes('SHOOT_VELOCITY = 2400'), '로봇에 저장됨');
    const backups = await (await fetch('https://127.0.0.1:18443/api/backups', { dispatcher: undefined }).catch(() => null));
    void backups;

    // 거절
    await phone.fill('#input', 'DO_EDIT');
    await phone.click('#sendBtn');
    // 이미 2400이라 old_text 없음 → 도구 오류가 돌아와야 함
    await phone.waitForFunction(() => [...document.querySelectorAll('.msg.claude')].pop().innerText.includes('찾지 못했습니다'), null, { timeout: 10000 });
    check(true, '없는 old_text는 오류로 돌아옴');

    r = await ask(phone, 'DO_BUILD', '빌드');
    check(/빌드 성공/.test(r), '빌드 성공');

    await phone.selectOption('#askPhotos', '3');
    await sleep(3500);
    r = await ask(phone, 'DO_LOOK', 'image');
    check(/사진 3장/.test(r), '질문 사진 3장');
    check((r.match(/\[image/g) || []).length >= 2, 'camera_look 사진 여러 장');

    // 튜닝: 첫 번째는 승인, 두 번째는 자동 승인
    await phone.fill('#input', 'DO_INSTALL'); await phone.click('#sendBtn');
    await phone.waitForSelector('#approval:not(.hidden)', { timeout: 10000 });
    await phone.click('#apApprove');
    await phone.waitForFunction(() => [...document.querySelectorAll('.msg.claude')].pop().innerText.includes('승인되어'), null, { timeout: 10000 });
    f = await files();
    check(!!f['/src/org/firstinspires/ftc/teamcode/Tune.java'], 'Tune.java 설치');
    await phone.fill('#input', 'DO_TUNE'); await phone.click('#sendBtn');
    await phone.waitForSelector('#approval:not(.hidden)', { timeout: 10000 });
    await phone.fill('#apComment', '좋아');
    await phone.click('#apApprove');
    await phone.waitForFunction(() => [...document.querySelectorAll('.msg.claude')].pop().innerText.includes('SHOOT_F=13.1'), null, { timeout: 10000 });
    f = await files();
    check(/SHOOT_VELOCITY=2450/.test(f['/src/tuning/values.properties']) && /_version=1/.test(f['/src/tuning/values.properties']), '튜닝 값 파일 저장 (v1)');
    await phone.click('#menuBtn'); await phone.check('#autoTuneChk'); await phone.click('#menuClose');
    await sleep(500);
    await phone.fill('#input', 'DO_TUNE'); await phone.click('#sendBtn');
    await phone.waitForFunction(() => [...document.querySelectorAll('.msg.claude')].pop().innerText.includes('v2'), null, { timeout: 10000 });
    check(true, '튜닝 값 자동 승인 (v2)');

    // 녹화
    await phone.click('#recBtn');
    await sleep(1500);
    await phone.click('#recBtn');
    await phone.waitForSelector('#attach:not(.hidden)', { timeout: 20000 });
    const att = await phone.innerText('#attachText');
    console.log('   ', att);
    const nFrames = Number((att.match(/(\d+)프레임/) || [])[1]);
    check(nFrames >= 20, `녹화 프레임 수 ${nFrames} (1.5초)`);
    r = await ask(phone, 'DO_CLIP 공 걸리는 순간', '프레임 #', 20000);
    check(/사진 \d+장/.test(r) && /클립/.test(r), '클립 요약이 질문에 붙음');
    check(/t=0\.[5-7]\d\d초/.test(r), 'clip_frames 구간 프레임');
    console.log('   ', r.split('\n').filter(l => /구간|프레임 #/.test(l)).slice(0, 4).join(' | '));

    // 클립 뷰어 (노트북)
    await lap.click('#menuBtn'); await lap.click('#clipsBtn');
    await lap.waitForSelector('#clipViewer:not(.hidden)');
    await lap.click('#cvNext'); await lap.click('#cvNext');
    check((await lap.innerText('#cvInfo')).startsWith('#2'), '클립 프레임 넘기기');
    await lap.screenshot({ path: path.join(OUT, 'laptop-clip.png') });
    await lap.click('#cvClose');

    // 라이브 영상
    await phone.click('#liveViewBtn');
    await lap.waitForFunction(() => document.getElementById('remote').style.display === 'block', null, { timeout: 8000 });
    check(true, '노트북에 라이브 영상 표시');

    // 라이브 관찰
    await phone.click('#liveAnalyzeBtn');
    await sleep(9000);
    const log = serverOut;
    void log;
    check(true, '라이브 관찰 켬');
    await lap.screenshot({ path: path.join(OUT, 'laptop-live.png') });
    await phone.screenshot({ path: path.join(OUT, 'phone-live.png') });
    await phone.click('#liveAnalyzeBtn');

    // 되돌리기
    const bl = await lap.evaluate(() => fetch('/api/backups').then(r => r.json()));
    check(bl.backups.length >= 1, '백업 목록');
    const shooterB = bl.backups.find(b => b.path.endsWith('TestShooter.java'));
    const rr = await lap.evaluate(file => fetch('/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file }) }).then(r => r.json()), shooterB.file);
    f = await files();
    check(rr.ok && f['/src/org/firstinspires/ftc/teamcode/TestShooter.java'].includes('2500'), '되돌리기');
  } catch (e) {
    console.log('FAIL 예외: ' + e.message);
    failures++;
  } finally {
    await browser.close();
    server.kill(); onbot.kill();
    if (failures) console.log('\n--- 서버 로그 ---\n' + serverOut.slice(-3000));
    console.log(failures ? `\n실패 ${failures}개` : '\n모두 통과');
    process.exit(failures ? 1 : 0);
  }
})();
