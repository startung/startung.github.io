// Modal Combat — game controller. Wires VimEngine + VimLevels to the DOM.
(function () {
  'use strict';

  const LEVELS = window.VimLevels.LEVELS;
  const ADVENTURE = window.VimLevels.ADVENTURE;
  const GOLF = window.VimLevels.GOLF;
  const Engine = window.VimEngine;

  const PROGRESS_KEY = 'modalcombat_progress_v1';

  const FULL_REFERENCE = [
    { group: 'Move', items: [['h', 'left'], ['j', 'down'], ['k', 'up'], ['l', 'right'], ['0', 'start of line'], ['^', 'first non-blank'], ['$', 'end of line'], ['w', 'next word'], ['b', 'prev word'], ['e', 'end of word'], ['gg', 'first line'], ['G', 'last line'], ['%', 'matching bracket']] },
    { group: 'Find', items: [['f{c}', 'find char forward'], ['F{c}', 'find char backward'], ['t{c}', 'till char forward'], ['T{c}', 'till char backward'], [';', 'repeat find'], [',', 'repeat find reverse'], ['/{s}<CR>', 'search forward'], ['n', 'next match'], ['N', 'prev match']] },
    { group: 'Edit', items: [['x', 'delete char'], ['r{c}', 'replace char'], ['~', 'toggle case'], ['J', 'join lines'], ['dd', 'delete line'], ['yy', 'yank line'], ['p', 'paste after'], ['P', 'paste before'], ['D', 'delete to EOL'], ['C', 'change to EOL'], ['u', 'undo'], ['.', 'repeat change']] },
    { group: 'Insert', items: [['i', 'insert before'], ['a', 'insert after'], ['I', 'insert at line start'], ['A', 'insert at line end'], ['o', 'open line below'], ['O', 'open line above'], ['<Esc>', 'back to normal']] },
    { group: 'Operators', items: [['d{motion}', 'delete'], ['c{motion}', 'change'], ['y{motion}', 'yank'], ['v', 'visual select'], ['V', 'visual line select']] },
    { group: 'Text objects', items: [['iw / aw', 'inner / a word'], ['i( / a(', 'inner / a parens'], ['i" / a"', 'inner / a quotes']] },
    { group: 'Macros', items: [['qa...q', 'record into register a'], ['@a', 'play macro a'], ['@@', 'repeat last macro'], ['3@a', 'play macro 3 times']] },
  ];

  function loadProgress() {
    try {
      const raw = localStorage.getItem(PROGRESS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }

  function saveProgress(progress) {
    try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(progress)); } catch (e) { /* ignore */ }
  }

  function findCharInGrid(grid, ch) {
    for (let r = 0; r < grid.length; r++) {
      const c = grid[r].indexOf(ch);
      if (c !== -1) return { row: r, col: c };
    }
    return null;
  }

  const App = {
    progress: loadProgress(),
    view: 'menu',
    level: null,
    state: null,
    goalCell: null,
    keyCount: 0,
    won: false,
    bellTimer: null,

    el: {},

    init() {
      this.el.topbarTotals = document.getElementById('topbar-totals');
      this.el.menuView = document.getElementById('menu-view');
      this.el.playView = document.getElementById('play-view');
      this.el.levelHeader = document.getElementById('level-header');
      this.el.cheatsheet = document.getElementById('cheatsheet');
      this.el.buffer = document.getElementById('buffer');
      this.el.statusline = document.getElementById('statusline');
      this.el.side = document.getElementById('play-side');
      this.el.winOverlay = document.getElementById('win-overlay');
      this.el.bellFlash = document.getElementById('bell-flash');
      this.el.helpModal = document.getElementById('help-modal');

      document.getElementById('btn-help').addEventListener('click', () => this.openHelp());
      document.getElementById('help-close').addEventListener('click', () => this.closeHelp());
      this.el.helpModal.addEventListener('click', (e) => { if (e.target === this.el.helpModal) this.closeHelp(); });
      document.getElementById('btn-quit').addEventListener('click', () => this.showMenu());

      this.buildHelpModal();
      document.addEventListener('keydown', (e) => this.onKeydown(e));
    },

    resumePlaying(level, savedState, keyCount) {
      this.level = level;
      this.state = savedState;
      this.keyCount = keyCount || 0;
      this.won = false;
      this.goalCell = level.kind === 'adventure' ? findCharInGrid(level.grid, 'T') : null;
      this.view = 'play';
      this.el.menuView.hidden = true;
      this.el.playView.hidden = false;
      this.el.winOverlay.hidden = true;
      this.renderLevelHeader();
      this.renderCheatsheet();
      this.renderSide();
      this.renderAll();
    },

    // ---------- persistence ----------
    recordResult(levelId, stars, keys) {
      const prev = this.progress[levelId];
      if (!prev || stars > prev.stars || (stars === prev.stars && keys < prev.bestKeys)) {
        this.progress[levelId] = { stars: Math.max(stars, prev ? prev.stars : 0), bestKeys: prev ? Math.min(keys, prev.bestKeys) : keys };
        saveProgress(this.progress);
      }
    },

    isUnlocked(track, index) {
      if (index === 0) return true;
      const prevId = track[index - 1].id;
      return !!(this.progress[prevId] && this.progress[prevId].stars > 0);
    },

    totalStars() {
      let got = 0, max = LEVELS.length * 3;
      for (const l of LEVELS) if (this.progress[l.id]) got += this.progress[l.id].stars;
      return { got, max };
    },

    // ---------- menu ----------
    showMenu() {
      this.view = 'menu';
      this.el.playView.hidden = true;
      this.el.menuView.hidden = false;
      this.el.winOverlay.hidden = true;
      this.renderMenu();
      this.renderTotals();
    },

    renderTotals() {
      const t = this.totalStars();
      this.el.topbarTotals.textContent = `${t.got} / ${t.max} ★`;
    },

    renderMenu() {
      this.el.menuView.innerHTML = '';
      const intro = document.createElement('p');
      intro.className = 'menu-intro';
      intro.innerHTML = 'Two tracks. <strong>Adventure</strong> teaches motions through a dungeon crawl — no typing required. <strong>Golf</strong> hands you real text with a bug to fix; solve it in as few keystrokes as possible. Clear a level to unlock the next one in its track. Navigate this menu with <kbd>h</kbd><kbd>j</kbd><kbd>k</kbd><kbd>l</kbd> and press Enter.';
      this.el.menuView.appendChild(intro);
      this.el.menuView.appendChild(this.buildTrack('Adventure', 'move & fight', ADVENTURE));
      this.el.menuView.appendChild(this.buildTrack('Golf', 'edit text, fewest keystrokes wins', GOLF));
      const first = this.el.menuView.querySelector('.level-card:not(.locked)');
      if (first) first.focus();
    },

    buildTrack(name, desc, levels) {
      const wrap = document.createElement('div');
      wrap.className = 'track';
      const h2 = document.createElement('h2');
      h2.innerHTML = `<span>${name}</span><span class="track-desc">${desc}</span>`;
      wrap.appendChild(h2);
      const grid = document.createElement('div');
      grid.className = 'level-grid';
      levels.forEach((level, i) => {
        const unlocked = this.isUnlocked(levels, i);
        const card = document.createElement('button');
        card.className = 'level-card' + (unlocked ? '' : ' locked');
        card.disabled = !unlocked;
        const prog = this.progress[level.id];
        const stars = prog ? prog.stars : 0;
        card.innerHTML = `
          <div class="num">${name.toUpperCase()} ${i + 1}</div>
          <div class="title">${level.title}</div>
          <div class="stars">${this.starString(stars)}</div>
        `;
        if (unlocked) card.addEventListener('click', () => this.startLevel(level));
        grid.appendChild(card);
      });
      wrap.appendChild(grid);
      return wrap;
    },

    starString(n) {
      let s = '';
      for (let i = 0; i < 3; i++) s += i < n ? '★' : '<span class="dim">★</span>';
      return n > 0 ? s : '';
    },

    // ---------- level setup ----------
    startLevel(level) {
      this.level = level;
      this.keyCount = 0;
      this.won = false;

      if (level.kind === 'golf') {
        this.state = Engine.createState(level.start.slice());
        this.goalCell = null;
      } else {
        const start = findCharInGrid(level.grid, '@');
        const lines = level.grid.map((l, i) => i === start.row ? l.slice(0, start.col) + '.' + l.slice(start.col + 1) : l);
        this.state = Engine.createState(lines);
        this.state.row = start.row; this.state.col = start.col; this.state.desiredCol = start.col;
        this.goalCell = findCharInGrid(level.grid, 'T');
      }

      this.view = 'play';
      this.el.menuView.hidden = true;
      this.el.playView.hidden = false;
      this.el.winOverlay.hidden = true;
      document.body.className = 'mode-normal';
      this.renderLevelHeader();
      this.renderCheatsheet();
      this.renderSide();
      this.renderAll();
    },

    renderLevelHeader() {
      const level = this.level;
      const track = level.kind === 'golf' ? GOLF : ADVENTURE;
      const idx = track.findIndex((l) => l.id === level.id);
      this.el.levelHeader.innerHTML = `
        <div class="crumbs"><span>${level.kind === 'golf' ? 'GOLF' : 'ADVENTURE'} ${idx + 1} / ${track.length}</span><span>par ${level.par}</span></div>
        <h2>${level.title}</h2>
        <div class="briefing">${level.briefing}</div>
      `;
    },

    renderCheatsheet() {
      this.el.cheatsheet.innerHTML = '';
      for (const [key, desc] of this.level.teaches) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.innerHTML = `<kbd>${escapeHtml(key)}</kbd><span class="desc">${escapeHtml(desc)}</span>`;
        this.el.cheatsheet.appendChild(chip);
      }
    },

    renderSide() {
      const level = this.level;
      let html = '';
      if (level.kind === 'golf') {
        html += `<div class="side-section"><h3>Goal</h3><div id="goal-box">${level.target.map((l) => `<div class="line">${escapeHtml(l) || '&nbsp;'}</div>`).join('')}</div></div>`;
      }
      html += `<div class="side-section"><h3>Hint</h3><button class="btn ghost" id="btn-hint">Reveal hint</button><div class="hint-text" id="hint-text" hidden>${escapeHtml(level.hint)}</div></div>`;
      html += `<div class="side-section"><h3>Progress</h3>
        <div class="stat-row"><span>Keystrokes</span><span class="v" id="stat-keys">0</span></div>
        <div class="stat-row"><span>Par (3★)</span><span class="v">${level.par}</span></div>
      </div>`;
      this.el.side.innerHTML = html;
      document.getElementById('btn-hint').addEventListener('click', () => {
        document.getElementById('hint-text').hidden = false;
      });
    },

    // ---------- rendering ----------
    renderAll() {
      this.renderBuffer();
      this.renderStatusline();
      const statKeys = document.getElementById('stat-keys');
      if (statKeys) statKeys.textContent = String(this.keyCount);
    },

    getSelectionRange() {
      const st = this.state;
      if (st.mode === 'visual') {
        const a = Engine.indexFromRowCol(st.lines, st.visAnchor.row, st.visAnchor.col);
        const b = Engine.indexFromRowCol(st.lines, st.row, st.col);
        return { type: 'char', startIdx: Math.min(a, b), endIdx: Math.max(a, b) + 1 };
      }
      if (st.mode === 'vline') {
        return { type: 'line', fromRow: Math.min(st.visAnchor.row, st.row), toRow: Math.max(st.visAnchor.row, st.row) };
      }
      return null;
    },

    tileClass(ch) {
      const level = this.level;
      if (level.kind !== 'adventure') return '';
      if (ch === '#') return 'tile-wall';
      if (ch === 'T') return 'tile-goal';
      if (level.win.type === 'noChar' && ch === level.win.char) return 'tile-monster';
      if (level.win.type === 'noFullLines' && ch === level.win.char) return 'tile-monster';
      if (ch === '.') return 'tile-floor';
      return '';
    },

    renderBuffer() {
      const st = this.state;
      const sel = this.getSelectionRange();
      const frag = document.createDocumentFragment();
      for (let r = 0; r < st.lines.length; r++) {
        const line = st.lines[r];
        const lineDiv = document.createElement('div');
        lineDiv.className = 'buf-line' + (r === st.row ? ' cur' : '');
        const noSpan = document.createElement('span');
        noSpan.className = 'buf-lineno';
        noSpan.textContent = String(r + 1);
        lineDiv.appendChild(noSpan);
        const textSpan = document.createElement('span');
        textSpan.className = 'buf-text';
        const len = Math.max(line.length, r === st.row ? st.col + 1 : 0, 1);
        for (let c = 0; c < len; c++) {
          const ch = line[c] !== undefined ? line[c] : ' ';
          const span = document.createElement('span');
          let cls = 'buf-ch';
          const tile = this.tileClass(ch);
          if (tile) cls += ' ' + tile;
          if (sel) {
            if (sel.type === 'char' && c < line.length) {
              const curIdx = Engine.indexFromRowCol(st.lines, r, c);
              if (curIdx >= sel.startIdx && curIdx < sel.endIdx) cls += ' sel';
            } else if (sel.type === 'line' && r >= sel.fromRow && r <= sel.toRow) {
              cls += ' sel';
            }
          }
          if (r === st.row && c === st.col) cls += ' cur';
          span.className = cls;
          span.textContent = ch === ' ' ? '\u00a0' : ch;
          textSpan.appendChild(span);
        }
        lineDiv.appendChild(textSpan);
        frag.appendChild(lineDiv);
      }
      this.el.buffer.innerHTML = '';
      this.el.buffer.appendChild(frag);
    },

    modeLabel() {
      const m = this.state.mode;
      if (m === 'normal') return 'NORMAL';
      if (m === 'insert') return 'INSERT';
      if (m === 'visual') return 'VISUAL';
      if (m === 'vline') return 'V-LINE';
      if (m === 'cmdline') return 'COMMAND';
      return m.toUpperCase();
    },

    renderStatusline() {
      const st = this.state;
      document.body.className = 'mode-' + st.mode;
      const sl = this.el.statusline;
      sl.innerHTML = '';

      const pill = document.createElement('span');
      pill.className = 'mode-pill m-' + st.mode;
      pill.textContent = this.modeLabel();
      sl.appendChild(pill);

      if (st.recording) {
        const rec = document.createElement('span');
        rec.style.color = 'var(--danger)';
        rec.textContent = '● REC @' + st.recording;
        sl.appendChild(rec);
      }

      if (st.mode === 'cmdline') {
        const cmd = document.createElement('span');
        cmd.id = 'status-cmdline';
        cmd.textContent = '/' + st.cmdlineBuffer + '\u2588';
        sl.appendChild(cmd);
      } else {
        const pending = document.createElement('span');
        pending.id = 'status-pending';
        if ((st.mode === 'normal' || st.mode === 'visual' || st.mode === 'vline') && st.cmdKeyLog.length) {
          pending.textContent = st.cmdKeyLog.join('');
        }
        sl.appendChild(pending);
      }

      const pos = document.createElement('span');
      pos.id = 'status-pos';
      pos.textContent = `Ln ${st.row + 1}, Col ${st.col + 1}`;
      sl.appendChild(pos);

      const msg = document.createElement('span');
      msg.id = 'status-message';
      msg.textContent = st.message || '';
      sl.appendChild(msg);

      const keys = document.createElement('span');
      keys.id = 'status-keys';
      keys.innerHTML = `keys: <span class="n">${this.keyCount}</span> / par ${this.level.par}`;
      sl.appendChild(keys);
    },

    flashBell() {
      const el = this.el.bellFlash;
      el.classList.add('active');
      clearTimeout(this.bellTimer);
      this.bellTimer = setTimeout(() => el.classList.remove('active'), 120);
    },

    // ---------- win checks ----------
    checkWin() {
      const level = this.level;
      const st = this.state;
      if (level.kind === 'golf') {
        return JSON.stringify(st.lines) === JSON.stringify(level.target);
      }
      if (level.win.type === 'reachCell') {
        return st.row === this.goalCell.row && st.col === this.goalCell.col;
      }
      if (level.win.type === 'noChar') {
        return st.lines.join('').indexOf(level.win.char) === -1;
      }
      if (level.win.type === 'noFullLines') {
        return !st.lines.some((l) => l.length > 0 && l.split('').every((c) => c === level.win.char));
      }
      return false;
    },

    starsFor(keys, par) {
      if (keys <= par) return 3;
      if (keys <= Math.ceil(par * 1.5)) return 2;
      return 1;
    },

    showWin() {
      this.won = true;
      const stars = this.starsFor(this.keyCount, this.level.par);
      this.recordResult(this.level.id, stars, this.keyCount);
      this.renderTotals();

      const track = this.level.kind === 'golf' ? GOLF : ADVENTURE;
      const idx = track.findIndex((l) => l.id === this.level.id);
      this.nextLevel = track[idx + 1] || null;

      this.el.winOverlay.hidden = false;
      this.el.winOverlay.innerHTML = `
        <div id="win-card">
          <div class="big-title">LEVEL CLEARED</div>
          <div class="stars-big">${this.starString(stars)}</div>
          <div class="win-stats">Keystrokes: <span class="v">${this.keyCount}</span> &nbsp;·&nbsp; Par: <span class="v">${this.level.par}</span></div>
          <div class="win-actions">
            <button class="btn ghost" id="win-retry">Retry <kbd>r</kbd></button>
            ${this.nextLevel ? '<button class="btn primary" id="win-next">Next Level <kbd>n</kbd></button>' : ''}
            <button class="btn" id="win-menu">Level Select <kbd>l</kbd></button>
          </div>
        </div>
      `;
      document.getElementById('win-retry').addEventListener('click', () => this.startLevel(this.level));
      document.getElementById('win-menu').addEventListener('click', () => this.showMenu());
      if (this.nextLevel) document.getElementById('win-next').addEventListener('click', () => this.startLevel(this.nextLevel));
      document.getElementById('win-retry').focus();
    },

    onWinKeydown(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'r') { e.preventDefault(); this.startLevel(this.level); return; }
      if (k === 'n' && this.nextLevel) { e.preventDefault(); this.startLevel(this.nextLevel); return; }
      if (k === 'l') { e.preventDefault(); this.showMenu(); return; }
    },

    onMenuKeydown(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const dir = { h: 'left', l: 'right', j: 'down', k: 'up', ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'down', ArrowUp: 'up' }[e.key];
      if (!dir) return;
      e.preventDefault();
      this.moveMenuFocus(dir);
    },

    moveMenuFocus(dir) {
      const cards = Array.from(document.querySelectorAll('.level-card:not(.locked)'));
      if (!cards.length) return;
      const current = cards.includes(document.activeElement) ? document.activeElement : null;
      if (!current) { cards[0].focus(); return; }
      const cr = current.getBoundingClientRect();
      const cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
      let best = null, bestScore = Infinity;
      for (const card of cards) {
        if (card === current) continue;
        const r = card.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const dx = x - cx, dy = y - cy;
        let primary;
        if (dir === 'right') primary = dx;
        else if (dir === 'left') primary = -dx;
        else if (dir === 'down') primary = dy;
        else primary = -dy;
        if (primary <= 1) continue;
        const perp = (dir === 'left' || dir === 'right') ? Math.abs(dy) : Math.abs(dx);
        const score = perp * 3 + primary;
        if (score < bestScore) { bestScore = score; best = card; }
      }
      if (best) best.focus();
    },

    // ---------- input ----------
    keyFromEvent(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return null;
      if (e.key === 'Escape') return '<Esc>';
      if (e.key === 'Enter') return '<CR>';
      if (e.key === 'Backspace') return '<BS>';
      if (e.key === 'Tab') return null;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') return 'ARROW';
      if (e.key.length === 1) return e.key;
      return null;
    },

    onKeydown(e) {
      if (!this.el.helpModal.hidden) {
        if (e.key === 'Escape') this.closeHelp();
        return;
      }
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        this.openHelp();
        return;
      }
      if (this.view === 'menu') { this.onMenuKeydown(e); return; }
      if (this.won) { this.onWinKeydown(e); return; }

      const key = this.keyFromEvent(e);
      if (key === null) return;
      e.preventDefault();

      if (key === 'ARROW') {
        this.state.message = 'use h j k l instead of arrow keys';
        this.flashBell();
        this.renderStatusline();
        return;
      }

      if (this.level.kind === 'adventure' && key !== '<Esc>' && this.level.allowedKeys.indexOf(key) === -1) {
        this.state.bell = true;
        this.state.message = 'that key is not needed for this level';
        this.flashBell();
        this.renderStatusline();
        return;
      }

      this.keyCount++;
      const beforeRow = this.state.row, beforeCol = this.state.col;
      Engine.applyKey(this.state, key);

      if (this.level.kind === 'adventure') {
        const ch = (this.state.lines[this.state.row] || '')[this.state.col];
        if (ch === '#') { this.state.row = beforeRow; this.state.col = beforeCol; this.state.bell = true; }
      }

      if (this.state.bell) this.flashBell();
      this.renderAll();

      if (this.checkWin()) this.showWin();
    },

    // ---------- help modal ----------
    buildHelpModal() {
      const card = document.getElementById('help-card-body');
      let html = '';
      for (const g of FULL_REFERENCE) {
        html += `<h3 style="color:var(--text-dim);font-size:.75rem;letter-spacing:.08em;text-transform:uppercase;margin:1rem 0 .4rem">${g.group}</h3><div class="ref-grid">`;
        for (const [k, d] of g.items) {
          html += `<div class="ref-row"><kbd>${escapeHtml(k)}</kbd><span class="desc">${escapeHtml(d)}</span></div>`;
        }
        html += '</div>';
      }
      card.innerHTML = html;
    },

    openHelp() { this.el.helpModal.hidden = false; },
    closeHelp() { this.el.helpModal.hidden = true; },
  };

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function boot(data) {
    data = data || {};
    if (data.progress) App.progress = Object.assign({}, App.progress, data.progress);
    App.init();
    if (data.view === 'play' && data.levelId && !data.won) {
      const level = LEVELS.find((l) => l.id === data.levelId);
      if (level && data.state) {
        App.resumePlaying(level, data.state, data.keyCount);
        App.renderTotals();
        return;
      }
    }
    App.showMenu();
  }

  document.addEventListener('DOMContentLoaded', () => {
    const hot = window.claude && window.claude.hot;
    if (hot && hot.ready) hot.ready(boot);
    else boot(hot && hot.data);

    if (hot && hot.snapshot) {
      hot.snapshot(() => (
        App.view === 'play'
          ? { view: 'play', levelId: App.level.id, keyCount: App.keyCount, won: App.won, state: App.state, progress: App.progress }
          : { view: 'menu', progress: App.progress }
      ));
    }
  });
})();
