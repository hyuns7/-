// OnBot Java (Control Hub 192.168.43.1:8080) 연결 모듈
// 주소는 FTC SDK 12.0 OnBotJava/RobotServer 코드에서 확인한 것:
//   GET  /java/file/tree            -> { src: ["/src/org/.../X.java", ...], ... }
//   GET  /java/file/get?f=<경로>     -> 파일 내용(텍스트)
//   POST /java/file/save?f=<경로>    body: data=<내용> (form-urlencoded)
//   GET  /java/file/new?new=1&f=<경로>
//   GET  /java/build/start          -> 빌드 시작
//   GET  /java/build/wait           -> 빌드가 끝날 때까지 기다린 뒤 빌드 로그
//   GET  /java/build/status         -> { completed, running, successful, ... }
//   GET  /java/build/log            -> 마지막 빌드 로그
'use strict';

const PATH_RE = /^\/src\/[\w.\d/_$]+[\w.\d_$]+\.(?:java|txt|md|properties|groovy|json)$/;

class OnBot {
  constructor(baseUrl) {
    this.baseUrl = (baseUrl || 'http://192.168.43.1:8080').replace(/\/+$/, '');
    this.cookie = '';
  }

  static normalizePath(p) {
    if (!p) throw new Error('파일 경로가 비어 있습니다.');
    p = String(p).trim().replace(/\\/g, '/');
    if (p.includes('..')) throw new Error('경로에 ".."는 쓸 수 없습니다.');
    if (!p.startsWith('/')) p = '/' + p;
    if (!p.startsWith('/src/')) {
      // "org/firstinspires/..." 또는 "teamcode/X.java" 처럼 줄여 쓴 경우
      if (p.startsWith('/org/')) p = '/src' + p;
      else if (p.startsWith('/teamcode/')) p = '/src/org/firstinspires/ftc' + p;
      else if (/^\/[\w$]+\.java$/.test(p)) p = '/src/org/firstinspires/ftc/teamcode' + p;
    }
    if (!PATH_RE.test(p)) {
      throw new Error('OnBot Java 경로 형식이 아닙니다: ' + p +
        ' (예: /src/org/firstinspires/ftc/teamcode/MyOpMode.java)');
    }
    return p;
  }

  async _fetch(path, opts = {}, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = Object.assign({}, opts.headers || {});
    if (this.cookie) headers['Cookie'] = this.cookie;
    try {
      const res = await fetch(this.baseUrl + path, Object.assign({}, opts, { headers, signal: ctrl.signal }));
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const m = setCookie.match(/consoleSession=[^;]+/);
        if (m) this.cookie = m[0];
      }
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`OnBot Java 응답 오류 ${res.status} (${path.split('?')[0]}): ${text.slice(0, 300)}`);
      }
      return text;
    } catch (e) {
      if (e.name === 'AbortError') {
        throw new Error(`OnBot Java가 ${Math.round(timeoutMs / 1000)}초 안에 응답하지 않았습니다 (${this.baseUrl}). 노트북이 로봇 Wi-Fi에 연결돼 있는지 확인하세요.`);
      }
      if (e.cause && (e.cause.code === 'ECONNREFUSED' || e.cause.code === 'EHOSTUNREACH' || e.cause.code === 'ENETUNREACH' || e.cause.code === 'ETIMEDOUT')) {
        throw new Error(`OnBot Java(${this.baseUrl})에 연결할 수 없습니다: ${e.cause.code}. 노트북 Wi-Fi가 Control Hub에 붙어 있고 로봇 전원이 켜져 있는지 확인하세요.`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async ping() {
    const t0 = Date.now();
    await this._fetch('/java/build/status', {}, 4000);
    return Date.now() - t0;
  }

  async listFiles() {
    const text = await this._fetch('/java/file/tree');
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('파일 목록 형식을 읽을 수 없습니다: ' + text.slice(0, 200)); }
    const list = Array.isArray(data) ? data : (data.src || []);
    return list
      .map(p => (p.startsWith('/') ? p : '/' + p))
      .map(p => (p.startsWith('/src/') ? p : '/src' + p))
      .filter(p => !p.endsWith('/'))
      .sort();
  }

  async readFile(path) {
    path = OnBot.normalizePath(path);
    return this._fetch('/java/file/get?f=' + encodeURIComponent(path));
  }

  async exists(path) {
    path = OnBot.normalizePath(path);
    const files = await this.listFiles();
    return files.includes(path);
  }

  async saveFile(path, content) {
    path = OnBot.normalizePath(path);
    const files = await this.listFiles().catch(() => null);
    if (files && !files.includes(path)) {
      // 새 파일: 먼저 만들어 둔다 (실패해도 save가 새로 쓸 수 있으면 괜찮다)
      await this._fetch('/java/file/new?new=1&f=' + encodeURIComponent(path)).catch(() => {});
    }
    const body = new URLSearchParams({ f: path, data: content }).toString();
    await this._fetch('/java/file/save?f=' + encodeURIComponent(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body,
    });
    // 저장이 실제로 됐는지 다시 읽어 확인
    const back = await this._fetch('/java/file/get?f=' + encodeURIComponent(path));
    if (back.replace(/\r\n/g, '\n') !== String(content).replace(/\r\n/g, '\n')) {
      throw new Error('저장 후 다시 읽은 내용이 다릅니다. OnBot Java 화면에서 파일을 확인해 주세요.');
    }
    return path;
  }

  async build() {
    await this._fetch('/java/build/start', {}, 15000);
    let log = '';
    try {
      log = await this._fetch('/java/build/wait', {}, 180000);
    } catch (e) {
      // wait가 안 되면 status를 직접 돌려 본다
      const t0 = Date.now();
      while (Date.now() - t0 < 180000) {
        await new Promise(r => setTimeout(r, 1000));
        const st = JSON.parse(await this._fetch('/java/build/status'));
        if (st.completed) break;
      }
      log = await this._fetch('/java/build/log').catch(() => '');
    }
    let status = {};
    try { status = JSON.parse(await this._fetch('/java/build/status')); } catch {}
    return {
      successful: status.successful === true || (status.successful === undefined && !/error/i.test(log)),
      log: String(log || '').trim(),
    };
  }
}

module.exports = { OnBot };
