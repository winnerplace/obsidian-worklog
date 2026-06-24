'use strict';

const { Plugin, ItemView, Notice, PluginSettingTab, Setting, normalizePath, TFile, TFolder } = require('obsidian');

const VIEW_TYPE = 'worklog-view';

const DEFAULT_STATUSES = [
  { label: '대기', emoji: '⏳' },
  { label: '진행중', emoji: '🚧' },
  { label: '코드리뷰', emoji: '👀' },
  { label: 'QA', emoji: '🧪' },
  { label: '배포예정', emoji: '🚀' },
  { label: '완료', emoji: '✅' },
];

const DEFAULT_SETTINGS = {
  basePath: '2_Areas/업무관리/업무기록',
  filePrefix: '업무 진행사항 ',
  blockerDefault: '🫥',
  statusDisplayMode: 'both', // 편집기 말머리 표기: 'both' | 'emoji' | 'text'
  statusSlackMode: 'both',   // Slack 복사 말머리 표기: 'both' | 'emoji' | 'text'
  statuses: DEFAULT_STATUSES,
};

const STATUS_MODES = ['both', 'emoji', 'text'];

/* ===================== 순수 로직 (HTML 버전 이식) ===================== */
const INDENT_UNIT = '    ';
const DATE_RE = /^(\d{4})\/(\d{2})\/(\d{2})\s*$/;
const ITEM_RE = /^([ \t]*)-\s+(?:\[([^\]]*)\]\s+)?(.*)$/;

const TODO_HEADER_RE = /^\s*1\.\s*오늘의 할일\s*$/;
const BLOCKER_HEADER_RE = /^\s*2\.\s*블로커\s*$/;

