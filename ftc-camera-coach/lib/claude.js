// 노트북의 Claude Code(claude CLI)를 계속 켜 두고 대화하는 모듈
// claude -p --input-format stream-json --output-format stream-json --verbose ...
'use strict';

const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const readline = require('readline');
const crypto = require('crypto');

function winQuote(arg) {
  // cmd.exe 용 따옴표 처리 (shell:true 로 .cmd 를 실행할 때)
  if (arg === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return '"' + arg.replace(/"/g, '""') + '"';
}

function killTree(proc) {
  if (!proc) return;
  if (process.platform === 'win32' && proc.pid) {
    // shell:true 로 띄웠으므로 cmd.exe 아래의 claude 까지 같이 끈다
    execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], () => {});
  } else {
    try { proc.kill(); } catch {}
  }
}

class ClaudeSession extends EventEmitter {
  constructor(opts) {
    super();
    this.cmd = opts.cmd || 'claude';
    this.cwd = opts.cwd;
    this.mcpConfigPath = opts.mcpConfigPath;
    this.model = opts.model || '';
    this.extraArgs = opts.extraArgs || [];
    this.sessionId = opts.sessionId || null;
    this.proc = null;
    this.busy = false;
    this.queue = [];
    this.current = null; // 지금 처리 중인 메시지 정보
    this.stopping = false;
    this.restartCount = 0;
    this.lastStderr = '';
  }

  args() {
    const a = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--tools', '',
      '--mcp-config', this.mcpConfigPath,
      '--strict-mcp-config',
      '--allowedTools', 'mcp__ftc',
    ];
    if (this.model) a.push('--model', this.model);
    if (this.sessionId) a.push('--resume', this.sessionId);
    return a.concat(this.extraArgs);
  }

  start() {
    if (this.proc) return;
    this.stopping = false;
    const args = this.args();
    const isWin = process.platform === 'win32';
    let proc;
    const env = Object.assign({}, process.env);
    if (isWin) {
      proc = spawn([winQuote(this.cmd)].concat(args.map(winQuote)).join(' '), {
        cwd: this.cwd, env, shell: true, windowsHide: true,
      });
    } else {
      proc = spawn(this.cmd, args, { cwd: this.cwd, env });
    }
    this.proc = proc;
    this.lastStderr = '';
    this.emit('status');

    proc.on('error', err => {
      this.emit('fatal', `Claude Code를 실행하지 못했습니다 (${this.cmd}): ${err.message}. 설명서의 "Claude Code 설치"를 확인하세요.`);
    });

    readline.createInterface({ input: proc.stdout }).on('line', line => {
      line = line.trim();
      if (!line) return;
      let ev;
      try { ev = JSON.parse(line); } catch { this.emit('log', line); return; }
      this.handleEvent(ev);
    });
    readline.createInterface({ input: proc.stderr }).on('line', line => {
      this.lastStderr = (this.lastStderr + '\n' + line).slice(-2000);
      this.emit('log', '[claude] ' + line);
    });

    proc.on('exit', (code, signal) => {
      const wasBusy = this.busy;
      this.proc = null;
      this.busy = false;
      const cur = this.current;
      this.current = null;
      this.emit('status');
      if (this.stopping) return;
      this.emit('log', `Claude Code가 종료됨 (code=${code}, signal=${signal})`);
      if (wasBusy && cur) this.emit('turn_end', { meta: cur.meta, error: '중간에 끊겼습니다' });
      const hint = /log ?in|login|auth|credential|API key|401/i.test(this.lastStderr)
        ? ' 노트북 명령창에서 claude 를 한 번 실행해 로그인해 주세요.' : '';
      this.restartCount++;
      if (this.restartCount > 5) {
        this.emit('fatal', 'Claude Code가 계속 꺼집니다.' + hint + ' 마지막 오류: ' + this.lastStderr.slice(-400));
        return;
      }
      if (hint) this.emit('notice', 'Claude Code 로그인이 필요해 보입니다.' + hint);
      setTimeout(() => { this.start(); this.pump(); }, 2000);
    });
  }

  handleEvent(ev) {
    if (ev.session_id && ev.session_id !== this.sessionId) {
      this.sessionId = ev.session_id;
      this.emit('session', this.sessionId);
    }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          this.restartCount = 0;
          const servers = (ev.mcp_servers || []).map(s => `${s.name}:${s.status}`).join(', ');
          this.emit('log', `Claude Code 준비됨 (model=${ev.model || '?'}, mcp=${servers || '없음'})`);
          const ftc = (ev.mcp_servers || []).find(s => s.name === 'ftc');
          if (ftc && ftc.status !== 'connected') this.emit('notice', 'FTC 도구(MCP) 연결 실패: ' + ftc.status);
          this.emit('ready', ev);
        }
        break;
      case 'assistant': {
        const content = (ev.message && ev.message.content) || [];
        for (const block of content) {
          if (block.type === 'text' && block.text) {
            this.emit('text', { text: block.text, meta: this.current && this.current.meta });
          } else if (block.type === 'tool_use') {
            this.emit('tool', { name: block.name, input: block.input, meta: this.current && this.current.meta });
          }
        }
        break;
      }
      case 'result': {
        const cur = this.current;
        this.busy = false;
        this.current = null;
        this.emit('turn_end', {
          meta: cur && cur.meta,
          error: ev.is_error ? (ev.result || ev.subtype || '오류') : null,
          cost: ev.total_cost_usd,
          durationMs: ev.duration_ms,
        });
        this.emit('status');
        this.pump();
        break;
      }
      default:
        break;
    }
  }

  send(content, meta = {}) {
    this.queue.push({ content, meta, id: crypto.randomUUID() });
    this.emit('status');
    this.pump();
  }

  pump() {
    if (!this.proc) { this.start(); return; }
    if (this.busy || !this.queue.length) return;
    const item = this.queue.shift();
    this.current = item;
    this.busy = true;
    const line = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: item.content },
    });
    this.proc.stdin.write(line + '\n');
    this.emit('turn_start', { meta: item.meta });
    this.emit('status');
  }

  dropQueued(predicate) {
    const before = this.queue.length;
    this.queue = this.queue.filter(q => !predicate(q.meta || {}));
    if (before !== this.queue.length) this.emit('status');
  }

  interrupt() {
    this.queue = [];
    if (!this.proc || !this.busy) { this.emit('status'); return; }
    try {
      this.proc.stdin.write(JSON.stringify({
        type: 'control_request',
        request_id: 'int-' + Date.now(),
        request: { subtype: 'interrupt' },
      }) + '\n');
    } catch {}
    // 5초 안에 안 멈추면 프로세스를 다시 시작(대화는 이어짐)
    const proc = this.proc;
    setTimeout(() => {
      if (this.proc === proc && this.busy) {
        this.emit('log', '중지가 안 돼서 Claude Code를 다시 시작합니다.');
        this.restart(false);
      }
    }, 5000);
  }

  restart(newConversation) {
    if (newConversation) this.sessionId = null;
    this.queue = [];
    this.stopping = true;
    const proc = this.proc;
    this.proc = null;
    this.busy = false;
    this.current = null;
    killTree(proc);
    this.restartCount = 0;
    setTimeout(() => this.start(), 300);
  }

  stop() {
    this.stopping = true;
    killTree(this.proc);
  }

  state() {
    return {
      running: !!this.proc,
      busy: this.busy,
      queued: this.queue.length,
      kind: this.current && this.current.meta && this.current.meta.kind,
      sessionId: this.sessionId,
    };
  }
}

module.exports = { ClaudeSession };
