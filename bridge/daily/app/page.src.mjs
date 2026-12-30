// Transport layer for Task Whiteboard inside Antigravity and Codex:
// exposes the same App interface as Cindy so board.html works unchanged.
// Supports bilingual EN / 中文 UI synchronized with board.html via task-whiteboard:lang.
import { App as HostApp } from '@modelcontextprotocol/ext-apps/app-with-deps';

const CONTEXT_RE = /^<whiteboard-view-context>([\s\S]*)<\/whiteboard-view-context>$/;
const LANG_KEY = 'task-whiteboard:lang';
const CSS = `
.wbh-covered #app{height:calc(100vh - var(--wbh-cover))!important}
.wbh-gate{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;
  background:var(--wb-bg,#f7f7f5);color:var(--wb-fg,#1f2328);font:14px/1.6 var(--wb-font,system-ui)}
.wbh-gate-lang{position:fixed;top:12px;right:14px;padding:4px 9px;border:1px solid var(--wb-border,#d0d7de);border-radius:7px;
  background:var(--wb-surface,#fff);color:var(--wb-muted,#636c76);font:600 12px var(--wb-font,system-ui);cursor:pointer}
.wbh-gate-lang:hover{color:var(--wb-fg,#1f2328);background:var(--wb-hover,#f3f4f6)}
.wbh-card{width:100%;max-width:440px;display:flex;flex-direction:column;gap:14px}
.wbh-card h1{margin:0;font-size:20px;line-height:1.35;font-weight:650}
.wbh-card p{margin:0;color:var(--wb-muted,#636c76)}
.wbh-list{display:flex;flex-direction:column;gap:8px;max-height:46vh;overflow:auto}
.wbh-path{font-size:12px;color:var(--wb-muted,#636c76);overflow-wrap:anywhere}
.wbh-main{align-self:flex-start;padding:9px 18px;border:0;border-radius:9px;cursor:pointer;font:600 14px var(--wb-font,system-ui);
  background:var(--wb-accent,#2563eb);color:#fff}
.wbh-main[disabled]{opacity:.6;cursor:default}
.wbh-error{color:var(--wb-danger,#cf222e)!important}`;

const normLang = raw => (typeof raw === 'string' && raw.trim() ? (/^zh\b/i.test(raw.trim()) ? 'zh' : 'en') : null);
const readSavedLang = () => {
  if (globalThis.WB_LANG === 'en' || globalThis.WB_LANG === 'zh') return globalThis.WB_LANG;
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === 'en' || saved === 'zh') return saved;
  } catch { /* sandboxed iframe */ }
  return null;
};
const writeSavedLang = lang => {
  globalThis.WB_LANG = lang;
  try { localStorage.setItem(LANG_KEY, lang); } catch { /* sandboxed iframe */ }
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.documentElement.dataset.lang = lang;
  window.dispatchEvent(new CustomEvent('wb:langchange', { detail: { lang } }));
};
const hostLangOf = ctx => normLang(ctx?.locale || ctx?.lang || ctx?.language || ctx?.cindy?.locale || ctx?.cindy?.language || ctx?.['openai/locale']);
const currentLang = (ctx = null) => {
  const saved = readSavedLang();
  if (saved) return saved;
  try {
    const q = normLang(new URLSearchParams(location.search).get('lang'));
    if (q) return q;
  } catch { /* ignore */ }
  const h = hostLangOf(ctx);
  if (h) return h;
  return normLang(navigator.language || navigator.languages?.[0]) || 'en';
};

