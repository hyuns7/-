#!/usr/bin/env node
// 테스트용 가짜 claude CLI: stream-json 입출력 + MCP 서버를 실제로 띄워 도구를 부른다.
// 메시지에 아래 단어가 있으면 그 도구를 부른다:
//   DO_LIST, DO_READ, DO_EDIT, DO_BUILD, DO_LOOK, DO_TUNE, DO_INSTALL, DO_CLIP
'use strict';
const fs = require('fs');
const { spawn } = require('child_process');
const readline = require('readline');

const args = process.argv.slice(2);
const cfgPath = args[args.indexOf('--mcp-config') + 1];
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mcpServers.ftc;
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
const SID = '11111111-2222-3333-4444-555555555555';

const mcp = spawn(cfg.command, cfg.args, { env: Object.assign({}, process.env, cfg.env) });
let nextId = 1; const waiting = new Map();
readline.createInterface({ input: mcp.stdout }).on('line', l => {
  const m = JSON.parse(l); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
});
const rpc = (method, params) => new Promise(r => { const id = nextId++; waiting.set(id, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock', version: '0' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = await rpc('tools/list', {});
  out({ type: 'system', subtype: 'init', session_id: SID, model: 'mock', mcp_servers: [{ name: 'ftc', status: init.result ? 'connected' : 'failed' }], tools: tools.result.tools.map(t => 'mcp__ftc__' + t.name) });

  const call = async (name, a) => {
    out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'tool_use', id: 't' + nextId, name: 'mcp__ftc__' + name, input: a }] } });
    const r = await rpc('tools/call', { name, arguments: a });
    const c = r.result.content;
    return c.map(x => x.type === 'text' ? x.text : `[image ${x.data.length}b ${x.mimeType}]`).join('\n');
  };

  readline.createInterface({ input: process.stdin }).on('line', async line => {
    const m = JSON.parse(line);
    if (m.type === 'control_request') return;
    const content = m.message.content;
    const text = content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    const imgs = content.filter(b => b.type === 'image').length;
    const said = [];
    if (/^\[관찰/.test(text)) {
      out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'text', text: /DANGER/.test(text) ? '위험해 보여요' : '-' }] } });
      out({ type: 'result', subtype: 'success', is_error: false, session_id: SID, result: '' });
      return;
    }
    said.push(`받음: 글 ${text.length}자, 사진 ${imgs}장`);
    try {
      if (/DO_LIST/.test(text)) said.push(await call('onbot_list_files', {}));
      if (/DO_READ/.test(text)) said.push(await call('onbot_read_file', { path: '/src/org/firstinspires/ftc/teamcode/TestShooter.java' }));
      if (/DO_EDIT/.test(text)) said.push(await call('onbot_edit_file', { path: 'TestShooter.java', reason: '속도 2500 → 2400', edits: [{ old_text: 'SHOOT_VELOCITY = 2500', new_text: 'SHOOT_VELOCITY = 2400' }] }));
      if (/DO_BUILD/.test(text)) said.push(await call('onbot_build', {}));
      if (/DO_LOOK/.test(text)) said.push(await call('camera_look', { count: 3, spacing_sec: 0.5 }));
      if (/DO_TUNE/.test(text)) said.push(await call('tune_set', { values: { SHOOT_VELOCITY: 2450, SHOOT_F: 13.1 }, reason: '테스트' }), await call('tune_get', {}));
      if (/DO_INSTALL/.test(text)) said.push(await call('tune_install_helper', {}));
      if (/DO_CLIP/.test(text)) {
        const list = await call('clip_list', {});
        said.push(list);
        const id = (list.match(/^(c\w+):/m) || [])[1];
        if (id) said.push(await call('clip_frames', { clip_id: id, start_sec: 0.5, end_sec: 0.7, max_frames: 16 }));
      }
    } catch (e) { said.push('ERR ' + e.message); }
    out({ type: 'assistant', session_id: SID, message: { content: [{ type: 'text', text: said.join('\n---\n') }] } });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: SID, result: said.join('\n'), total_cost_usd: 0 });
  });
})();
