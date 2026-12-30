// Modal Combat — vim engine core.
// Pure state-machine: no DOM. Operates on { lines: string[], row, col, mode, ... }.
// Exposed as window.VimEngine in the browser, module.exports in node (for testing).

(function (root) {
  'use strict';

  function createState(lines) {
    return {
      lines: lines.slice(),
      row: 0,
      col: 0,
      desiredCol: 0,
      mode: 'normal', // normal | insert | visual | vline
      visAnchor: null,
      count: '',
      opPending: null, // { op: 'd'|'c'|'y', count }
      sub: null, // 'g' | 'f' | 'F' | 't' | 'T' | 'r' | 'textobj-i' | 'textobj-a' | 'qreg' | 'atreg'
      subOp: null, // the opPending that was active when a multi-key sub-sequence started (for operator+textobject etc.)
      register: { text: '', linewise: false },
      recording: null,
      macros: {},
      lastMacro: null,
      lastFind: null, // { cmd, ch }
      lastSearch: null,
      undoStack: [],
      cmdKeyLog: [],
      pendingChangeInSpan: false,
      lastChange: null,
      message: '',
      bell: false,
      insertEnterCol: 0,
      _replayBudget: 0,
      _inReplay: false,
    };
  }

  function cloneLines(lines) { return lines.slice(); }

  // ---------- text <-> row/col helpers ----------
  function linesToText(lines) { return lines.join('\n'); }
  function textToLines(text) { return text.split('\n'); }

  function indexFromRowCol(lines, row, col) {
    let idx = 0;
    for (let i = 0; i < row; i++) idx += lines[i].length + 1;
    return idx + col;
  }

  function rowColFromIndex(lines, index) {
    let i = index;
    let row = 0;
    while (row < lines.length - 1 && i > lines[row].length) {
      i -= lines[row].length + 1;
      row++;
    }
    if (i < 0) i = 0;
    return { row: row, col: i };
  }

  function lineLen(state, row) { return (state.lines[row] || '').length; }
  function maxColNormal(state, row) { return Math.max(0, lineLen(state, row) - 1); }

  function clampCursorNormal(state) {
    if (state.row < 0) state.row = 0;
    if (state.row >= state.lines.length) state.row = state.lines.length - 1;
    const max = maxColNormal(state, state.row);
    if (state.col > max) state.col = max;
    if (state.col < 0) state.col = 0;
  }

  function clampCursorInsert(state) {
    if (state.row < 0) state.row = 0;
    if (state.row >= state.lines.length) state.row = state.lines.length - 1;
    const max = lineLen(state, state.row);
    if (state.col > max) state.col = max;
    if (state.col < 0) state.col = 0;
  }

  function firstNonBlank(line) {
    const m = /\S/.exec(line);
    return m ? m.index : 0;
  }

  function moveToFirstNonBlank(state) {
    state.col = firstNonBlank(state.lines[state.row] || '');
    state.desiredCol = state.col;
  }

  // ---------- word class helpers ----------
  function charClass(ch, big) {
    if (ch === undefined) return 'space';
    if (/\s/.test(ch)) return 'space';
    if (big) return 'word';
    return /[A-Za-z0-9_]/.test(ch) ? 'word' : 'punct';
  }

  function wordForwardIndex(text, idx, big) {
    const n = text.length;
    if (idx >= n) return n;
    const cls = charClass(text[idx], big);
    if (cls !== 'space') {
      while (idx < n && charClass(text[idx], big) === cls) idx++;
    }
    while (idx < n && charClass(text[idx], big) === 'space') idx++;
    return idx;
  }

  function wordEndIndex(text, idx, big) {
    const n = text.length;
    let i = idx + 1;
    while (i < n && charClass(text[i], big) === 'space') i++;
    if (i >= n) return Math.max(0, n - 1);
    const cls = charClass(text[i], big);
    while (i + 1 < n && charClass(text[i + 1], big) === cls) i++;
    return i;
  }

  function wordBackIndex(text, idx, big) {
    let i = idx - 1;
    if (i < 0) return 0;
    while (i > 0 && charClass(text[i], big) === 'space') i--;
    if (i <= 0) return Math.max(0, i);
    const cls = charClass(text[i], big);
    while (i > 0 && charClass(text[i - 1], big) === cls) i--;
    return i;
  }

  // ---------- undo ----------
  function snapshotBeforeChange(state) {
    state.undoStack.push({ lines: cloneLines(state.lines), row: state.row, col: state.col });
    if (state.undoStack.length > 500) state.undoStack.shift();
    state.pendingChangeInSpan = true;
  }

  function undo(state) {
    const snap = state.undoStack.pop();
    if (!snap) { state.bell = true; state.message = 'already at oldest change'; return; }
    state.lines = snap.lines;
    state.row = snap.row;
    state.col = snap.col;
    clampCursorNormal(state);
  }

  // ---------- insert mode ----------
  function enterInsertMode(state, atCol) {
    state.mode = 'insert';
    if (atCol !== undefined) state.col = atCol;
    state.insertEnterCol = state.col;
  }

  function leaveInsertMode(state) {
    state.mode = 'normal';
    if (state.col > 0) state.col -= 1; // vim: cursor moves back one on Esc
    clampCursorNormal(state);
  }

  // ---------- operator range resolution ----------
  // Returns one of:
  //   { needMore: 'g'|'f'|'F'|'t'|'T'|'textobj-i'|'textobj-a' }
  //   { invalid: true }
  //   { linewise: true, fromRow, toRow, cursorAfter: {row,col} }
  //   { charwise: true, startIdx, endIdx, cursorAfter: {row,col} }  (endIdx exclusive)
  function resolveMotion(state, key, count, opCtx) {
    const row = state.row, col = state.col;
    const lines = state.lines;
    const line = lines[row] || '';

    switch (key) {
      case 'h': {
        const target = Math.max(0, col - count);
        return charRange(state, row, col, row, target, false);
      }
      case 'l': {
        const target = Math.min(maxColForMotion(state, row, opCtx), col + count);
        return charRange(state, row, col, row, target, false);
      }
      case ' ': {
        const target = Math.min(maxColForMotion(state, row, opCtx), col + count);
        return charRange(state, row, col, row, target, false);
      }
      case '0':
        return charRange(state, row, col, row, 0, false);
      case '^': {
        return charRange(state, row, col, row, firstNonBlank(line), false);
      }
      case '$': {
        const targetRow = Math.min(lines.length - 1, row + (count - 1));
        if (!opCtx) return { standalone: true, row: targetRow, col: lineLen(state, targetRow), stickEnd: true };
        return charRange(state, row, col, targetRow, lineLen(state, targetRow), true, true);
      }
      case 'j': case 'k': {
        const dir = key === 'j' ? 1 : -1;
        const targetRow = Math.max(0, Math.min(lines.length - 1, row + dir * count));
        if (opCtx) return { linewise: true, fromRow: Math.min(row, targetRow), toRow: Math.max(row, targetRow) };
        const targetCol = Math.min(state.desiredCol, maxColNormal(state, targetRow));
        return { standalone: true, row: targetRow, col: targetCol, keepDesired: true };
      }
      case 'w': case 'W': {
        const big = key === 'W';
        const text = linesToText(lines);
        let idx = indexFromRowCol(lines, row, col);
        const startIdx = idx;
        // cw/cW special case: act like e/E when not starting on whitespace
        if (opCtx && opCtx.op === 'c' && charClass(text[idx], big) !== 'space') {
          for (let i = 0; i < count; i++) idx = wordEndIndex(text, idx, big);
          return idxRange(lines, startIdx, idx, true);
        }
        for (let i = 0; i < count; i++) idx = wordForwardIndex(text, idx, big);
        if (opCtx) {
          // dw/yw end-of-line clip: don't swallow the newline / next line's leading ws
          const nl = text.indexOf('\n', startIdx);
          if (nl !== -1 && idx > nl) idx = nl;
        }
        if (!opCtx) {
          const pos = rowColFromIndex(lines, idx);
          return { standalone: true, row: pos.row, col: pos.col };
        }
        return idxRange(lines, startIdx, idx, false);
      }
      case 'b': case 'B': {
        const big = key === 'B';
        const text = linesToText(lines);
        let idx = indexFromRowCol(lines, row, col);
        const startIdx = idx;
        for (let i = 0; i < count; i++) idx = wordBackIndex(text, idx, big);
        if (!opCtx) {
          const pos = rowColFromIndex(lines, idx);
          return { standalone: true, row: pos.row, col: pos.col };
        }
        return idxRange(lines, idx, startIdx, false);
      }
      case 'e': case 'E': {
        const big = key === 'E';
        const text = linesToText(lines);
        let idx = indexFromRowCol(lines, row, col);
        const startIdx = idx;
        for (let i = 0; i < count; i++) idx = wordEndIndex(text, idx, big);
        if (!opCtx) {
          const pos = rowColFromIndex(lines, idx);
          return { standalone: true, row: pos.row, col: pos.col };
        }
        return idxRange(lines, startIdx, idx, true);
      }
      case 'g':
        return { needMore: 'g' };
      case 'f': case 'F': case 't': case 'T':
        return { needMore: key };
      case ';': {
        if (!state.lastFind) return { invalid: true };
        return doFindMotion(state, state.lastFind.cmd, state.lastFind.ch, count, true, opCtx);
      }
      case ',': {
        if (!state.lastFind) return { invalid: true };
        const inv = { f: 'F', F: 'f', t: 'T', T: 't' }[state.lastFind.cmd];
        return doFindMotion(state, inv, state.lastFind.ch, count, true, opCtx);
      }
      case '%': {
        const text = linesToText(lines);
        const idx = indexFromRowCol(lines, row, col);
        const match = findMatchingBracket(text, idx);
        if (match === -1) return { invalid: true };
        if (!opCtx) {
          const pos = rowColFromIndex(lines, match);
          return { standalone: true, row: pos.row, col: pos.col };
        }
        return idxRange(lines, Math.min(idx, match), Math.max(idx, match) + 1, true);
      }
      default:
        return { invalid: true };
    }
  }

  function maxColForMotion(state, row, opCtx) {
    return opCtx ? lineLen(state, row) : maxColNormal(state, row);
  }

  function findOpenBackward(text, start, open, close) {
    let depth = 0;
    for (let j = start; j >= 0; j--) {
      if (text[j] === close) depth++;
      else if (text[j] === open) { if (depth === 0) return j; depth--; }
    }
    return -1;
  }

  function findCloseForward(text, start, open, close) {
    let depth = 0;
    for (let j = start; j < text.length; j++) {
      if (text[j] === open) depth++;
      else if (text[j] === close) { if (depth === 0) return j; depth--; }
    }
    return -1;
  }

  function charRange(state, row, col, targetRow, targetCol, inclusive, viaDollar) {
    if (targetRow === row && targetCol === col && !inclusive) {
      return { standalone: true, row: row, col: col };
    }
    return idxRangeFromRowCol(state.lines, row, col, targetRow, targetCol, inclusive);
  }

  function idxRangeFromRowCol(lines, r1, c1, r2, c2, inclusive) {
    const i1 = indexFromRowCol(lines, r1, c1);
    const i2 = indexFromRowCol(lines, r2, c2);
    return idxRange(lines, i1, i2, inclusive);
  }

  function idxRange(lines, i1, i2, inclusive) {
    let lo = Math.min(i1, i2), hi = Math.max(i1, i2);
    if (inclusive) hi += 1;
    return { charwise: true, startIdx: lo, endIdx: hi };
  }

  function gLineMotion(state, targetRow, opCtx) {
    targetRow = Math.max(0, Math.min(state.lines.length - 1, targetRow));
    if (opCtx) return { linewise: true, fromRow: Math.min(state.row, targetRow), toRow: Math.max(state.row, targetRow) };
    return { standalone: true, row: targetRow, col: firstNonBlank(state.lines[targetRow] || '') };
  }

  function doFindMotion(state, cmd, ch, count, isRepeat, opCtx) {
    const line = state.lines[state.row] || '';
    const dir = (cmd === 'f' || cmd === 't') ? 1 : -1;
    const till = (cmd === 't' || cmd === 'T');
    let pos = state.col;
    if (isRepeat && till) pos += dir;
    for (let k = 0; k < count; k++) {
      pos += dir;
      while (pos >= 0 && pos < line.length && line[pos] !== ch) pos += dir;
      if (pos < 0 || pos >= line.length) return { invalid: true };
    }
    if (till) pos -= dir;
    const inclusive = (cmd === 'f' || cmd === 't');
    if (!opCtx) return { standalone: true, row: state.row, col: pos };
    return idxRangeFromRowCol(state.lines, state.row, state.col, state.row, pos, inclusive);
  }

  function findMatchingBracket(text, idx) {
    const pairs = { '(': ')', '[': ']', '{': '}' };
    const rev = { ')': '(', ']': '[', '}': '{' };
    // search forward on the line (not crossing further than needed) for a bracket at/after idx
    let i = idx;
    const n = text.length;
    while (i < n && text[i] !== '\n' && !(pairs[text[i]] || rev[text[i]])) i++;
    if (i >= n || text[i] === '\n') return -1;
    const ch = text[i];
    if (pairs[ch]) {
      const open = ch, close = pairs[ch];
      let depth = 1, j = i + 1;
      while (j < n) {
        if (text[j] === open) depth++;
        else if (text[j] === close) { depth--; if (depth === 0) return j; }
        j++;
      }
      return -1;
    } else {
      const close = ch, open = rev[ch];
      let depth = 1, j = i - 1;
      while (j >= 0) {
        if (text[j] === close) depth++;
        else if (text[j] === open) { depth--; if (depth === 0) return j; }
        j--;
      }
      return -1;
    }
  }

  // ---------- text objects ----------
  // Returns { startIdx, endIdx } (exclusive end) or null.
  function textObjectRange(state, kind, obj, count) {
    const lines = state.lines;
    const text = linesToText(lines);
    const idx = indexFromRowCol(lines, state.row, state.col);
    const big = obj === 'W';
    if (obj === 'w' || obj === 'W') {
      const n = text.length;
      const cls = charClass(text[idx] || '', big);
      let s = idx, e = idx;
      while (s > 0 && charClass(text[s - 1], big) === cls) s--;
      while (e < n - 1 && charClass(text[e + 1], big) === cls) e++;
      e += 1; // exclusive
      if (kind === 'a') {
        let e2 = e;
        let grabbedTrailing = false;
        while (e2 < n && charClass(text[e2], big) === 'space') { e2++; grabbedTrailing = true; }
        if (grabbedTrailing) return { startIdx: s, endIdx: e2 };
        let s2 = s;
        while (s2 > 0 && charClass(text[s2 - 1], big) === 'space') s2--;
        return { startIdx: s2, endIdx: e };
      }
      return { startIdx: s, endIdx: e };
    }
    const pairMap = { '(': ['(', ')'], ')': ['(', ')'], 'b': ['(', ')'], '{': ['{', '}'], '}': ['{', '}'], 'B': ['{', '}'], '[': ['[', ']'], ']': ['[', ']'] };
    if (pairMap[obj]) {
      const [open, close] = pairMap[obj];
      const s = text[idx] === open ? idx : findOpenBackward(text, idx, open, close);
      if (s === -1) return null;
      const e = findCloseForward(text, s + 1, open, close);
      if (e === -1) return null;
      if (kind === 'a') return { startIdx: s, endIdx: e + 1 };
      return { startIdx: s + 1, endIdx: e };
    }
    if (obj === '"' || obj === "'") {
      const row = state.row;
      const line = lines[row];
      const lineStartIdx = idx - state.col;
      const quotes = [];
      for (let k = 0; k < line.length; k++) if (line[k] === obj) quotes.push(k);
      for (let p = 0; p + 1 < quotes.length; p += 2) {
        const qs = quotes[p], qe = quotes[p + 1];
        if (state.col <= qe) {
          if (kind === 'a') return { startIdx: lineStartIdx + qs, endIdx: lineStartIdx + qe + 1 };
          return { startIdx: lineStartIdx + qs + 1, endIdx: lineStartIdx + qe };
        }
      }
      return null;
    }
    return null;
  }

  // ---------- operator application ----------
  function applyOperator(state, op, range) {
    if (range.linewise) {
      const fromRow = range.fromRow, toRow = range.toRow;
      const text = state.lines.slice(fromRow, toRow + 1).join('\n');
      if (op === 'y') {
        state.register = { text: text, linewise: true };
        state.row = fromRow; state.col = firstNonBlank(state.lines[fromRow] || '');
        return;
      }
      snapshotBeforeChange(state);
      state.register = { text: text, linewise: true };
      state.lines.splice(fromRow, toRow - fromRow + 1);
      if (op === 'c') {
        state.lines.splice(fromRow, 0, '');
        state.row = fromRow; state.col = 0;
        enterInsertMode(state, 0);
      } else {
        if (state.lines.length === 0) state.lines.push('');
        state.row = Math.min(fromRow, state.lines.length - 1);
        moveToFirstNonBlank(state);
      }
      return;
    }
    const startIdx = range.startIdx, endIdx = Math.max(range.startIdx, range.endIdx);
    const text = linesToText(state.lines);
    const removed = text.slice(startIdx, endIdx);
    if (op === 'y') {
      state.register = { text: removed, linewise: false };
      const pos = rowColFromIndex(state.lines, startIdx);
      state.row = pos.row; state.col = pos.col; clampCursorNormal(state);
      return;
    }
    snapshotBeforeChange(state);
    state.register = { text: removed, linewise: false };
    const newText = text.slice(0, startIdx) + text.slice(endIdx);
    state.lines = textToLines(newText);
    const pos = rowColFromIndex(state.lines, startIdx);
    state.row = pos.row; state.col = pos.col;
    if (op === 'c') enterInsertMode(state, pos.col);
    else clampCursorNormal(state);
  }

  // ---------- paste ----------
  function paste(state, after, count) {
    if (!state.register.text) { state.bell = true; return; }
    snapshotBeforeChange(state);
    if (state.register.linewise) {
      const piece = textToLines(state.register.text);
      const insertAt = after ? state.row + 1 : state.row;
      let toInsert = [];
      for (let i = 0; i < count; i++) toInsert = toInsert.concat(piece);
      state.lines.splice(insertAt, 0, ...toInsert);
      state.row = insertAt;
      moveToFirstNonBlank(state);
    } else {
      const text = linesToText(state.lines);
      const idx = indexFromRowCol(state.lines, state.row, state.col);
      const insertIdx = after ? idx + (lineLen(state, state.row) > 0 ? 1 : 0) : idx;
      const pasteText = state.register.text.repeat(count);
      const newText = text.slice(0, insertIdx) + pasteText + text.slice(insertIdx);
      state.lines = textToLines(newText);
      const endIdx = insertIdx + pasteText.length - 1;
      const pos = rowColFromIndex(state.lines, Math.max(insertIdx, endIdx));
      state.row = pos.row; state.col = pos.col;
    }
  }

  // ---------- visual mode ----------
  function visualRange(state) {
    const a = indexFromRowCol(state.lines, state.visAnchor.row, state.visAnchor.col);
    const b = indexFromRowCol(state.lines, state.row, state.col);
    const lo = Math.min(a, b), hi = Math.max(a, b) + 1;
    return { startIdx: lo, endIdx: hi };
  }

  function visualLineRange(state) {
    return { fromRow: Math.min(state.visAnchor.row, state.row), toRow: Math.max(state.visAnchor.row, state.row) };
  }

  // ---------- macros / dot-repeat ----------
  function playMacro(state, letter, count) {
    const keys = state.macros[letter];
    if (!keys) { state.bell = true; return; }
    state.lastMacro = letter;
    for (let i = 0; i < count; i++) {
      for (const k of keys) {
        if (state._replayBudget-- <= 0) { state.message = 'macro aborted: too long'; return; }
        applyKey(state, k, true);
      }
    }
  }

  function replayKeys(state, keys) {
    const savedLog = state.cmdKeyLog;
    state.cmdKeyLog = [];
    for (const k of keys) {
      if (state._replayBudget-- <= 0) { state.message = 'repeat aborted: too long'; break; }
      applyKey(state, k, true);
    }
    state.cmdKeyLog = savedLog;
  }

  // ---------- main dispatch ----------
  function resetPending(state) {
    state.count = ''; state.opPending = null; state.sub = null; state.subOp = null;
  }

  function currentCount(state) {
    return state.count ? parseInt(state.count, 10) : 1;
  }

  function isIdle(state) {
    return state.mode === 'normal' && !state.opPending && !state.sub && state.count === '';
  }

  function finishMotionOrOperator(state, key) {
    const opCtx = state.opPending;
    const count = currentCount(state) * (opCtx ? opCtx.count : 1);
    const result = resolveMotion(state, key, count, opCtx);
    if (result.needMore) { state.sub = result.needMore; state.subOp = opCtx; return; }
    if (result.invalid) { state.bell = true; resetPending(state); return; }
    if (!opCtx) {
      if (result.standalone) {
        state.row = result.row; state.col = result.col;
        if (!result.keepDesired) state.desiredCol = result.stickEnd ? Infinity : state.col;
        clampCursorNormal(state);
      } else if (result.charwise) {
        const pos = rowColFromIndex(state.lines, result.startIdx === indexFromRowCol(state.lines, state.row, state.col) ? result.endIdx : result.startIdx);
        state.row = pos.row; state.col = pos.col; clampCursorNormal(state);
        state.desiredCol = state.col;
      }
      resetPending(state);
      return;
    }
    applyOperator(state, opCtx.op, result);
    resetPending(state);
  }

  function handleTextObject(state, kind, obj) {
    const range = textObjectRange(state, kind, obj);
    const opCtx = state.subOp;
    resetPending(state);
    if (!range) { state.bell = true; return; }
    if (state.mode === 'visual' || state.mode === 'vline') {
      const p1 = rowColFromIndex(state.lines, range.startIdx);
      const p2 = rowColFromIndex(state.lines, Math.max(range.startIdx, range.endIdx - 1));
      state.visAnchor = { row: p1.row, col: p1.col };
      state.row = p2.row; state.col = p2.col;
      return;
    }
    if (opCtx) applyOperator(state, opCtx.op, { charwise: true, startIdx: range.startIdx, endIdx: range.endIdx });
  }

  function dispatchNormal(state, key) {
    // sub-states awaiting a second key
    if (state.sub === 'f' || state.sub === 'F' || state.sub === 't' || state.sub === 'T') {
      const cmd = state.sub;
      const opCtx = state.subOp;
      const count = currentCount(state) * (opCtx ? opCtx.count : 1);
      resetPending(state);
      state.lastFind = { cmd: cmd, ch: key };
      const result = doFindMotion(state, cmd, key, count, false, opCtx);
      if (result.invalid) { state.bell = true; return; }
      if (!opCtx) {
        if (state.mode !== 'visual' && state.mode !== 'vline') { state.row = result.row; state.col = result.col; clampCursorNormal(state); state.desiredCol = state.col; }
        else { state.row = result.row; state.col = result.col; }
      } else {
        applyOperator(state, opCtx.op, result);
      }
      return;
    }
    if (state.sub === 'r') {
      const count = currentCount(state);
      resetPending(state);
      if (key === '<Esc>') return;
      const line = state.lines[state.row] || '';
      if (state.col + count > line.length) { state.bell = true; return; }
      snapshotBeforeChange(state);
      const chars = (key === '<CR>') ? '\n'.repeat(count) : key.repeat(count);
      if (key === '<CR>') {
        const before = line.slice(0, state.col), after = line.slice(state.col + count);
        state.lines.splice(state.row, 1, before, after);
        state.row += 1; state.col = 0;
      } else {
        state.lines[state.row] = line.slice(0, state.col) + chars + line.slice(state.col + count);
        state.col += count - 1;
      }
      clampCursorNormal(state);
      return;
    }
    if (state.sub === 'textobj-i' || state.sub === 'textobj-a') {
      const kind = state.sub === 'textobj-i' ? 'i' : 'a';
      handleTextObject(state, kind, key);
      return;
    }
    if (state.sub === 'qreg') {
      resetPending(state);
      if (/^[a-z0-9]$/.test(key)) { state.recording = key; state.macros[key] = []; state.message = 'recording @' + key; }
      return;
    }
    if (state.sub === 'atreg') {
      const count = currentCount(state);
      resetPending(state);
      const letter = key === '@' ? state.lastMacro : key;
      if (letter && state.macros[letter]) playMacro(state, letter, count);
      else state.bell = true;
      return;
    }

    // count accumulation
    if (/^[1-9]$/.test(key) || (state.count !== '' && key === '0')) {
      state.count += key;
      return;
    }

    switch (key) {
      case 'h': case 'l': case 'j': case 'k': case '0': case '^': case '$':
      case 'w': case 'W': case 'b': case 'B': case 'e': case 'E': case '%':
      case ';': case ',':
        finishMotionOrOperator(state, key);
        return;
      case 'G': {
        const hasCount = state.count !== '';
        const count = currentCount(state);
        const opCtx = state.opPending;
        resetPending(state);
        const target = hasCount ? count - 1 : state.lines.length - 1;
        const r = gLineMotion(state, target, opCtx);
        if (opCtx) { applyOperator(state, opCtx.op, r); return; }
        state.row = r.row; state.col = r.col; clampCursorNormal(state);
        state.desiredCol = state.col;
        return;
      }
      case 'g':
        state.sub = 'gg-wait';
        return;
      case 'f': case 'F': case 't': case 'T':
        state.sub = key; state.subOp = state.opPending;
        return;
      case 'd': case 'c': case 'y': {
        if (state.opPending && state.opPending.op === key) {
          const count = currentCount(state) * state.opPending.count;
          const fromRow = state.row, toRow = Math.min(state.lines.length - 1, state.row + count - 1);
          const op = state.opPending.op;
          resetPending(state);
          applyOperator(state, op, { linewise: true, fromRow: fromRow, toRow: toRow });
          return;
        }
        const count = currentCount(state);
        state.opPending = { op: key, count: count };
        state.count = '';
        return;
      }
      case 'i': case 'a': {
        if (state.opPending) { state.subOp = state.opPending; state.sub = 'textobj-' + key; return; }
        resetPending(state);
        if (key === 'i') enterInsertMode(state); else enterInsertMode(state, Math.min(lineLen(state, state.row), state.col + 1));
        snapshotBeforeChange(state);
        return;
      }
      case 'I': {
        resetPending(state); moveToFirstNonBlank(state); enterInsertMode(state, state.col); snapshotBeforeChange(state); return;
      }
      case 'A': {
        resetPending(state); enterInsertMode(state, lineLen(state, state.row)); snapshotBeforeChange(state); return;
      }
      case 'o': {
        resetPending(state); snapshotBeforeChange(state);
        state.lines.splice(state.row + 1, 0, '');
        state.row += 1; enterInsertMode(state, 0);
        return;
      }
      case 'O': {
        resetPending(state); snapshotBeforeChange(state);
        state.lines.splice(state.row, 0, '');
        enterInsertMode(state, 0);
        return;
      }
      case 'x': {
        const count = currentCount(state); resetPending(state);
        const line = state.lines[state.row] || '';
        if (line.length === 0) { state.bell = true; return; }
        snapshotBeforeChange(state);
        const end = Math.min(line.length, state.col + count);
        state.register = { text: line.slice(state.col, end), linewise: false };
        state.lines[state.row] = line.slice(0, state.col) + line.slice(end);
        clampCursorNormal(state);
        return;
      }
      case 'X': {
        const count = currentCount(state); resetPending(state);
        const line = state.lines[state.row] || '';
        const start = Math.max(0, state.col - count);
        if (start === state.col) { state.bell = true; return; }
        snapshotBeforeChange(state);
        state.register = { text: line.slice(start, state.col), linewise: false };
        state.lines[state.row] = line.slice(0, start) + line.slice(state.col);
        state.col = start; clampCursorNormal(state);
        return;
      }
      case 'D': {
        resetPending(state);
        applyOperator(state, 'd', idxRangeFromRowCol(state.lines, state.row, state.col, state.row, lineLen(state, state.row), false));
        return;
      }
      case 'C': {
        resetPending(state);
        applyOperator(state, 'c', idxRangeFromRowCol(state.lines, state.row, state.col, state.row, lineLen(state, state.row), false));
        return;
      }
      case 'Y': {
        const count = currentCount(state); resetPending(state);
        applyOperator(state, 'y', { linewise: true, fromRow: state.row, toRow: Math.min(state.lines.length - 1, state.row + count - 1) });
        return;
      }
      case 'r':
        state.sub = 'r';
        return;
      case '~': {
        const count = currentCount(state); resetPending(state);
        const line = state.lines[state.row] || '';
        if (line.length === 0) { state.bell = true; return; }
        snapshotBeforeChange(state);
        const end = Math.min(line.length, state.col + count);
        let out = '';
        for (let i = state.col; i < end; i++) {
          const c = line[i];
          out += c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase();
        }
        state.lines[state.row] = line.slice(0, state.col) + out + line.slice(end);
        state.col = Math.min(end, maxColNormal(state, state.row));
        return;
      }
      case 'J': {
        const count = Math.max(2, currentCount(state)); resetPending(state);
        snapshotBeforeChange(state);
        let joins = Math.min(count - 1, state.lines.length - 1 - state.row);
        for (let i = 0; i < joins; i++) {
          const a = state.lines[state.row];
          const b = state.lines[state.row + 1] !== undefined ? state.lines[state.row + 1].replace(/^\s+/, '') : '';
          const sep = (a.length > 0 && !/\s$/.test(a) && b.length > 0) ? ' ' : '';
          state.col = a.length;
          state.lines.splice(state.row, 2, a + sep + b);
        }
        clampCursorNormal(state);
        return;
      }
      case 'p': {
        const count = currentCount(state); resetPending(state);
        paste(state, true, count);
        return;
      }
      case 'P': {
        const count = currentCount(state); resetPending(state);
        paste(state, false, count);
        return;
      }
      case 'u': {
        const count = currentCount(state); resetPending(state);
        for (let i = 0; i < count; i++) undo(state);
        return;
      }
      case '.': {
        resetPending(state);
        if (state.lastChange && state.lastChange.length) replayKeys(state, state.lastChange);
        return;
      }
      case 'v': {
        resetPending(state);
        state.mode = 'visual'; state.visAnchor = { row: state.row, col: state.col };
        return;
      }
      case 'V': {
        resetPending(state);
        state.mode = 'vline'; state.visAnchor = { row: state.row, col: state.col };
        return;
      }
      case 'q': {
        if (state.recording) {
          const letter = state.recording;
          // drop the trailing 'q' that stops recording (already pushed by caller before dispatch)
          const seq = state.macros[letter];
          if (seq && seq.length && seq[seq.length - 1] === 'q') seq.pop();
          state.recording = null; state.message = 'recorded @' + letter;
          resetPending(state);
          return;
        }
        resetPending(state); state.sub = 'qreg';
        return;
      }
      case '@':
        state.sub = 'atreg';
        return;
      case '/':
        resetPending(state);
        state.mode = 'cmdline';
        state.cmdlineBuffer = '';
        return;
      case 'n': {
        resetPending(state);
        runSearch(state, state.lastSearch, 1);
        return;
      }
      case 'N': {
        resetPending(state);
        runSearch(state, state.lastSearch, -1);
        return;
      }
      case '<Esc>':
        resetPending(state);
        return;
      default:
        resetPending(state);
        state.bell = true;
        return;
    }
  }

  function dispatchGgWait(state, key) {
    const hadCount = state.count !== '';
    const count = currentCount(state);
    const opCtx = state.opPending;
    resetPending(state);
    if (key !== 'g') { state.bell = true; return; }
    const target = hadCount ? count - 1 : 0;
    const r = gLineMotion(state, target, opCtx);
    if (opCtx) { applyOperator(state, opCtx.op, r); return; }
    state.row = r.row; state.col = r.col; clampCursorNormal(state);
    state.desiredCol = state.col;
  }

  function dispatchVisual(state, key) {
    if (state.sub === 'f' || state.sub === 'F' || state.sub === 't' || state.sub === 'T') {
      const cmd = state.sub; const count = currentCount(state); resetPending(state);
      state.lastFind = { cmd: cmd, ch: key };
      const result = doFindMotion(state, cmd, key, count, false, null);
      if (!result.invalid) { state.row = result.row; state.col = result.col; }
      return;
    }
    if (state.sub === 'textobj-i' || state.sub === 'textobj-a') {
      handleTextObject(state, state.sub === 'textobj-i' ? 'i' : 'a', key);
      return;
    }
    if (/^[1-9]$/.test(key) || (state.count !== '' && key === '0')) { state.count += key; return; }
    if (key === 'i' || key === 'a') { state.sub = 'textobj-' + key; return; }
    if (key === 'g') { state.sub = 'gg-wait'; return; }
    if (key === 'f' || key === 'F' || key === 't' || key === 'T') { state.sub = key; return; }

    switch (key) {
      case 'h': case 'l': case 'j': case 'k': case '0': case '^': case '$':
      case 'w': case 'W': case 'b': case 'B': case 'e': case 'E': case '%': case ';': case ',': {
        const count = currentCount(state);
        const result = resolveMotion(state, key, count, null);
        resetPending(state);
        if (result.standalone) { state.row = result.row; state.col = result.col; }
        else if (result.charwise) {
          const cur = indexFromRowCol(state.lines, state.row, state.col);
          const target = (result.startIdx === cur) ? result.endIdx : result.startIdx;
          const pos = rowColFromIndex(state.lines, target);
          state.row = pos.row; state.col = pos.col;
        }
        return;
      }
      case 'G': {
        const hasCount = state.count !== ''; const count = currentCount(state); resetPending(state);
        const target = hasCount ? count - 1 : state.lines.length - 1;
        state.row = Math.max(0, Math.min(state.lines.length - 1, target));
        return;
      }
      case 'o': { // swap anchor/cursor
        resetPending(state);
        const a = state.visAnchor; state.visAnchor = { row: state.row, col: state.col }; state.row = a.row; state.col = a.col;
        return;
      }
      case 'd': case 'c': case 'y': {
        resetPending(state);
        const linewise = state.mode === 'vline';
        const range = linewise ? visualLineRange(state) : visualRange(state);
        state.mode = 'normal';
        applyOperator(state, key, linewise ? { linewise: true, fromRow: range.fromRow, toRow: range.toRow } : { charwise: true, startIdx: range.startIdx, endIdx: range.endIdx });
        return;
      }
      case '~': {
        resetPending(state);
        const range = state.mode === 'vline' ? null : visualRange(state);
        state.mode = 'normal';
        if (range) {
          snapshotBeforeChange(state);
          const text = linesToText(state.lines);
          const seg = text.slice(range.startIdx, range.endIdx);
          const flipped = seg.replace(/[A-Za-z]/g, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
          const newText = text.slice(0, range.startIdx) + flipped + text.slice(range.endIdx);
          state.lines = textToLines(newText);
          const pos = rowColFromIndex(state.lines, range.startIdx);
          state.row = pos.row; state.col = pos.col; clampCursorNormal(state);
        }
        return;
      }
      case '<Esc>':
        resetPending(state); state.mode = 'normal'; clampCursorNormal(state);
        return;
      default:
        resetPending(state); state.bell = true;
        return;
    }
  }

  function dispatchInsert(state, key) {
    if (key === '<Esc>') { leaveInsertMode(state); return; }
    const row = state.row, col = state.col;
    const line = state.lines[row] || '';
    state.pendingChangeInSpan = true;
    if (key === '<BS>') {
      if (col > 0) { state.lines[row] = line.slice(0, col - 1) + line.slice(col); state.col -= 1; }
      else if (row > 0) {
        const prevLen = state.lines[row - 1].length;
        state.lines[row - 1] = state.lines[row - 1] + line;
        state.lines.splice(row, 1);
        state.row -= 1; state.col = prevLen;
      }
      return;
    }
    if (key === '<CR>') {
      state.lines.splice(row, 1, line.slice(0, col), line.slice(col));
      state.row += 1; state.col = 0;
      return;
    }
    if (key.length === 1) {
      state.lines[row] = line.slice(0, col) + key + line.slice(col);
      state.col += 1;
      return;
    }
  }

  function dispatchKey(state, key) {
    if (state.mode === 'insert') { dispatchInsert(state, key); return; }
    if (state.mode === 'cmdline') { dispatchCmdline(state, key); return; }
    if (state.mode === 'visual' || state.mode === 'vline') {
      if (state.sub === 'gg-wait') { dispatchGgWait(state, key); return; }
      dispatchVisual(state, key); return;
    }
    if (state.sub === 'gg-wait') { dispatchGgWait(state, key); return; }
    dispatchNormal(state, key);
  }

  function dispatchCmdline(state, key) {
    if (key === '<Esc>') { state.mode = 'normal'; state.cmdlineBuffer = ''; return; }
    if (key === '<CR>') {
      const pattern = state.cmdlineBuffer;
      state.mode = 'normal';
      state.cmdlineBuffer = '';
      if (!pattern) { state.bell = true; return; }
      state.lastSearch = pattern;
      runSearch(state, pattern, 1);
      return;
    }
    if (key === '<BS>') { state.cmdlineBuffer = state.cmdlineBuffer.slice(0, -1); return; }
    if (key.length === 1) { state.cmdlineBuffer += key; }
  }

  // Literal substring search, wrapping, starting just past/before the cursor.
  function runSearch(state, pattern, dir) {
    if (!pattern) { state.bell = true; return; }
    const text = linesToText(state.lines);
    const cur = indexFromRowCol(state.lines, state.row, state.col);
    let foundIdx = -1;
    if (dir > 0) {
      foundIdx = text.indexOf(pattern, cur + 1);
      if (foundIdx === -1) foundIdx = text.indexOf(pattern);
    } else {
      foundIdx = text.lastIndexOf(pattern, cur - 1);
      if (foundIdx === -1) foundIdx = text.lastIndexOf(pattern);
    }
    if (foundIdx === -1) { state.bell = true; state.message = 'pattern not found: ' + pattern; return; }
    const pos = rowColFromIndex(state.lines, foundIdx);
    state.row = pos.row; state.col = pos.col; state.desiredCol = pos.col;
  }

  function applyKey(state, key, isReplay) {
    state.message = ''; state.bell = false;
    if (!isReplay) state._replayBudget = 20000;

    if (state.recording && !(key === 'q' && state.mode === 'normal' && !state.opPending && !state.sub)) {
      state.macros[state.recording].push(key);
    } else if (state.recording && key === 'q') {
      state.macros[state.recording].push(key); // popped off in dispatch if it's the stop-key
    }

    const wasIdleBeforeNonDot = isIdle(state) && key !== '.';
    if (key !== '.' && !isReplay) {
      // start a fresh command log if we were idle
      if (isIdle(state)) { state.cmdKeyLog = []; state.pendingChangeInSpan = false; }
      state.cmdKeyLog.push(key);
    } else if (key !== '.' && isReplay) {
      if (isIdle(state)) { state.cmdKeyLog = []; state.pendingChangeInSpan = false; }
      state.cmdKeyLog.push(key);
    }

    dispatchKey(state, key);

    if (key !== '.' && isIdle(state)) {
      if (state.pendingChangeInSpan) state.lastChange = state.cmdKeyLog.slice();
      state.cmdKeyLog = [];
      state.pendingChangeInSpan = false;
    }
  }

  // ---------- public API ----------
  const VimEngine = {
    createState,
    applyKey,
    linesToText,
    textToLines,
    indexFromRowCol,
    rowColFromIndex,
    firstNonBlank,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = VimEngine;
  } else {
    root.VimEngine = VimEngine;
  }
})(typeof window !== 'undefined' ? window : globalThis);