const MSG = {
  en: {
    FAIL: {
      SOCKET_UNAVAILABLE: ['Cannot connect to Task Whiteboard', 'Open Cindy first and make sure the Task Whiteboard plugin is enabled.'],
      HOST_NOT_READY: ['Whiteboard is starting up', 'Cindy takes a few seconds after launch. Click Retry in a moment.'],
      INVALID_PROJECT: ['Cannot open this project', 'The project path is invalid or the folder no longer exists.'],
    },
    chatOnly: 'This conversation only',
    projectOf: name => `Project: ${name}`,
    copyFailed: 'Could not copy',
    switchedErr: 'Switched to another project',
    sendFailed: 'Could not send message',
    openLinkFailed: 'Could not open this link',
    agentSwitched: (sameProj, projName, where) => `Agent switched to "${where}"${sameProj ? '' : ` in "${projName}"`}.`,
    agentSwitchedTail: why => ` This board ${why}, so we stayed here.`,
    switchNow: 'Switch now',
    stayHere: 'Stay here',
    badgeTitle: project => `${project}\nClick to switch board`,
    badgeAria: where => `Current whiteboard: ${where}. Click to switch board`,
    docTitle: name => `${name} · Whiteboard`,
    chatNote: 'Notes and drafts private to this conversation',
    projectNote: 'Progress and conclusions shared across this project and Cindy',
    switchOtherProject: 'Switch to another project…',
    unsavedTitle: (name, why) => `"${name}" ${why}`,
    unsavedDesc: 'Switching projects now will discard it.',
    goBack: 'Go back',
    discardSwitch: 'Discard and switch',
    chooseFolder: 'Choose project folder…',
    folderFailed: 'Cannot open a whiteboard for this folder. Try another one.',
    pickTitle: 'Which project\'s whiteboard?',
    pickDesc: 'Each whiteboard follows its project folder—picking the same folder as Cindy opens the same board.',
    currentWs: 'Current workspace',
    lastOpened: 'Last opened',
    keepCurrent: 'Keep current board',
    otherProject: 'Open another project',
    openFailedTitle: 'Could not open whiteboard',
    openFailedDesc: code => `Error code ${code}. Click Retry to try again.`,
    retry: 'Retry',
    allowBtn: 'Allow & Open',
    allowFailed: code => `Could not authorize (${code || 'no response'}). Please try again.`,
    allowTitle: (label, name) => `Allow ${label} to use "${name}"'s whiteboard?`,
    allowDesc: label => `Once allowed, you and ${label}'s agent can view and edit this project's whiteboard, including comments and images. Other projects are unaffected.`,
    selectedContext: (picked, project, board) => `User selected ${picked.join(', ')} on Task Whiteboard (project: ${project}, board: ${board}).`,
    selectedLabel: n => `Whiteboard: ${n} selected`,
    shotFile: file => `Screenshot file (please open): ${file}`,
    msgFooter: (project, board) => `(Task Whiteboard, project: ${project}, board: ${board})`,
    langToggle: 'ZH',
    langToggleAria: 'Switch language to Chinese',
  },
  zh: {
    FAIL: {
      SOCKET_UNAVAILABLE: ['连不上白板', '请先打开 Cindy，并确认「任务白板」插件是启用的。'],
      HOST_NOT_READY: ['白板还没就绪', 'Cindy 刚启动时要等几秒，稍后点重试。'],
      INVALID_PROJECT: ['打不开这个项目', '项目路径不对，或文件夹已经不在了。'],
    },
    chatOnly: '只在这个对话',
    projectOf: name => `项目：${name}`,
    copyFailed: '没能复制',
    switchedErr: '已经换到别的项目',
    sendFailed: '没能发送',
    openLinkFailed: '打不开这个链接',
    agentSwitched: (sameProj, projName, where) => `agent 换到了${sameProj ? '' : `「${projName}」里`}「${where}」的白板。`,
    agentSwitchedTail: why => `这块${why}，先没换过去。`,
    switchNow: '换过去',
    stayHere: '留在这里',
    badgeTitle: project => `${project}\n点一下换板`,
    badgeAria: where => `当前白板：${where}，点一下换板`,
    docTitle: name => `${name} · 白板`,
    chatNote: '讨论和草稿；别的对话看不到',
    projectNote: '进度和结论放这里；这个项目的对话都用这块，Cindy 里也能打开',
    switchOtherProject: '换别的项目…',
    unsavedTitle: (name, why) => `「${name}」${why}`,
    unsavedDesc: '现在换项目会丢掉它。',
    goBack: '回去处理',
    discardSwitch: '不要了，换项目',
    chooseFolder: '选项目文件夹…',
    folderFailed: '这个文件夹打不开白板，换一个试试。',
    pickTitle: '打开哪个项目的白板？',
    pickDesc: '白板跟着项目文件夹走：和 Cindy 里选同一个文件夹，就是同一块白板。',
    currentWs: '当前工作区',
    lastOpened: '上次打开',
    keepCurrent: '不换了',
    otherProject: '打开别的项目',
    openFailedTitle: '白板没打开',
    openFailedDesc: code => `出错代码 ${code}，点重试再试一次。`,
    retry: '重试',
    allowBtn: '允许并打开',
    allowFailed: code => `没能允许（${code || '没有回应'}），请再试一次。`,
    allowTitle: (label, name) => `允许在 ${label} 里使用「${name}」的白板？`,
    allowDesc: label => `允许后，你和 ${label} 的 agent 都能查看、修改这个项目的白板，包括评论和图片。其他项目不受影响。`,
    selectedContext: (picked, project, board) => `用户在任务白板上选中了 ${picked.join('、')}（project: ${project}，board: ${board}）。`,
    selectedLabel: n => `白板选中 ${n} 块`,
    shotFile: file => `截图文件（请打开看）：${file}`,
    msgFooter: (project, board) => `（任务白板，project: ${project}，board: ${board}）`,
    langToggle: 'EN',
    langToggleAria: '切换到英文',
  },
};

