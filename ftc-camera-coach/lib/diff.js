// 간단한 줄 단위 diff (승인 화면용)
'use strict';

function lineDiff(oldText, newText) {
  const a = String(oldText || '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText || '').replace(/\r\n/g, '\n').split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre &&
         a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);

  let mid = [];
  if (am.length * bm.length > 4_000_000) {
    // 너무 크면 통째로 바꿈으로 표시
    mid = am.map(t => ['-', t]).concat(bm.map(t => ['+', t]));
  } else {
    const n = am.length, m = bm.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) { mid.push([' ', am[i]]); i++; j++; }
      else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) { mid.push(['-', am[i]]); i++; }
      else { mid.push(['+', bm[j]]); j++; }
    }
  }

  // 줄 번호를 붙이고, 바뀐 곳 주변 3줄만 남긴다
  const all = [];
  for (let k = 0; k < pre; k++) all.push({ op: ' ', text: a[k], o: k + 1, n: k + 1 });
  let o = pre, nn = pre;
  for (const [op, text] of mid) {
    if (op === ' ') { o++; nn++; all.push({ op, text, o, n: nn }); }
    else if (op === '-') { o++; all.push({ op, text, o, n: null }); }
    else { nn++; all.push({ op, text, o: null, n: nn }); }
  }
  for (let k = a.length - suf; k < a.length; k++) {
    o++; nn++; all.push({ op: ' ', text: a[k], o, n: nn });
  }

  const CONTEXT = 3;
  const keep = new Array(all.length).fill(false);
  all.forEach((l, idx) => {
    if (l.op !== ' ') for (let d = -CONTEXT; d <= CONTEXT; d++) if (all[idx + d]) keep[idx + d] = true;
  });
  const out = [];
  let skipped = 0;
  all.forEach((l, idx) => {
    if (keep[idx]) {
      if (skipped) { out.push({ op: '~', text: `… ${skipped}줄 같음 …` }); skipped = 0; }
      out.push(l);
    } else skipped++;
  });
  if (skipped) out.push({ op: '~', text: `… ${skipped}줄 같음 …` });

  const added = all.filter(l => l.op === '+').length;
  const removed = all.filter(l => l.op === '-').length;
  return { lines: out, added, removed };
}

module.exports = { lineDiff };
