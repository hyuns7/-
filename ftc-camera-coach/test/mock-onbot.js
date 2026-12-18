// 테스트용 가짜 OnBot Java 서버 (Control Hub 없이 연습/테스트)
//   node test/mock-onbot.js [포트]   → 그 다음 config.json 의 onbotUrl 을 http://127.0.0.1:포트 로
'use strict';
const http = require('http');

const port = Number(process.argv[2] || 18080);
const files = new Map([
  ['/src/org/firstinspires/ftc/teamcode/TestShooter.java',
`package org.firstinspires.ftc.teamcode;

import com.qualcomm.robotcore.eventloop.opmode.OpMode;
import com.qualcomm.robotcore.eventloop.opmode.TeleOp;

@TeleOp(name = "TestShooter")
public class TestShooter extends OpMode {
    static final double SHOOT_VELOCITY = 2500;

    @Override public void init() {}
    @Override public void loop() {
        telemetry.addData("v", SHOOT_VELOCITY);
    }
}
`],
]);
let build = { completed: true, running: false, successful: true, log: '' };

function body(req) { return new Promise(r => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); }); }

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams;
  const p = url.pathname;
  const ok = (data, type = 'application/json') => { res.writeHead(200, { 'Content-Type': type, 'Set-Cookie': 'consoleSession=mock123; Path=/' }); res.end(typeof data === 'string' ? data : JSON.stringify(data)); };
  const bad = () => { res.writeHead(400); res.end('bad request'); };
  if (p === '/java/file/tree') return ok({ src: [...files.keys()], jars: [] });
  if (p === '/java/file/get') { const f = q.get('f'); return files.has(f) ? ok(files.get(f), 'text/plain') : bad(); }
  if (p === '/java/file/new') { const f = q.get('f'); if (!q.has('new') || !f) return bad(); if (!files.has(f)) files.set(f, ''); return ok(''); }
  if (p === '/java/file/save') {
    if (req.method !== 'POST') return bad();
    const params = new URLSearchParams(await body(req));
    const f = q.get('f') || params.get('f');
    if (!f || !params.has('data')) return bad();
    files.set(f, params.get('data'));
    return ok('');
  }
  if (p === '/java/build/start') {
    build = { completed: false, running: true, successful: false, log: '' };
    setTimeout(() => {
      const javaErr = [...files.entries()].find(([k, v]) => k.endsWith('.java') && /SYNTAX_ERROR/.test(v));
      build = javaErr
        ? { completed: true, running: false, successful: false, log: `${javaErr[0]}:5: error: ';' expected\n1 error` }
        : { completed: true, running: false, successful: true, log: 'Build SUCCESSFUL' };
    }, 800);
    return ok(String(Date.now()));
  }
  if (p === '/java/build/wait') {
    while (!build.completed) await new Promise(r => setTimeout(r, 100));
    return ok(build.log, 'text/plain');
  }
  if (p === '/java/build/status') return ok({ completed: build.completed, running: build.running, successful: build.successful, timestamp: Date.now(), startTimestamp: 0 });
  if (p === '/java/build/log') return ok(build.log, 'text/plain');
  if (p === '/__files') return ok(Object.fromEntries(files));
  res.writeHead(404); res.end();
}).listen(port, '127.0.0.1', () => console.log('가짜 OnBot Java: http://127.0.0.1:' + port));