const LABEL = globalThis.WB_HOST?.label ?? 'Antigravity';
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const payloadOf = result => (result?.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null);

const page = { host: null, connected: false, live: null, next: null };
const pristine = [...(document.body?.childNodes ?? [])].filter(node => node !== document.currentScript).map(node => node.cloneNode(true));
const forever = new Promise(() => {});
for (const type of ['keydown', 'keyup', 'paste']) {
  window.addEventListener(type, event => { if (page.live?.gate) event.stopImmediatePropagation(); }, true);
}
window.addEventListener('wb:langchange', () => {
  const live = page.live;
  if (!live || live.dead) return;
  if (live.project) live.refreshBadge();
  if (live.gate && live.rerenderGate) live.rerenderGate();
});
const nameOf = project => project.split('/').at(-1) || project;

function patchClipboard() {
  const native = navigator.clipboard?.writeText?.bind(navigator.clipboard);
  const writeText = async text => {
    if (native) { try { await native(text); return; } catch { /* fallback to host */ } }
    const res = payloadOf(await page.live.raw('board_page_host', { action: 'copy_text', text: String(text) }));
    if (!res?.ok) throw new Error(MSG[currentLang(page.host?.getHostContext?.())].copyFailed);
  };
  try {
    if (navigator.clipboard) Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: writeText });
    else Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  } catch { /* keep native clipboard */ }
}

export class App {
  constructor(info, capabilities, options) {
    page.host ??= new HostApp(info, {}, options);
    page.live = this;
    this.host = page.host;
    this.project = null;
    this.projectName = null;
    this.board = 'project';
    this.chat = page.next?.chat;
    this.attached = false;
    this.rerenderGate = null;
    this.first = new Promise(resolve => { this.gotFirst = resolve; });
    this.host.ontoolresult = result => void this.receive(result);
    this.host.onhostcontextchanged = () => { this.theme(); this.onhostcontextchanged?.(); };
    this.host.onteardown = async () => (await this.onteardown?.()) ?? {};
  }

  m() { return MSG[currentLang(this.host?.getHostContext?.())]; }
  whereOf({ project, name = nameOf(project), board }) {
    const m = this.m();
    return board === 'chat' ? m.chatOnly : m.projectOf(name);
  }

  async connect() {
    if (!page.connected) {
      await this.host.connect();
      page.connected = true;
      document.head.append(el('style', { textContent: CSS }));
      patchClipboard();
    }
    this.theme();
    const start = page.next ?? payloadOf(await Promise.race([this.first, new Promise(resolve => setTimeout(resolve, 4000, null))]));
    page.next = null;
    await this.enter(start);
    this.ready = true;
  }

  async receive(result) {
    this.gotFirst(result);
    const payload = payloadOf(result);
    const next = payload?.host;
    if (next?.pick) return;
    if (!this.ready) {
      if (this.gate && next?.project) await this.restart(payload);
      return;
    }
    if (!next?.project || (next.project === this.project && next.board === this.board)) { this.ontoolresult?.(result); return; }
    const why = await this.onunsaved?.();
    if (this.dead) return;
    if (!why) { await this.restart(payload); return; }
    this.bar?.remove();
    const m = this.m();
    const close = () => { this.bar?.remove(); this.bar = null; };
    this.bar = document.body.appendChild(el('div', { className: 'wbh-bar' },
      el('span', { textContent: m.agentSwitched(next.project === this.project, nameOf(next.project), this.whereOf(next)) + m.agentSwitchedTail(why) }),
      el('button', { type: 'button', textContent: m.switchNow, onclick: () => { close(); void this.leave(payload); } }),
      el('button', { type: 'button', textContent: m.stayHere, onclick: close })));
  }

