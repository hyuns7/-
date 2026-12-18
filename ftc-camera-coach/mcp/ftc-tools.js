#!/usr/bin/env node
// Claude Code 가 쓰는 FTC 도구 (MCP stdio 서버, 외부 라이브러리 없음)
// 실제 일은 server.js 의 내부 주소(127.0.0.1)에 부탁한다.
'use strict';

const readline = require('readline');

const BASE = process.env.FTC_COACH_INTERNAL || 'http://127.0.0.1:8445';
const TOKEN = process.env.FTC_COACH_TOKEN || '';

async function call(path, body, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BASE + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('시간 초과');
    throw e;
  } finally { clearTimeout(t); }
}

const text = s => ({ type: 'text', text: String(s) });
const image = b64 => ({ type: 'image', data: b64, mimeType: 'image/jpeg' });

const TOOLS = [
  {
    name: 'onbot_list_files',
    description: 'Control Hub의 OnBot Java에 있는 파일 목록을 가져온다.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const d = await call('/i/onbot/list');
      return [text(d.files.length ? d.files.join('\n') : '(파일 없음)')];
    },
  },
  {
    name: 'onbot_read_file',
    description: 'OnBot Java 파일 하나를 줄 번호와 함께 읽는다. 경로 예: /src/org/firstinspires/ftc/teamcode/MyOpMode.java (줄 번호 "  12| "는 파일 내용이 아니다).',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    run: async ({ path }) => {
      const d = await call('/i/onbot/read', { path });
      const lines = d.content.replace(/\r\n/g, '\n').split('\n');
      const w = String(lines.length).length;
      return [text(`${d.path} (${lines.length}줄)\n` + lines.map((l, i) => String(i + 1).padStart(w) + '| ' + l).join('\n'))];
    },
  },
  {
    name: 'onbot_edit_file',
    description: 'OnBot Java 파일의 일부를 바꾼다. edits의 old_text는 파일 안에 정확히 한 번 있어야 한다(줄 번호 제외). 팀이 폰/노트북에서 diff를 보고 승인해야 저장된다. 거절되면 이유가 돌아온다. 저장 후 빌드는 onbot_build로 따로 한다.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        reason: { type: 'string', description: '팀에게 보여 줄 한 줄 설명(한국어)' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { old_text: { type: 'string' }, new_text: { type: 'string' } },
            required: ['old_text', 'new_text'],
          },
        },
      },
      required: ['path', 'reason', 'edits'],
    },
    run: async ({ path, reason, edits }) => {
      const cur = await call('/i/onbot/read', { path });
      const eol = cur.content.includes('\r\n') ? '\r\n' : '\n';
      let content = cur.content.replace(/\r\n/g, '\n');
      for (const [i, e] of (edits || []).entries()) {
        const oldT = String(e.old_text).replace(/\r\n/g, '\n');
        const newT = String(e.new_text).replace(/\r\n/g, '\n');
        if (!oldT) throw new Error(`edits[${i}].old_text가 비어 있습니다.`);
        const first = content.indexOf(oldT);
        if (first < 0) throw new Error(`edits[${i}].old_text를 파일에서 찾지 못했습니다. onbot_read_file로 다시 읽고 정확히 복사하세요(줄 번호 제외).`);
        if (content.indexOf(oldT, first + 1) >= 0) throw new Error(`edits[${i}].old_text가 여러 번 나옵니다. 앞뒤 줄을 더 넣어 하나로 만드세요.`);
        content = content.slice(0, first) + newT + content.slice(first + oldT.length);
      }
      if (eol === '\r\n') content = content.replace(/\n/g, '\r\n');
      const d = await call('/i/onbot/propose', { path: cur.path, content, reason }, 30 * 60 * 1000);
      return [text(d.message)];
    },
  },
  {
    name: 'onbot_write_file',
    description: 'OnBot Java 파일 전체를 쓴다(새 파일 만들기용, 기존 파일은 onbot_edit_file 권장). 팀 승인 후 저장된다.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        reason: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'reason', 'content'],
    },
    run: async ({ path, reason, content }) => {
      const d = await call('/i/onbot/propose', { path, content, reason }, 30 * 60 * 1000);
      return [text(d.message)];
    },
  },
  {
    name: 'onbot_build',
    description: 'OnBot Java 전체 빌드(Build Everything)를 하고 결과와 빌드 로그를 돌려준다. 빌드 중에는 로봇 OpMode가 멈출 수 있으니 팀에게 먼저 알린다.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const d = await call('/i/onbot/build', {}, 200000);
      return [text((d.successful ? '빌드 성공' : '빌드 실패') + '\n' + (d.log || '(로그 없음)').slice(-6000))];
    },
  },
  {
    name: 'tune_get',
    description: '빌드 없이 바꾸는 튜닝 값 파일(/src/tuning/values.properties)의 현재 값을 본다. 로봇 코드의 Tune.get("이름", 기본값)이 이 값을 읽는다.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const d = await call('/i/tune/get');
      return [text(d.exists ? d.content : '값 파일이 아직 없습니다. tune_set으로 만들 수 있습니다.' + (d.helperInstalled ? '' : ' 로봇에 Tune.java도 아직 없습니다(tune_install_helper).'))];
    },
  },
  {
    name: 'tune_set',
    description: '튜닝 값 파일에 값을 쓴다(빌드 필요 없음, 팀 승인 후 저장). 코드가 Tune.update()를 loop에서 부르면 실행 중에 바로 바뀌고, 아니면 다음 INIT에서 바뀐다. 값은 숫자/true/false/짧은 글자. 값을 null로 주면 그 키를 지운다.',
    inputSchema: {
      type: 'object',
      properties: {
        values: { type: 'object', description: '예: {"SHOOT_VELOCITY": 2450, "SHOOT_F": 13.1}' },
        reason: { type: 'string' },
      },
      required: ['values', 'reason'],
    },
    run: async ({ values, reason }) => {
      const d = await call('/i/tune/set', { values, reason }, 30 * 60 * 1000);
      return [text(d.message)];
    },
  },
  {
    name: 'tune_install_helper',
    description: 'Tune.java 도우미 클래스(빌드 없이 값 바꾸기용)를 로봇의 teamcode 폴더에 설치한다(팀 승인 후). 설치 후 한 번 빌드해야 한다.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const d = await call('/i/tune/install', {}, 30 * 60 * 1000);
      return [text(d.message)];
    },
  },
  {
    name: 'camera_look',
    description: '폰 카메라의 가장 최근 사진을 본다. count장을 spacing_sec초 간격으로(최근 것부터 거꾸로) 가져온다. 카메라가 꺼져 있으면 알려 준다.',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 8, default: 1 },
        spacing_sec: { type: 'number', minimum: 0.1, maximum: 5, default: 1 },
      },
    },
    run: async ({ count = 1, spacing_sec = 1 }) => {
      const d = await call('/i/camera', { count, spacing_sec });
      const out = [text(d.note)];
      for (const f of d.frames) { out.push(text(f.label)); out.push(image(f.b64)); }
      return out;
    },
  },
  {
    name: 'clip_list',
    description: '폰에서 녹화한 클립(초당 약 30프레임) 목록을 본다.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const d = await call('/i/clips');
      if (!d.clips.length) return [text('녹화된 클립이 없습니다.')];
      return [text(d.clips.map(c => `${c.id}: ${c.duration.toFixed(2)}초, ${c.count}프레임 (약 ${c.fps.toFixed(0)}fps), ${c.note || ''}`).join('\n'))];
    },
  },
  {
    name: 'clip_frames',
    description: '녹화 클립에서 start_sec~end_sec 구간의 프레임을 본다. 구간 안에서 고르게 최대 max_frames장(기본 8, 최대 16). 구간을 좁히면 0.033초 단위 프레임을 하나하나 볼 수 있다. 각 프레임에 번호와 시간이 붙는다.',
    inputSchema: {
      type: 'object',
      properties: {
        clip_id: { type: 'string' },
        start_sec: { type: 'number' },
        end_sec: { type: 'number' },
        max_frames: { type: 'integer', minimum: 1, maximum: 16, default: 8 },
      },
      required: ['clip_id'],
    },
    run: async (args) => {
      const d = await call('/i/clip_frames', args);
      const out = [text(d.note)];
      for (const f of d.frames) { out.push(text(f.label)); out.push(image(f.b64)); }
      return out;
    },
  },
];

// ---------- MCP (JSON-RPC 2.0, 줄 단위) ----------
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ftc', version: '1.0.0' },
      },
    });
  }
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') {
    return send({
      jsonrpc: '2.0', id,
      result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
    });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === params.name);
    if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown tool ' + params.name } });
    try {
      const content = await tool.run(params.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content } });
    } catch (e) {
      return send({ jsonrpc: '2.0', id, result: { content: [text('오류: ' + e.message)], isError: true } });
    }
  }
  if (id !== undefined && method) {
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
  }
  // 알림(notifications/*)은 답하지 않는다
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg).catch(e => {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } });
  });
});