function pad2(n) { return String(n).padStart(2, '0'); }
function parseDateInput(v) { const [y, m, d] = v.split('-').map(Number); return { y, m, d }; }
function fmtSlash({ y, m, d }) { return `${y}/${pad2(m)}/${pad2(d)}`; }
function slashToInput(d) { return d.replace(/\//g, '-'); }
function quarterOf(month) { return Math.floor((month - 1) / 3) + 1; }

// knownLabels: 설정된 말머리 라벨 Set. doneLabel: 옛 [x] 매핑용 완료 라벨.
// 선행 [토큰]은 알려진 라벨이거나 옛 체크박스(''·' '·x)일 때만 상태로 분류하고,
// 그 외(예: [API-1234], [WIP])는 텍스트로 보존한다. → 사용자의 일반 대괄호 보호.
function parseBlocks(text, knownLabels, doneLabel) {
  const known = knownLabels || new Set();
  const lines = text.split('\n');
  const blocks = [];
  let cur = null, section = null;
  for (const line of lines) {
    if (DATE_RE.test(line)) {
      cur = { date: line.trim(), todo: [], blocker: [], raw: [line.trim()] };
      blocks.push(cur); section = null; continue;
    }
    if (!cur) continue;
    cur.raw.push(line);
    if (TODO_HEADER_RE.test(line)) { section = 'todo'; continue; }
    if (BLOCKER_HEADER_RE.test(line)) { section = 'blocker'; continue; }
    const im = line.match(ITEM_RE);
    if (im && section) {
      const indent = im[1].replace(/\t/g, INDENT_UNIT);
      const depth = Math.max(0, Math.floor(indent.length / INDENT_UNIT.length) - 1);
      let status = null, text = im[3];
      if (im[2] !== undefined) {
        const tok = im[2].trim();
        if (tok === '') status = null;                      // 옛 [ ]
        else if (tok.toLowerCase() === 'x') status = doneLabel || '완료'; // 옛 [x] → 완료
        else if (known.has(tok)) status = tok;              // 설정된 라벨
        else text = `[${im[2]}] ${im[3]}`;                  // 미인식 → 텍스트 보존
      }
      (section === 'todo' ? cur.todo : cur.blocker).push({ depth, status, text: text.trim() });
    }
  }
  return blocks;
}

// 말머리는 파일에 항상 텍스트 [라벨]로 저장한다. tagFor가 '[라벨] ' 또는 ''(사용 안 함)를 돌려준다.
function buildBlock(dateStr, items, blockers, blockerDefault, tagFor) {
  const date = fmtSlash(parseDateInput(dateStr));
  const lines = [date, '1. 오늘의 할일'];
  if (items.length === 0) {
    lines.push(INDENT_UNIT + '- ');
  } else {
    for (const it of items) {
      const indent = INDENT_UNIT.repeat(it.depth + 1);
      const tag = tagFor ? tagFor(it.status) : (it.status ? `[${it.status}] ` : '');
      lines.push(`${indent}- ${tag}${it.text}`.replace(/\s+$/, it.text ? '' : ' '));
    }
  }
  lines.push('2. 블로커');
  const bl = blockers.map(x => x.text.trim()).filter(Boolean);
  if (bl.length === 0) lines.push(INDENT_UNIT + '- ' + blockerDefault);
  else for (const t of bl) lines.push(INDENT_UNIT + '- ' + t);
  return lines.join('\n');
}

// dispFor(status) → 화면/Slack용 말머리 표시(이모지 또는 [라벨], 없으면 '').
function buildSlack(todos, blockers, blockerDefault, dispFor) {
  const lines = ['1. 오늘의 할일'];
  for (const it of todos.filter(x => x.text && x.text.trim())) {
    const tag = dispFor ? dispFor(it.status) : '';
    lines.push(INDENT_UNIT.repeat((it.depth || 0) + 1) + '- ' + tag + it.text.trim());
  }
  lines.push('2. 블로커');
  const b = (blockers || []).filter(x => x.text && x.text.trim());
  if (!b.length) lines.push(INDENT_UNIT + '- ' + blockerDefault);
  else for (const it of b) lines.push(INDENT_UNIT.repeat((it.depth || 0) + 1) + '- ' + it.text.trim());
  return lines.join('\n');
}

// 같은 날짜 블록이 어디 있든 제자리 교체. 없으면 맨 위 prepend.
function writeBlockInto(existing, date, block) {
  const lines = existing.split('\n');
  let targetIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (DATE_RE.test(lines[i]) && lines[i].trim() === date) { targetIdx = i; break; }
  }
  if (targetIdx === -1) {
    const t = existing.replace(/^\s*\n/, '');
    return t.length ? block + '\n\n' + t : block + '\n';
  }
  let nextIdx = lines.length;
  for (let i = targetIdx + 1; i < lines.length; i++) {
    if (DATE_RE.test(lines[i])) { nextIdx = i; break; }
  }
  const before = lines.slice(0, targetIdx).join('\n').replace(/\s*$/, '');
  const after = lines.slice(nextIdx).join('\n').replace(/^\s*\n+/, '').replace(/\s*$/, '');
  let out = '';
  if (before.length) out += before + '\n\n';
  out += block;
  if (after.length) out += '\n\n' + after;
  return out + '\n';
}

/* ===================== 플러그인 ===================== */
module.exports = class WorkLogPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    if (!Array.isArray(this.settings.statuses) || this.settings.statuses.length === 0) {
      this.settings.statuses = DEFAULT_STATUSES.map(s => ({ ...s }));
    }
    // 구버전 statusMode(text/emoji/none) → 신규 표기 모드 마이그레이션 (기본값이 덮기 전에 raw로 판별)
    if (saved.statusDisplayMode === undefined && saved.statusMode !== undefined) {
      const old = saved.statusMode;
      this.settings.statusDisplayMode = (old === 'emoji' || old === 'text') ? old : 'both';
    }
    if (!STATUS_MODES.includes(this.settings.statusDisplayMode)) this.settings.statusDisplayMode = 'both';
    if (!STATUS_MODES.includes(this.settings.statusSlackMode)) this.settings.statusSlackMode = 'both';
    delete this.settings.statusMode;
    this.registerView(VIEW_TYPE, (leaf) => new WorkLogView(leaf, this));
    this.addRibbonIcon('list-checks', 'WorkLog 열기', () => this.activateView());
    this.addCommand({ id: 'open-worklog', name: 'WorkLog 열기', callback: () => this.activateView() });
    this.addSettingTab(new WorkLogSettingTab(this.app, this));
  }
  onunload() {}
  async saveSettings() { await this.saveData(this.settings); }
  // 설정 변경(말머리 모드/목록)을 열려 있는 뷰에 즉시 반영.
  refreshViews() {
    this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach(leaf => {
      if (leaf.view instanceof WorkLogView) leaf.view.rerenderAll();
    });
  }
  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) { leaf = workspace.getLeaf(true); await leaf.setViewState({ type: VIEW_TYPE, active: true }); }
    workspace.revealLeaf(leaf);
  }
};