  async enter(payload) {
    let state = payload;
    for (;;) {
      const host = state?.host ?? {};
      if (host.chat) this.chat = host.chat;
      if (state?.ok === true && host.project) break;
      let project = state?.go;
      if (!project) {
        const choice = host.project && state?.ok === false ? await this.gateProject(state) : await this.gatePick(host);
        if (choice.pick) { state = { host: { pick: true } }; continue; }
        project = choice.project;
      }
      state = await this.open(project, state?.board);
      if (this.dead) return forever;
    }
    this.setProject(state.host);
  }

  async open(project, board) {
    return payloadOf(await this.raw('board_open', { project, ...(board ? { board } : {}), ...(this.chat ? { chat: this.chat } : {}) }).catch(() => null))
      ?? { ok: false, errorCode: 'SOCKET_UNAVAILABLE', host: { project, name: nameOf(project), board } };
  }

  refreshBadge() {
    if (!this.project) return;
    const m = this.m();
    const name = this.projectName || nameOf(this.project);
    const where = this.whereOf({ project: this.project, name, board: this.board });
    const badge = el('button', { className: 'wbh-project', type: 'button', title: m.badgeTitle(this.project), onclick: () => (this.chat ? this.menu(badge) : void this.leave()) },
      el('span', { textContent: where }));
    badge.setAttribute('aria-label', m.badgeAria(where));
    document.querySelector('#topbar .bar-left')?.replaceChildren(badge);
    document.title = m.docTitle(name);
    if (this.popup) { this.popup.remove(); this.popup = null; }
  }

  setProject({ project, name = nameOf(project), board = 'project' }) {
    this.project = project;
    this.projectName = name;
    this.board = board;
    document.documentElement.dataset.wbBoard = board;
    this.closeGate();
    this.refreshBadge();
  }

  menu(badge) {
    if (this.popup) { this.popup.remove(); this.popup = null; return; }
    const m = this.m();
    const close = () => { this.popup?.remove(); this.popup = null; window.removeEventListener('pointerdown', outside, true); };
    const outside = event => { if (!this.popup?.contains(event.target) && !badge.contains(event.target)) close(); };
    const item = (title, note, on, run) => {
      const node = el('button', { type: 'button', className: 'wbh-item', onclick: () => { close(); if (!on) run(); } }, el('b', { textContent: title }), el('span', { textContent: note }));
      if (on) node.setAttribute('aria-current', 'true');
      return node;
    };
    const go = board => void this.leave({ go: this.project, board });
    this.popup = document.body.appendChild(el('div', { className: 'wbh-menu' },
      item(m.chatOnly, m.chatNote, this.board === 'chat', () => go('chat')),
      item(this.whereOf({ project: this.project, board: 'project' }), m.projectNote, this.board === 'project', () => go('project')),
      el('button', { type: 'button', className: 'wbh-plain', textContent: m.switchOtherProject, onclick: () => { close(); void this.leave(); } })));
    window.addEventListener('pointerdown', outside, true);
  }

  async leave(payload = null) {
    if (this.leaving) return;
    this.leaving = true;
    try {
      const why = await this.onunsaved?.({ finish: true });
      if (why && !(await this.gateUnsaved(why))) return;
      if (payload) { await this.restart(payload); return; }
      const choice = await this.gatePick({}, true);
      if (choice.project && choice.project !== this.project) await this.restart({ go: choice.project });
    } finally {
      this.leaving = false;
      if (!this.dead) this.closeGate();
    }
  }

  async restart(payload) {
    if (this.dead) return;
    this.dead = true;
    page.next = { ...payload, chat: this.chat };
    await this.onteardown?.();
    const old = document.querySelector('script[type="module"]');
    const script = el('script', { type: 'module', textContent: old.textContent });
    if (old.nonce) script.nonce = old.nonce;
    document.body.replaceChildren(...pristine.map(node => node.cloneNode(true)), script);
  }

  closeGate() {
    this.rerenderGate = null;
    this.gate?.remove();
    this.gate = null;
  }

