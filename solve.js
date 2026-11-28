// Fast drop-in for makefun-diff 1.0.0 (MIT).
//
// run(input) returns exactly what makefun-diff 1.0.0's diffPatch returns for
// every input { old, new }: make.fun's own patch of the two texts, as one
// JSON string. The rule, from the house baseline's index.js header:
//
// - Lines: a text is cut after every "\n" (the only separator; a "\r" is
//   part of its line); a last line with no "\n" is a line too. Two lines
//   are equal only when they are the same code units, newline or its
//   absence included.
// - The edit script: the common prefix of lines is kept, then the common
//   suffix of the lines left; between them, Myers's greedy search from the
//   first lines, which keeps on each diagonal the path reaching furthest
//   into the old text and, when a deletion and an insertion reach the same
//   point, the deletion's, never moves past either text's end, prunes no
//   edge diagonal, and follows every run of lines equal in both as far as
//   it goes; the first path to reach both ends is the script.
// - The patch: a line "makefun-diff/1 old=N new=M hunks=H deleted=D
//   inserted=I", then each hunk's line "@ os ol ns nl" and one line per
//   line it covers, "=" and the line if kept, "-" if deleted, "+" if
//   inserted; each run of changes lists its deletions before its
//   insertions and shows up to 3 kept lines before and after it, and two
//   runs at most 6 kept lines apart share a hunk. A line that ends its
//   text with no newline is written with one and followed by a line "%".
//   Identical texts are the first line alone.
//
// Speed: the house baseline runs the same search with a linked list of
// path objects, one allocation per diagonal per edit depth. This module
// runs the identical search on flat Int32Arrays: V holds, per diagonal,
// the old lines consumed, and one Int32Array per depth is kept so the
// script is rebuilt by walking the depths back down. Lines are compared
// by integer id (one Map pass over both texts) instead of by string.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const i = text.indexOf('\n', start);
    if (i === -1) break;
    lines.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/**
 * Myers's greedy search over the middle slices (aIds from aOff, N lines;
 * bIds from bOff, M lines), with make.fun's tie-break. Returns the edit
 * depth D and one V array per depth: Vs[d][k + d] is the old lines
 * consumed on diagonal k after d edits (or -1 when unreachable), with the
 * snake already followed. The first depth whose search reaches both ends
 * is D; kEnd is the diagonal it reached on.
 */
function myers(aIds, aOff, N, bIds, bOff, M) {
  const Vs = [];
  // Depth 0: the snake from the first lines.
  let V = new Int32Array(1);
  let x = 0;
  let y = 0;
  while (x < N && y < M && aIds[aOff + x] === bIds[bOff + y]) {
    x++;
    y++;
  }
  V[0] = x;
  Vs.push(V);
  if (x >= N && y >= M) return { D: 0, kEnd: 0, Vs };
  for (let d = 1; d <= N + M; d++) {
    const prev = Vs[d - 1];
    const plen = prev.length;
    const cur = new Int32Array(2 * d + 1);
    cur.fill(-1);
    for (let k = -d; k <= d; k += 2) {
      // Predecessor on k - 1 (a deletion) lives at prev[k + d - 2];
      // predecessor on k + 1 (an insertion) at prev[k + d].
      const iDel = k + d - 2;
      const iIns = k + d;
      const xDel = iDel >= 0 && iDel < plen ? prev[iDel] : -1;
      const xIns = iIns >= 0 && iIns < plen ? prev[iIns] : -1;
      // A move past the end of either text is no candidate.
      const canDel = xDel >= 0 && xDel < N;
      const canIns = xIns >= 0 && xIns - k - 1 < M;
      if (!canDel && !canIns) continue;
      // The candidate further into the old text, and the deletion when
      // both reach the same point: deletion reaches xDel + 1, insertion
      // reaches xIns; deletion wins when xDel >= xIns - 1.
      let nx;
      if (canDel && (!canIns || xDel >= xIns - 1)) nx = xDel + 1;
      else nx = xIns;
      let ny = nx - k;
      while (nx < N && ny < M && aIds[aOff + nx] === bIds[bOff + ny]) {
        nx++;
        ny++;
      }
      cur[k + d] = nx;
      if (nx >= N && ny >= M) return { D: d, kEnd: k, Vs: (Vs.push(cur), Vs) };
    }
    Vs.push(cur);
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/**
 * The edit script's runs, in order, rebuilt by walking the depths back
 * down from (D, kEnd). Each run is { kind, count } with kind KEEP,
 * DELETE or INSERT.
 */
function backtrace(Vs, D, kEnd, N, M) {
  const segs = [];
  let k = kEnd;
  let x = Vs[D][kEnd + D];
  for (let d = D; d >= 1; d--) {
    const prev = Vs[d - 1];
    const plen = prev.length;
    const iDel = k + d - 2;
    const iIns = k + d;
    const xDel = iDel >= 0 && iDel < plen ? prev[iDel] : -1;
    const xIns = iIns >= 0 && iIns < plen ? prev[iIns] : -1;
    const canDel = xDel >= 0 && xDel < N;
    const canIns = xIns >= 0 && xIns - k - 1 < M;
    let xPre;
    let prevK;
    let kind;
    if (canDel && (!canIns || xDel >= xIns - 1)) {
      xPre = xDel + 1;
      prevK = k - 1;
      kind = DELETE;
    } else {
      xPre = xIns;
      prevK = k + 1;
      kind = INSERT;
    }
    if (x - xPre > 0) segs.push({ kind: KEEP, count: x - xPre });
    segs.push({ kind, count: 1 });
    x = prev[prevK + (d - 1)];
    k = prevK;
  }
  if (x > 0) segs.push({ kind: KEEP, count: x });
  // Reverse into forward order, merging runs of one kind.
  const runs = [];
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === s.kind) last.count += s.count;
    else runs.push({ kind: s.kind, count: s.count });
  }
  return runs;
}

/** make.fun's own patch of the two texts (the header's rule). */
function diffPatch(oldText, newText) {
  const aLines = tokenize(oldText);
  const bLines = tokenize(newText);
  const n = aLines.length;
  const m = bLines.length;
  // One integer id per distinct line, so the search compares ints.
  const ids = new Map();
  const aIds = new Int32Array(n);
  const bIds = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const line = aLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    aIds[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const line = bLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    bIds[i] = id;
  }
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  if (N > 0 || M > 0) {
    const { D, kEnd, Vs } = myers(aIds, prefix, N, bIds, prefix, M);
    runs.push(...backtrace(Vs, D, kEnd, N, M));
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