/* ===================== View ===================== */
class WorkLogView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.items = [];
    this.blockers = [];
    this.listBlocks = [];
    this.selectedDate = null;
    this.editMode = false;
    this.dragSrcIdx = null;
    this.dateStr = todayStr();
    this._saveTimer = null;
    this._dirty = false;
    this._saving = false;
    this._savePromise = null;
    this._focusIdx = null;
    this._focusBlockerIdx = null;
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '업무 진행사항'; }
  getIcon() { return 'list-checks'; }

  get s() { return this.plugin.settings; }

  /* ---- 말머리(상태) ---- */
  // 라벨 비었거나 중복인 항목은 제외(설정 행 편집기는 원본을 따로 다룬다).
  get statuses() {
    const seen = new Set(), out = [];
    for (const s of (Array.isArray(this.s.statuses) ? this.s.statuses : [])) {
      if (!s || !s.label || seen.has(s.label)) continue;
      seen.add(s.label); out.push(s);
    }
    return out;
  }
  // 완료(done) = 목록의 마지막 상태. 커스텀 세트에서도 터미널 상태를 따른다.
  get doneLabel() { const ss = this.statuses; return ss.length ? ss[ss.length - 1].label : null; }
  isDone(it) { return !!it.status && it.status === this.doneLabel; }
  emojiOf(label) { const s = this.statuses.find(x => x.label === label); return s ? s.emoji : ''; }
  get knownLabels() { return new Set(this.statuses.map(s => s.label)); }
  parse(text) { return parseBlocks(text, this.knownLabels, this.doneLabel); }
  // 파일 저장용 말머리: 항상 텍스트 [라벨] (canonical).
  statusTag(status) { return status ? `[${status}] ` : ''; }
  // 표기 모드(both/emoji/text)에 따른 화면 표시 문자열.
  fmtStatus(status, mode) {
    if (!status) return '';
    const e = this.emojiOf(status);
    if (mode === 'emoji') return e || status;
    if (mode === 'text') return `[${status}]`;
    return e ? `${e} ${status}` : status; // both
  }
  statusInline(status) { return this.fmtStatus(status, this.s.statusDisplayMode); }
  slackInline(status) { return this.fmtStatus(status, this.s.statusSlackMode); }
  defaultStatus() { const ss = this.statuses; return ss.length ? ss[0].label : null; }
  rerenderAll() { this.renderItems(); this.renderBlockers(); this.renderSidebar(); }

  /* ---- 경로/파일 ---- */
  quarterFileName(year, q) { return `${this.s.filePrefix}${year % 100}-${q}Q.md`; }
  targetInfo(dateStr) {
    const { y, m } = parseDateInput(dateStr);
    const q = quarterOf(m);
    return { year: y, quarter: q, dir: String(y), file: this.quarterFileName(y, q) };
  }
  prevQuarterInfo({ year, quarter }) {
    if (quarter > 1) return { year, quarter: quarter - 1, dir: String(year), file: this.quarterFileName(year, quarter - 1) };
    const py = year - 1;
    return { year: py, quarter: 4, dir: String(py), file: this.quarterFileName(py, 4) };
  }
  pathOf(info) { return normalizePath(`${this.s.basePath}/${info.dir}/${info.file}`); }

  async readFile(info) {
    const f = this.app.vault.getAbstractFileByPath(this.pathOf(info));
    if (f instanceof TFile) return await this.app.vault.read(f);
    return null;
  }
  async ensureFolder(folderPath) {
    const p = normalizePath(folderPath);
    if (!this.app.vault.getAbstractFileByPath(p)) {
      try { await this.app.vault.createFolder(p); } catch (e) { /* 이미 존재 */ }
    }
  }
  async writeFile(info, text) {
    await this.ensureFolder(`${this.s.basePath}/${info.dir}`);
    const path = this.pathOf(info);
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.app.vault.modify(f, text);
    else await this.app.vault.create(path, text);
  }

  /* ---- 라이프사이클 ---- */
  async onOpen() {
    this.buildShell();
    await this.refreshTarget();
  }
  async onClose() { await this.flushSave(); this.contentEl.empty(); }

  /* ---- UI 골격 ---- */
  buildShell() {
    const root = this.contentEl;
    root.empty();
    root.addClass('worklog-root');

    // 설정 바
    const cfg = root.createDiv('wl-config');
    const dateField = cfg.createDiv('wl-field');
    dateField.createEl('label', { text: '날짜 선택' });
    const dr = dateField.createDiv('wl-row');
    this.dateInput = dr.createEl('input', { cls: 'wl-date', attr: { type: 'date' } });
    this.dateInput.value = this.dateStr;
    this.dateInput.onchange = async () => { await this.flushSave(); this.dateStr = this.dateInput.value; this.refreshTarget(); };
    const todayBtn = dr.createEl('button', { text: '오늘' });
    todayBtn.onclick = () => this.goToday();

    const pathField = cfg.createDiv('wl-field wl-grow');
    pathField.createEl('label', { text: '현재 파일 경로' });
    const pr = pathField.createDiv('wl-row');
    this.targetPathEl = pr.createSpan({ cls: 'wl-path', text: '—' });
    this.targetBadgeEl = pr.createSpan();
    this.carrySourceEl = pathField.createSpan({ cls: 'wl-path' });

    const filterField = cfg.createDiv('wl-field');
    filterField.createEl('label', { text: '필터' });
    const fl = filterField.createEl('label', { cls: 'wl-row' });
    this.skipDoneEl = fl.createEl('input', { attr: { type: 'checkbox' } });
    this.skipDoneEl.onchange = () => this.renderItems();
    fl.createSpan({ text: '완료 항목 숨기기' });
    fl.setAttr('title', '편집기에서 완료 상태 항목을 숨깁니다. 파일에는 그대로 저장됩니다(보기 전용).');

    const reloadBtn = cfg.createEl('button', { text: '↻ 다시 불러오기' });
    reloadBtn.onclick = async () => { await this.flushSave(); this.refreshTarget(); };

    // 본문 2단
    const body = root.createDiv('wl-body');

    // 사이드바
    const side = body.createDiv('wl-sidebar');
    const sh = side.createDiv('wl-side-head');
    sh.createDiv({ cls: 'wl-side-title', text: '📅 지난 기록' });
    this.listFileEl = sh.createDiv({ cls: 'wl-list-file', text: '—' });
    this.dateListEl = side.createDiv('wl-datelist');

    // 상세
    const detail = body.createDiv('wl-detail');
    const scroll = detail.createDiv('wl-scroll');

    // 편집 배너
    this.editBanner = scroll.createDiv('wl-edit-banner');
    this.editBanner.hide();
    this.editBannerText = this.editBanner.createSpan({ text: '기존 기록 편집 중' });
    const exitBtn = this.editBanner.createEl('button', { text: '+ 새 항목(오늘)' });
    exitBtn.onclick = () => this.goToday();

    // 섹션 1: 오늘의 할일
    const c1 = scroll.createDiv('wl-card');
    const h1 = c1.createDiv('wl-card-head');
    const t1 = h1.createDiv('wl-card-title'); t1.createSpan({ cls: 'n', text: '1.' }); t1.appendText(' 오늘의 할일');
    this.itemsEl = c1.createDiv('wl-card-body');
    const add1 = c1.createDiv('wl-card-body');
    const addItemBtn = add1.createEl('button', { cls: 'wl-add', text: '+ 항목 추가' });
    addItemBtn.onclick = () => {
      this.items.push({ depth: 0, status: this.defaultStatus(), text: '' });
      this._focusIdx = this.items.length - 1;
      this.renderItems();
      this.scheduleSave();
    };

    // 섹션 2: 블로커
    const c2 = scroll.createDiv('wl-card');
    const h2 = c2.createDiv('wl-card-head');
    const t2 = h2.createDiv('wl-card-title'); t2.createSpan({ cls: 'n', text: '2.' }); t2.appendText(' 블로커');
    h2.createSpan({ cls: 'wl-path', text: '비우면 🫥 (없음)' });
    this.blockersEl = c2.createDiv('wl-card-body');
    const add2 = c2.createDiv('wl-card-body');
    const addBlockerBtn = add2.createEl('button', { cls: 'wl-add', text: '+ 블로커 추가' });
    addBlockerBtn.onclick = () => {
      this.blockers.push({ text: '' });
      this._focusBlockerIdx = this.blockers.length - 1;
      this.renderBlockers();
      this.scheduleSave();
    };

    // 섹션 3: 미리보기
    const c3 = scroll.createDiv('wl-card');
    const h3 = c3.createDiv('wl-card-head');
    h3.createDiv({ cls: 'wl-card-title', text: '미리보기' });
    h3.createSpan({ cls: 'wl-path', text: 'Markdown' });
    const pb = c3.createDiv('wl-card-body');
    this.previewEl = pb.createEl('pre', { cls: 'wl-preview', text: '—' });

    // 하단 액션
    const actions = detail.createDiv('wl-actions');
    this.dupWarnEl = actions.createDiv('wl-dupwarn');
    this.saveStatusEl = actions.createSpan({ cls: 'wl-savestatus', text: '' });
    actions.createDiv('wl-spacer');
    const copyBtn = actions.createEl('button', { text: '📋 내용 복사' });
    copyBtn.onclick = () => this.copySlackFromEditor();
    this.appendBtn = actions.createEl('button', { cls: 'mod-cta', text: '오늘 추가' });
    this.appendBtn.onclick = () => this.manualSave();
  }

  /* ---- 항목 렌더 ---- */
  renderItems() {
    const box = this.itemsEl;
    box.empty();
    const skipDone = this.skipDoneEl.checked;
    const visible = this.items.filter(it => !(skipDone && this.isDone(it)));
    if (visible.length === 0) {
      box.createDiv({ cls: 'wl-empty', text: '항목 없음. "+ 항목 추가"로 추가하세요.' });
      this.updatePreview();
      this._focusIdx = null;
      return;
    }
    let focusEl = null;
    this.items.forEach((it) => {
      if (skipDone && this.isDone(it)) return;
      const idx = this.items.indexOf(it);
      const done = this.isDone(it);
      const row = box.createDiv('wl-item' + (done ? ' done' : ''));
      row.style.marginLeft = (it.depth * 22) + 'px';

      // 드래그
      row.draggable = true;
      row.addEventListener('dragstart', (e) => { this.dragSrcIdx = idx; e.dataTransfer.effectAllowed = 'move'; row.addClass('dragging'); });
      row.addEventListener('dragend', () => { this.dragSrcIdx = null; row.removeClass('dragging'); box.findAll('.dragover').forEach(el => el.removeClass('dragover')); });
      row.addEventListener('dragover', (e) => { e.preventDefault(); row.addClass('dragover'); });
      row.addEventListener('dragleave', () => row.removeClass('dragover'));
      row.addEventListener('drop', (e) => { e.preventDefault(); row.removeClass('dragover'); this.moveItem(this.dragSrcIdx, idx); });

      const grip = row.createSpan({ cls: 'wl-grip', text: '⠿' });
      grip.setAttr('title', '드래그하여 순서 변경');

      const dec = row.createEl('button', { cls: 'wl-iconbtn', text: '‹' });
      dec.setAttr('title', '내어쓰기');
      dec.onclick = () => { it.depth = Math.max(0, it.depth - 1); this.renderItems(); this.scheduleSave(); };
      const inc = row.createEl('button', { cls: 'wl-iconbtn', text: '›' });
      inc.setAttr('title', '들여쓰기');
      inc.onclick = () => { it.depth = Math.min(it.depth + 1, 6); this.renderItems(); this.scheduleSave(); };

      {
        const sel = row.createEl('select', { cls: 'wl-status' });
        sel.createEl('option', { text: '—', value: '' });
        let known = false;
        for (const st of this.statuses) {
          const opt = sel.createEl('option', { text: this.statusInline(st.label), value: st.label });
          opt.setAttr('title', st.label);
          if (st.label === it.status) known = true;
        }
        if (it.status && !known) sel.createEl('option', { text: this.statusInline(it.status) || it.status, value: it.status });
        sel.value = it.status || '';
        sel.setAttr('title', '말머리(상태) 선택');
        sel.onchange = () => { it.status = sel.value || null; this.renderItems(); this.scheduleSave(); };
      }

      const txt = row.createEl('input', { cls: 'wl-text', attr: { type: 'text' } });
      txt.value = it.text;
      txt.oninput = () => { it.text = txt.value; this.updatePreview(); this.scheduleSave(); };
      txt.onkeydown = (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const at = this.items.indexOf(it);
        this.items.splice(at + 1, 0, { depth: it.depth, status: this.defaultStatus(), text: '' });
        this._focusIdx = at + 1;
        this.renderItems();
        this.scheduleSave();
      };
      if (this._focusIdx === idx) focusEl = txt;

      const del = row.createEl('button', { cls: 'wl-iconbtn wl-del', text: '✕' });
      del.setAttr('title', '삭제');
      del.onclick = () => { this.items.splice(this.items.indexOf(it), 1); this.renderItems(); this.scheduleSave(); };
    });
    this.updatePreview();
    if (focusEl) { focusEl.focus(); focusEl.selectionStart = focusEl.selectionEnd = focusEl.value.length; }
    this._focusIdx = null;
  }

  moveItem(from, to) {
    if (from === null || from === to || from < 0 || to < 0) return;
    const moved = this.items[from];
    const target = this.items[to];
    this.items.splice(from, 1);
    const ti = this.items.indexOf(target);
    this.items.splice(ti < 0 ? this.items.length : ti, 0, moved);
    this.renderItems();
    this.scheduleSave();
  }

  /* ---- 블로커 렌더 ---- */
  renderBlockers() {
    const box = this.blockersEl;
    box.empty();
    if (this.blockers.length === 0) {
      box.createDiv({ cls: 'wl-empty', text: '블로커 없음 (저장 시 🫥).' });
      this.updatePreview();
      this._focusBlockerIdx = null;
      return;
    }
    let focusEl = null;
    this.blockers.forEach((bl) => {
      const idx = this.blockers.indexOf(bl);
      const row = box.createDiv('wl-item');
      row.createSpan({ cls: 'wl-grip', text: '•' });
      const txt = row.createEl('input', { cls: 'wl-text', attr: { type: 'text', placeholder: '블로커 입력 (비우면 🫥)' } });
      txt.value = bl.text;
      txt.oninput = () => { bl.text = txt.value; this.updatePreview(); this.scheduleSave(); };
      txt.onkeydown = (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const at = this.blockers.indexOf(bl);
        this.blockers.splice(at + 1, 0, { text: '' });
        this._focusBlockerIdx = at + 1;
        this.renderBlockers();
        this.scheduleSave();
      };
      if (this._focusBlockerIdx === idx) focusEl = txt;
      const del = row.createEl('button', { cls: 'wl-iconbtn wl-del', text: '✕' });
      del.setAttr('title', '삭제');
      del.onclick = () => { this.blockers.splice(this.blockers.indexOf(bl), 1); this.renderBlockers(); this.scheduleSave(); };
    });
    this.updatePreview();
    if (focusEl) { focusEl.focus(); focusEl.selectionStart = focusEl.selectionEnd = focusEl.value.length; }
    this._focusBlockerIdx = null;
  }

  /* ---- 미리보기 ---- */
  updatePreview() {
    this.previewEl.setText(buildBlock(this.dateStr, this.items, this.blockers, this.s.blockerDefault, s => this.statusTag(s)));
  }

  /* ---- Slack 복사 ---- */
  async copySlackFromEditor() {
    const skipDone = this.skipDoneEl.checked;
    const used = this.items.filter(it => !(skipDone && this.isDone(it)));
    const dispFor = (s) => { const d = this.slackInline(s); return d ? d + ' ' : ''; };
    const bl = this.blockers.map(x => ({ depth: 0, text: x.text })).filter(x => x.text.trim());
    const str = buildSlack(used, bl.length ? bl : [{ depth: 0, text: this.s.blockerDefault }], this.s.blockerDefault, dispFor);
    await navigator.clipboard.writeText(str);
    new Notice('내용 복사됨 (Slack 형식)');
  }

  /* ---- 대상 로드 ---- */
  async refreshTarget() {
    this.editMode = false;
    this._dirty = false;
    this.editBanner.hide();
    this.dupWarnEl.setText('');
    if (this.saveStatusEl) this.saveStatusEl.setText('');
    const info = this.targetInfo(this.dateStr);
    this.targetPathEl.setText(`${this.s.basePath}/${info.dir}/${info.file}`);

    const text = await this.readFile(info);
    let sourceText = text, sourceLabel = '현재 분기 파일', listLabel = info.file;
    this.targetBadgeEl.empty();
    if (text === null) {
      this.targetBadgeEl.createSpan({ cls: 'wl-badge new', text: '새 분기 파일' });
      const prev = this.prevQuarterInfo(info);
      sourceText = await this.readFile(prev);
      sourceLabel = sourceText !== null ? `이전 분기 (${prev.file})` : '없음 (빈 항목)';
      listLabel = sourceText !== null ? prev.file : info.file;
    } else {
      this.targetBadgeEl.createSpan({ cls: 'wl-badge ok', text: '기존 파일' });
    }

    this.items = [];
    if (sourceText) {
      const blocks = this.parse(sourceText);
      if (blocks.length > 0) {
        this.items = blocks[0].todo.map(it => ({ depth: it.depth, status: it.status, text: it.text }));
        sourceLabel += ` · ${blocks[0].date} 에서`;
      }
    }
    this.carrySourceEl.setText(sourceLabel);
    this.blockers = [{ text: this.s.blockerDefault }];

    this.listBlocks = sourceText ? this.parse(sourceText) : [];
    this.listFileEl.setText(this.listBlocks.length ? listLabel : '기록 없음');
    this.renderSidebar();
    this.checkDuplicate(text);
    this.renderItems();
    this.renderBlockers();
  }

  /* ---- 사이드바 ---- */
  renderSidebar() {
    const box = this.dateListEl;
    box.empty();
    if (!this.listBlocks.length) { box.createDiv({ cls: 'wl-empty', text: '기록 없음' }); return; }
    this.listBlocks.forEach((b, i) => {
      const total = b.todo.length;
      const done = b.todo.filter(it => this.isDone(it)).length;
      const sel = b.date === this.selectedDate;
      const el = box.createDiv('wl-date-item' + (sel ? ' sel' : ''));
      el.createDiv({ cls: 'd', text: b.date });
      el.createDiv({ cls: 'meta', text: total ? `${total}건${done ? ` · 완료 ${done}` : ''}` : '비어있음' });
      el.onclick = () => this.selectHistory(i);
    });
  }

  async selectHistory(idx) {
    await this.flushSave();
    const b = this.listBlocks[idx];
    if (!b) return;
    this.editMode = true;
    this.selectedDate = b.date;
    this.dateStr = slashToInput(b.date);
    this.dateInput.value = this.dateStr;
    this.items = b.todo.map(it => ({ depth: it.depth, status: it.status, text: it.text }));
    const bl = b.blocker.map(x => x.text).filter(Boolean);
    this.blockers = bl.length ? bl.map(t => ({ text: t })) : [{ text: this.s.blockerDefault }];

    this.enterEditChrome(b.date);
    if (this.saveStatusEl) this.saveStatusEl.setText('');
    this.renderItems();
    this.renderBlockers();
    this.renderSidebar();
  }

  async goToday() {
    await this.flushSave();
    this.dateStr = todayStr();
    this.dateInput.value = this.dateStr;
    this.selectedDate = null;
    this.refreshTarget();
  }

  checkDuplicate(text) {
    const date = fmtSlash(parseDateInput(this.dateStr));
    const dup = text && this.parse(text).some((b, i) => i === 0 && b.date === date);
    if (dup) {
      this.dupWarnEl.setText(`최상단 ${date} 블록이 있어 "오늘 대체" 시 갱신됩니다.`);
      this.appendBtn.setText('오늘 대체');
    } else {
      this.dupWarnEl.setText('');
      this.appendBtn.setText('오늘 추가');
    }
  }

  /* ---- 저장 ---- */
  scheduleSave() {
    this._dirty = true;
    this.setSaveStatus('dirty');
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.persist({ manual: false }); }, 600);
  }

  async flushSave() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._savePromise) { try { await this._savePromise; } catch (e) { /* persist가 자체 처리 */ } }
    if (this._dirty) await this.persist({ manual: false });
  }

  // 현재 편집 내용을 dateStr 분기 파일의 해당 날짜 블록에 기록(제자리 갱신 또는 prepend).
  // 자동 저장은 편집기 DOM을 다시 그리지 않아 입력 포커스를 유지한다.
  // skipDone을 끄고 저장해 화면에서 숨긴 완료 항목이 파일에서 삭제되지 않게 한다.
  async persist({ manual = false } = {}) {
    if (this._saving) { this._dirty = true; return this._savePromise; }
    this._saving = true;
    this._dirty = false;
    this.setSaveStatus('saving');
    // 비동기 쓰기 도중 날짜/항목이 바뀌어도 안전하도록 저장 직전 상태를 스냅샷한다.
    const dateStr = this.dateStr;
    const info = this.targetInfo(dateStr);
    const date = fmtSlash(parseDateInput(dateStr));
    const block = buildBlock(dateStr, this.items, this.blockers, this.s.blockerDefault, s => this.statusTag(s));
    this._savePromise = (async () => {
      try {
        let existing = await this.readFile(info);
        if (existing === null) existing = '';
        const existed = this.parse(existing).some(b => b.date === date);
        const newText = writeBlockInto(existing, date, block);
        await this.writeFile(info, newText);

        // 저장 동안 다른 날짜로 이동했다면 화면은 건드리지 않는다(파일만 기록).
        if (this.dateStr === dateStr) {
          this.listBlocks = this.parse(newText);
          this.selectedDate = date;
          this.editMode = true;
          this.listFileEl.setText(this.listBlocks.length ? info.file : '기록 없음');
          this.renderSidebar();
          this.enterEditChrome(date);
          this.setSaveStatus('saved');
        }
        if (manual) new Notice(`✅ ${date} ${existed ? '저장됨' : '추가됨'} → ${info.file}`);
      } catch (e) {
        this.setSaveStatus('error');
        new Notice('쓰기 실패: ' + (e && e.message || e));
      } finally {
        this._saving = false;
        this._savePromise = null;
        if (this._dirty) this.scheduleSave();
      }
    })();
    return this._savePromise;
  }

  // 명시적 저장 버튼: 저장 후 해당 날짜 기록으로 이동(편집 모드로 전환).
  // 디바운스 타이머를 취소하고 진행 중 저장만 기다린 뒤 한 번만 기록한다(이중 쓰기 방지).
  async manualSave() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this._savePromise) { try { await this._savePromise; } catch (e) { /* persist가 자체 처리 */ } }
    await this.persist({ manual: true });
    const date = fmtSlash(parseDateInput(this.dateStr));
    const idx = this.listBlocks.findIndex(b => b.date === date);
    if (idx >= 0) await this.selectHistory(idx);
  }

  // 저장 후/기록 선택 후 상단·하단 UI를 편집 상태로 맞춘다(편집기 항목은 다시 그리지 않음).
  enterEditChrome(date) {
    const isToday = date === fmtSlash(parseDateInput(todayStr()));
    const info = this.targetInfo(this.dateStr);
    this.targetPathEl.setText(`${this.s.basePath}/${info.dir}/${info.file}`);
    this.targetBadgeEl.empty();
    this.targetBadgeEl.createSpan({ cls: 'wl-badge edit', text: isToday ? '오늘' : '편집' });
    this.carrySourceEl.setText(isToday ? `오늘 · ${date}` : `편집 중 · ${date}`);
    if (isToday) {
      this.editBanner.hide();
    } else {
      this.editBanner.show();
      this.editBannerText.setText(`기존 기록 편집 중 · ${date}`);
    }
    this.appendBtn.setText('저장');
    this.dupWarnEl.setText('');
  }

  setSaveStatus(state) {
    if (!this.saveStatusEl) return;
    const map = {
      dirty: '편집 중…',
      saving: '저장 중…',
      saved: `자동 저장됨 · ${nowTimeStr()}`,
      error: '⚠ 저장 실패',
    };
    this.saveStatusEl.setText(map[state] || '');
    this.saveStatusEl.toggleClass('err', state === 'error');
  }
}