  gateUnsaved(why) {
    return new Promise(resolve => {
      const render = () => {
        const m = this.m();
        this.show(
          el('h1', { textContent: m.unsavedTitle(nameOf(this.project), why) }),
          el('p', { textContent: m.unsavedDesc }),
          el('button', { className: 'wbh-main', type: 'button', textContent: m.goBack, onclick: () => resolve(false) }),
          el('button', { className: 'wbh-plain', type: 'button', textContent: m.discardSwitch, onclick: () => resolve(true) }));
      };
      this.rerenderGate = render;
      render();
    });
  }

  show(...children) {
    this.gate ??= document.body.appendChild(el('div', { className: 'wbh-gate' }));
    const m = this.m();
    const langBtn = el('button', {
      className: 'wbh-gate-lang',
      type: 'button',
      textContent: m.langToggle,
      onclick: () => writeSavedLang(currentLang(this.host?.getHostContext?.()) === 'zh' ? 'en' : 'zh'),
    });
    langBtn.setAttribute('aria-label', m.langToggleAria);
    const card = el('div', { className: 'wbh-card' }, ...children);
    this.gate.replaceChildren(langBtn, card);
    card.querySelector('button')?.focus({ preventScroll: true });
  }

  async gatePick(host, canCancel = false) {
    let data = Array.isArray(host.projects) ? host : null;
    if (!data) data = payloadOf(await this.raw('board_page_host', { action: 'projects' }).catch(() => null)) ?? {};
    const projects = [...(data.projects ?? [])].sort((a, b) => (b.project === data.last) - (a.project === data.last));
    const news = data.workspaces ?? [];
    return new Promise(resolve => {
      let errShown = false;
      const render = () => {
        const m = this.m();
        const problem = el('p', { className: 'wbh-error', hidden: !errShown, textContent: errShown ? m.folderFailed : '' });
        const folder = el('button', { className: projects.length || news.length ? 'wbh-plain' : 'wbh-main', type: 'button', textContent: m.chooseFolder });
        folder.onclick = async () => {
          folder.disabled = true;
          const res = payloadOf(await this.raw('board_page_host', { action: 'choose_folder' }, { timeout: 120_000, maxTotalTimeout: 120_000 }).catch(() => null));
          folder.disabled = false;
          if (res?.ok && res.project) resolve({ project: res.project });
          else if (!res?.ok) { errShown = true; problem.hidden = false; problem.textContent = this.m().folderFailed; }
        };
        const item = (project, note) => el('button', { className: 'wbh-item', type: 'button', onclick: () => resolve({ project }) },
          el('b', { textContent: project.split('/').at(-1) || project }), el('span', { textContent: note ? `${note} · ${project}` : project }));
        this.show(
          el('h1', { textContent: m.pickTitle }),
          el('p', { textContent: m.pickDesc }),
          el('div', { className: 'wbh-list' }, ...news.map(project => item(project, m.currentWs)),
            ...projects.map(({ project }) => item(project, project === data.last ? m.lastOpened : ''))),
          folder, problem,
          ...(canCancel ? [el('button', { className: 'wbh-plain', type: 'button', textContent: m.keepCurrent, onclick: () => resolve({ cancel: true }) })] : []));
      };
      this.rerenderGate = render;
      render();
    });
  }

  gateProject(state) {
    const { project, name = project } = state.host;
    return new Promise(resolve => {
      let allowErrCode = null;
      const render = () => {
        const m = this.m();
        const other = el('button', { className: 'wbh-plain', type: 'button', textContent: m.otherProject, onclick: () => resolve({ pick: true }) });
        if (state.errorCode !== 'NOT_AUTHORIZED') {
          const [title, detail] = m.FAIL[state.errorCode] ?? [m.openFailedTitle, m.openFailedDesc(state.errorCode)];
          this.show(el('h1', { textContent: title }), el('p', { textContent: detail }), el('p', { className: 'wbh-path', textContent: project }),
            el('button', { className: 'wbh-main', type: 'button', textContent: m.retry, onclick: () => resolve({ project }) }), other);
          return;
        }
        const error = el('p', { className: 'wbh-error', hidden: allowErrCode === null, textContent: allowErrCode === null ? '' : m.allowFailed(allowErrCode) });
        const allow = el('button', { className: 'wbh-main', type: 'button', textContent: m.allowBtn });
        allow.onclick = async () => {
          allow.disabled = true;
          const res = payloadOf(await this.raw('board_page_host', { action: 'allow', project }).catch(() => null));
          if (res?.ok) { resolve({ project }); return; }
          allow.disabled = false;
          allowErrCode = res?.errorCode ?? '';
          error.hidden = false;
          error.textContent = this.m().allowFailed(allowErrCode);
        };
        this.show(el('h1', { textContent: m.allowTitle(LABEL, name) }),
          el('p', { textContent: m.allowDesc(LABEL) }),
          el('p', { className: 'wbh-path', textContent: project }), error, allow, other);
      };
      this.rerenderGate = render;
      render();
    });
  }

  theme() {
    const theme = this.host.getHostContext()?.theme;
    if (theme) document.documentElement.dataset.theme = theme;
    for (const [key, value] of Object.entries(this.host.getHostContext()?.styles?.variables ?? {})) {
      if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value);
    }
    const rects = this.host.getHostContext()?.['openai/occludingRects'];
    const tops = (Array.isArray(rects) ? rects : []).filter(r => r?.height > 0 && r.y > innerHeight / 2).map(r => r.y);
    const cover = tops.length ? Math.max(0, Math.round(innerHeight - Math.min(...tops)) + 8) : 0;
    document.documentElement.style.setProperty('--wbh-cover', `${cover}px`);
    document.documentElement.classList.toggle('wbh-covered', cover > 0);
  }

  raw(name, args, options) {
    if (this.dead) return Promise.reject(new Error(this.m().switchedErr));
    return this.host.callServerTool({ name, arguments: args }, options);
  }

  callServerTool({ name, arguments: args = {} }, options) {
    const { expectedSession, ...rest } = args;
    return this.raw(name, { ...rest, project: this.project, board: this.board, ...(this.chat ? { chat: this.chat } : {}) }, options);
  }

  getHostCapabilities() { return this.host.getHostCapabilities(); }

  getHostContext() {
    const context = this.host.getHostContext() ?? {};
    return { ...context, cindy: { source: { sessionId: this.project ? `host:${this.board}:${this.project}` : undefined } } };
  }

  async updateModelContext({ content } = {}, options) {
    if (this.dead) return {};
    let view = null;
    try { view = JSON.parse(CONTEXT_RE.exec(content?.[0]?.text ?? '')?.[1] ?? 'null'); } catch { /* ignore */ }
    const picked = Array.isArray(view?.selected) ? view.selected : [];
    if (!this.host.getHostCapabilities()?.updateModelContext || (!picked.length && !this.attached)) return {};
    this.attached = picked.length > 0;
    if (!picked.length) return this.host.updateModelContext({ content: [] }, options);
    const m = this.m();
    const label = m.selectedLabel(picked.length);
    return this.host.updateModelContext({ content: [{ type: 'text',
      text: `${m.selectedContext(picked, this.project, this.board)}\n${content[0].text}`,
      _meta: { 'com.google.antigravity/ui': { label }, 'openai/title': label } }] }, options);
  }

  async sendMessage({ role, content }, options) {
    const shots = [];
    const texts = [];
    for (const item of content) {
      if (item.type === 'text') texts.push(item.text);
      else if (item.type === 'resource_link') shots.push(this.shotFiles?.get(item.uri) ?? item.uri);
    }
    const m = this.m();
    const text = [...texts, ...shots.map(file => m.shotFile(file)), m.msgFooter(this.project, this.board)].join('\n');
    const result = await this.host.sendMessage({ role, content: [{ type: 'text', text }] }, options);
    if (result?.isError) throw new Error(m.sendFailed);
    return result;
  }

  async openLink({ url }, options) {
    if (/^cindy:\/\//i.test(url)) {
      const res = payloadOf(await this.raw('board_page_host', { action: 'open_link', url }, options));
      if (!res?.ok) throw new Error(this.m().openLinkFailed);
      return {};
    }
    return this.host.openLink({ url }, options);
  }
}

const call = App.prototype.callServerTool;
App.prototype.callServerTool = async function callServerTool(request, options) {
  const result = await call.call(this, request, options);
  if (request.name === 'board_page_asset' && request.arguments?.action === 'deposit_shot') {
    const file = payloadOf(result)?.file;
    const link = result?.content?.find(item => item.type === 'resource_link');
    if (file && link) (this.shotFiles ??= new Map()).set(link.uri, file);
  }
  return result;
};