function todayStr() {
  const n = new Date();
  return `${n.getFullYear()}-${pad2(n.getMonth() + 1)}-${pad2(n.getDate())}`;
}

function nowTimeStr() {
  const n = new Date();
  return `${pad2(n.getHours())}:${pad2(n.getMinutes())}:${pad2(n.getSeconds())}`;
}

/* ===================== 설정 탭 ===================== */
class WorkLogSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h3', { text: 'WorkLog 설정' });

    new Setting(containerEl)
      .setName('기록 폴더 경로')
      .setDesc('Vault 기준 상대 경로. 이 아래 {년}/ 폴더에 분기 파일이 생성됩니다.')
      .addText(t => t.setValue(this.plugin.settings.basePath).onChange(async (v) => {
        this.plugin.settings.basePath = v.trim().replace(/\/+$/, ''); await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('파일명 접두어')
      .setDesc('분기 파일명 앞부분. 예: "업무 진행사항 " → "업무 진행사항 26-2Q.md"')
      .addText(t => t.setValue(this.plugin.settings.filePrefix).onChange(async (v) => {
        this.plugin.settings.filePrefix = v; await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('블로커 기본값')
      .setDesc('블로커가 비었을 때 기록되는 문자 (없음 의미).')
      .addText(t => t.setValue(this.plugin.settings.blockerDefault).onChange(async (v) => {
        this.plugin.settings.blockerDefault = v.trim() || '🫥'; await this.plugin.saveSettings();
      }));

    containerEl.createEl('h4', { text: '말머리 (상태)' });

    const modeOptions = d => d
      .addOption('both', '이모지 & 텍스트 (⏳ 대기)')
      .addOption('emoji', '이모지 (⏳)')
      .addOption('text', '텍스트 ([대기])');

    new Setting(containerEl)
      .setName('말머리 표기 방식')
      .setDesc('편집기에서 항목 말머리를 어떻게 표시할지.')
      .addDropdown(d => modeOptions(d)
        .setValue(this.plugin.settings.statusDisplayMode)
        .onChange(async (v) => {
          this.plugin.settings.statusDisplayMode = v;
          await this.plugin.saveSettings();
          this.plugin.refreshViews();
        }));

    new Setting(containerEl)
      .setName('Slack 복사 표기 방식')
      .setDesc('Slack 복사 시 말머리를 어떻게 표시할지.')
      .addDropdown(d => modeOptions(d)
        .setValue(this.plugin.settings.statusSlackMode)
        .onChange(async (v) => {
          this.plugin.settings.statusSlackMode = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('말머리 목록')
      .setDesc('순서대로 드롭다운에 표시되며 맨 아래 항목이 완료(done) 상태입니다. ⠿ 드래그로 정렬.');
    this.renderStatusEditor(containerEl);

    new Setting(containerEl)
      .addButton(b => b.setButtonText('말머리 기본값으로 초기화').onClick(async () => {
        this.plugin.settings.statuses = DEFAULT_STATUSES.map(s => ({ ...s }));
        this.plugin.settings.statusDisplayMode = 'both';
        this.plugin.settings.statusSlackMode = 'both';
        await this.plugin.saveSettings();
        this.display();
        this.plugin.refreshViews();
      }));
  }

  async commitStatuses({ rerender = false } = {}) {
    await this.plugin.saveSettings();
    if (rerender) this.display();
    this.plugin.refreshViews();
  }

  renderStatusEditor(containerEl) {
    const statuses = this.plugin.settings.statuses;
    const list = containerEl.createDiv('wl-status-editor');

    const head = list.createDiv('wl-se-row wl-se-head');
    head.createSpan({ cls: 'wl-se-handle' });
    head.createSpan({ cls: 'wl-se-label', text: '텍스트' });
    head.createSpan({ cls: 'wl-se-emoji', text: '이모지' });
    head.createSpan({ cls: 'wl-se-del' });

    statuses.forEach((st, i) => {
      const row = list.createDiv('wl-se-row');
      row.draggable = true;
      row.addEventListener('dragstart', (e) => { this._dragFrom = i; e.dataTransfer.effectAllowed = 'move'; row.addClass('dragging'); });
      row.addEventListener('dragend', () => { this._dragFrom = null; row.removeClass('dragging'); list.findAll('.dragover').forEach(el => el.removeClass('dragover')); });
      row.addEventListener('dragover', (e) => { e.preventDefault(); row.addClass('dragover'); });
      row.addEventListener('dragleave', () => row.removeClass('dragover'));
      row.addEventListener('drop', async (e) => {
        e.preventDefault(); row.removeClass('dragover');
        const from = this._dragFrom;
        if (from == null || from === i) return;
        const to = from < i ? i - 1 : i; // 앞 요소 제거로 뒤 인덱스가 한 칸 당겨짐
        const [moved] = statuses.splice(from, 1);
        statuses.splice(to, 0, moved);
        await this.commitStatuses({ rerender: true });
      });

      const handle = row.createSpan({ cls: 'wl-se-handle', text: '⠿' });
      handle.setAttr('title', '드래그하여 순서 변경');

      const labelInput = row.createEl('input', { cls: 'wl-se-label', attr: { type: 'text', placeholder: '라벨' } });
      labelInput.value = st.label;
      labelInput.addEventListener('blur', () => { st.label = labelInput.value.trim(); this.commitStatuses(); });

      const emojiInput = row.createEl('input', { cls: 'wl-se-emoji', attr: { type: 'text', placeholder: '😀' } });
      emojiInput.value = st.emoji;
      emojiInput.addEventListener('blur', () => { st.emoji = emojiInput.value.trim(); this.commitStatuses(); });

      const del = row.createEl('button', { cls: 'wl-se-del wl-iconbtn', text: '✕' });
      del.setAttr('title', '삭제');
      del.onclick = async () => { statuses.splice(i, 1); await this.commitStatuses({ rerender: true }); };
    });

    const addBtn = list.createEl('button', { cls: 'wl-add', text: '+ 추가' });
    addBtn.onclick = async () => { statuses.push({ label: '', emoji: '' }); await this.commitStatuses({ rerender: true }); };
  }
}
