import { SYSTEM_PROMPT, NEEDS_APPROVAL, callModel, chatUrl, runAgent, testConnection } from './agent.js';
import { PROVIDERS, SITES, isMimoPlan } from './providers.js';
import { readPage, actOnPage, inspectPage, digestPage } from './page.js';
import { judge, originOf, MAX_AUTO } from './trust.js';
import { embedRules } from './embed.js';

const $ = (id) => document.getElementById(id);
const settingsForm = $('settings');
const API_FIELDS = ['provider', 'baseUrl', 'apiKey', 'model'];
let global = {}; // 所有框共用的设置：连接密钥、连接端口
let tabs = []; // [{ id, type: 'api'|'site', title, settings?, url? }]
let activeId = null;
const states = new Map(); // 框 id -> 运行时状态
let bridge = null; // 桥连接的 AbortController
let bridging = false; // 正在替外部 AI 软件执行操作

const newId = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const sessionKey = (id) => `session:${id}`;
const active = () => states.get(activeId);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function saveTabs() {
  return chrome.storage.local.set({ tabs, activeTab: activeId });
}

// ---------- 每个接口框的聊天区 ----------

function makeState(tab) {
  const pane = document.createElement('div');
  pane.className = `pane ${tab.type}`;
  pane.dataset.id = tab.id;
  pane.hidden = true;
  const s = { tab, pane, abort: null, target: null, labels: new Map(), kinds: new Map(), trusted: new Set() };
  if (tab.type === 'site') {
    const frame = document.createElement('iframe');
    frame.allow = 'clipboard-read; clipboard-write';
    frame.title = tab.title;
    frame.src = tab.url;
    pane.append(frame);
  } else {
    s.logEl = document.createElement('ul');
    s.logEl.className = 'log';
    s.logEl.hidden = true;
    s.chatEl = document.createElement('main');
    s.chatEl.className = 'chat';
    pane.append(s.logEl, s.chatEl);
    s.messages = [{ role: 'system', content: SYSTEM_PROMPT }];
    s.committed = s.messages.slice(); // 上一次完整结束时的对话，关掉再开就恢复它
    s.view = []; // 聊天区里每一条：{ text, kind, pending }
    s.logLines = []; // 操作记录
    s.saving = Promise.resolve();
    s.persist = true;
  }
  $('panes').append(pane);
  states.set(tab.id, s);
  return s;
}

// 对话和记录存在本机，关掉侧边栏再打开还在
function save(s) {
  if (!s.persist) return;
  const session = { messages: s.committed, view: s.view, logLines: s.logLines };
  s.saving = s.saving.then(() => chrome.storage.local.set({ [sessionKey(s.tab.id)]: session })).catch(() => {});
}

function render(s, entry) {
  const div = document.createElement('div');
  div.className = entry.kind;
  div.textContent = entry.text;
  s.chatEl.append(div);
  return div;
}

function show(s, text, kind = 'bot', pending = false) {
  const entry = { text, kind, pending };
  s.view.push(entry);
  const div = render(s, entry);
  div.scrollIntoView({ block: 'nearest' });
  save(s);
  return { div, entry };
}

function addLog(s, text) {
  const li = document.createElement('li');
  li.textContent = text;
  s.logEl.append(li);
}

function record(s, text) {
  const line = `${new Date().toLocaleTimeString()} ${text}`;
  s.logLines.push(line);
  addLog(s, line);
  save(s);
}

function restore(s, saved) {
  if (saved?.messages?.[0]?.role !== 'system') return;
  s.messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...saved.messages.slice(1)];
  s.committed = s.messages.slice();
  s.view = saved.view || [];
  s.logLines = saved.logLines || [];
  // 没点完的“允许/拒绝”卡片已经作废，标出来
  for (const entry of s.view) {
    if (entry.pending) {
      entry.text += '（侧边栏关闭了，这个请求已作废）';
      entry.pending = false;
    }
    render(s, entry);
  }
  s.logLines.forEach((l) => addLog(s, l));
}

// ---------- 操作网页 ----------

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('没有找到当前标签页');
  return tab;
}

const GUARD_FILES = ['guard.js', 'inspect.js'];

// 元素编号：顶层框架是 “5”，其他框架是 “f3:5”（框架号:序号）
const frameRef = (frameId, n) => (frameId ? `f${frameId}:${n}` : String(n));
function parseRef(ref) {
  const m = /^(?:f(\d+):)?(\d+)$/.exec(String(ref ?? ''));
  return m ? { frameId: Number(m[1] ?? 0), local: m[2] } : { frameId: 0, local: String(ref ?? '') };
}
// 人机验证（验证码）：看得到，但一律交给用户自己做
const CAPTCHA_FRAME = /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|geetest|captcha|验证码/i;

// 在一个框架里跑（默认顶层）
async function inject(tabId, func, args = [], frameId = 0) {
  // 先装银行卡保护（在扩展自己的隔离环境里，网页脚本改不到），再跑真正的读/写
  const target = { tabId, frameIds: [frameId] };
  await chrome.scripting.executeScript({ target, files: GUARD_FILES });
  const [{ result }] = await chrome.scripting.executeScript({ target, func, args });
  return result;
}

// 在所有框架里跑（含跨域框架、嵌套框架）；没装上保护的框架会返回 null，直接跳过
async function injectAll(tabId, func, args = []) {
  const target = { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, files: GUARD_FILES });
  const res = await chrome.scripting.executeScript({ target, func, args });
  return res.filter((r) => r.result != null && !r.error).map((r) => ({ frameId: r.frameId, result: r.result }));
}

// 批准时看到的网页，必须就是执行时的网页
async function checkedTarget(s) {
  if (!s.target) throw new Error('请先 read_page');
  const tab = await activeTab();
  if (tab.id !== s.target.tabId || tab.url !== s.target.url) throw new Error('网页已经变了，请重新 read_page');
  return tab.id;
}

// 合并各框架的读页结果。视口里的元素排前面，总数最多 300。
async function readAllFrames(s) {
  const tab = await activeTab();
  const frames = await injectAll(tab.id, readPage);
  const top = frames.find((f) => f.frameId === 0);
  if (!top) throw new Error('页面保护没有加载，已停止读取');
  s.frames = new Map();
  const all = [];
  const texts = [top.result.text];
  let captcha = false;
  for (const { frameId, result } of frames) {
    const isCaptcha = frameId !== 0 && CAPTCHA_FRAME.test(result.url);
    captcha ||= isCaptcha;
    s.frames.set(frameId, { origin: result.origin, captcha: isCaptcha });
    if (frameId !== 0 && result.text.trim()) texts.push(`\n[框架 f${frameId}，来自 ${result.origin}]\n${result.text.slice(0, 2000)}`);
    for (const e of result.elements) {
      const item = { ...e, ref: frameRef(frameId, e.ref) };
      if (frameId) item.frame = `f${frameId}`;
      if (isCaptcha) item.note = '人机验证（验证码），请交给用户自己完成';
      all.push(item);
    }
  }
  all.sort((a, b) => Number(b.inView) - Number(a.inView));
  const kept = all.slice(0, 300);
  s.target = { tabId: tab.id, url: tab.url };
  s.labels = new Map(kept.map((e) => [e.ref, e.label || e.tag]));
  s.kinds = new Map(kept.map((e) => [e.ref, { kind: e.kind, href: e.fullHref ?? e.href, target: e.target }]));
  const elements = kept.map(({ fullHref, inView, ...rest }) => rest); // 完整网址只留在侧边栏，不发给模型
  const page = { title: top.result.title, url: top.result.url, text: texts.join('\n').slice(0, 12000), elements };
  if (all.length > kept.length) page.truncated = `还有 ${all.length - kept.length} 个元素没列出，可以滚动后再读`;
  if (captcha) page.notice = '页面上有人机验证（验证码）。请告诉用户需要他自己完成，不要尝试点击或绕过。';
  return page;
}

// 页面摘要：用来回报“这一步之后网页变了没有”
async function digest(tabId) {
  try {
    const frames = await injectAll(tabId, digestPage);
    const tab = await chrome.tabs.get(tabId);
    return JSON.stringify([tab.url, frames.map((f) => [f.frameId, f.result.h, f.result.els, f.result.dialogs, f.result.title])]);
  } catch {
    return null;
  }
}

const PAGE_ACTIONS = { click: 'click', type_text: 'type', scroll: 'scroll', press_key: 'press', hover: 'hover', select_option: 'select' };
const REPORTS_CHANGE = new Set(['click', 'press_key', 'hover', 'select_option', 'wait']);

async function runTool(s, name, args, opts = {}) {
  if (name === 'read_page') {
    const page = await readAllFrames(s);
    record(s, `读取网页：${page.title}`);
    return page;
  }
  if (name === 'open_url') {
    const url = new URL(args.url);
    if (url.username || url.password) throw new Error('网址里带了用户名或密码（像 https://本站@别处/），可能是骗人的写法，不打开。');
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只能打开 http/https 网址');
    const tab = await activeTab();
    await chrome.tabs.update(tab.id, { url: url.href });
    await waitForLoad(tab.id);
    s.target = null;
    record(s, `打开：${url.href}`);
    return { ok: true };
  }
  if (name === 'wait') {
    const ms = Math.min(Math.max(Number(args.ms) || 1000, 0), 10_000);
    const tabId = (await activeTab()).id;
    const before = await digest(tabId);
    await sleep(ms);
    const after = await digest(tabId);
    return { ok: true, waited: ms, pageChanged: before !== after };
  }
  if (!PAGE_ACTIONS[name]) throw new Error(`没有这个工具：${name}`);
  const framed = !(name === 'scroll' && !args.ref);
  const tabId = framed ? await checkedTarget(s) : (await activeTab()).id;
  const { frameId, local } = framed ? parseRef(args.ref) : { frameId: 0, local: null };
  if (framed && s.frames?.get(frameId)?.captcha) {
    return { error: '这是人机验证（验证码），要用户自己完成，不能代点。请告诉用户。' };
  }
  const expectHref = name === 'click' ? s.kinds.get(String(args.ref))?.href ?? '' : null;
  opts.signal?.throwIfAborted(); // 停止按钮：注入网页之前再查一次
  if (name !== 'scroll') record(s, `将要：${describe(s, name, args)}`); // 先记，再动手
  const reports = REPORTS_CHANGE.has(name);
  const before = reports ? await digest(tabId) : null;
  const opened = [];
  const onCreated = (t) => t.openerTabId === tabId && opened.push(t);
  chrome.tabs.onCreated.addListener(onCreated);
  let result;
  try {
    result = await inject(tabId, actOnPage, [PAGE_ACTIONS[name], local, args.text ?? args.direction ?? null, expectHref, opts.sig ?? null, { key: args.key, option: args.option }], frameId);
    await sleep(800);
    // 点击/回车可能触发跳转，但跳转开始得慢（表单提交、脚本里再跳）。再看最多 2 秒：开始加载了就等它加载完，
    // 这样回报的“页面变没变”才准，模型不会因为“没变”去再点一次提交。
    if (result?.ok && (name === 'click' || name === 'press_key')) {
      const startUrl = (await chrome.tabs.get(tabId)).url;
      for (let i = 0; i < 8; i++) {
        const t = await chrome.tabs.get(tabId);
        if (t.status === 'loading' || t.url !== startUrl) {
          await waitForLoad(tabId);
          result.navigated = true;
          break;
        }
        if (opened.length) break;
        await sleep(200);
      }
    }
    // 点了 target=_blank 的链接却没有新标签（弹窗被浏览器挡了）：照批准过的网址自己开一个
    const link = s.kinds.get(String(args.ref));
    if (name === 'click' && result?.ok && !opened.length && link?.kind === '链接' && link.target && /^https?:/.test(link.href || '')) {
      opened.push(await chrome.tabs.create({ url: link.href, openerTabId: tabId, active: true }));
    }
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated);
  }
  if (result && !result.error && opened.length) {
    const fresh = opened.at(-1);
    await chrome.tabs.update(fresh.id, { active: true });
    await waitForLoad(fresh.id);
    const now = await chrome.tabs.get(fresh.id);
    s.target = null;
    result.newTab = true;
    result.newTabUrl = originOf(now.url) + new URL(now.url).pathname;
    result.note = '已切换到新打开的标签页，请重新 read_page';
  }
  if (reports && result && !result.error) {
    const after = await digest(tabId);
    result.pageChanged = result.newTab || result.navigated ? true : before !== after;
    if (!result.pageChanged) result.hint = '网页看起来没有变化；这一步可能没起作用。不要再点同一个提交按钮，先 read_page 看看，或在输入框里 press_key Enter';
  }
  record(s, `${describe(s, name, args)} → ${result.error || '完成'}`);
  return result;
}

async function waitForLoad(tabId) {
  for (let i = 0; i < 50; i++) {
    await sleep(300);
    if ((await chrome.tabs.get(tabId)).status === 'complete') return;
  }
}

function describe(s, name, args) {
  const label = () => s.labels?.get(String(args.ref)) ?? args.ref;
  if (name === 'click') {
    const { kind = '元素', href } = s.kinds.get(String(args.ref)) ?? {};
    const where = href ? `\n${kind === '链接' ? '链接目标' : '表单发往'}：${href}` : '';
    return `点击${kind}「${label()}」${where}`;
  }
  if (name === 'type_text') return `在「${label()}」输入：${args.text}`;
  if (name === 'open_url') return `打开网址：${args.url}`;
  if (name === 'press_key') return `在「${label()}」上按键：${args.key}`;
  if (name === 'hover') return `把鼠标移到「${label()}」上`;
  if (name === 'select_option') return `在「${label()}」里选：${args.option}`;
  if (name === 'wait') return `等待 ${args.ms ?? 1000} 毫秒`;
  return args.ref ? `滚动「${label()}」所在区域：${args.direction}` : `滚动：${args.direction}`;
}

// ---------- 审批档位：normal（常规，默认）/ trust（信任） ----------
// 档位只存在这里和 chrome.storage.local，不是模型的工具，网页读不到也改不了。外部桥（serve）完全不看档位。
let mode = 'normal';
const MODES = { normal: ['常规', '更改前会先询问。'], trust: ['信任', '只在有风险的操作时询问。'] };

const TRUST_NOTICE = '当前是“信任”档：符合条件的操作会自动做。';

function showMode() {
  // 状态行跟着档位走：切到信任写提示，切回常规清掉这条提示（别的状态文字不动）
  if (mode === 'trust') status(TRUST_NOTICE);
  else if ($('status').textContent === TRUST_NOTICE) status('');
  $('mode').textContent = `${mode === 'trust' ? '🛡 ' : ''}${MODES[mode][0]}`;
  $('mode').dataset.mode = mode;
  $('composer').classList.toggle('trust', mode === 'trust');
  for (const b of $('mode-menu').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
}

async function setMode(next) {
  mode = next === 'trust' ? 'trust' : 'normal';
  showMode();
  await chrome.storage.local.set({ approveMode: mode });
}

for (const [id, [name, hint]] of Object.entries(MODES)) {
  const b = document.createElement('button');
  b.type = 'button';
  b.role = 'menuitemradio';
  b.dataset.mode = id;
  const strong = document.createElement('strong');
  strong.textContent = name;
  const small = document.createElement('small');
  small.textContent = hint;
  b.append(strong, small);
  b.onclick = () => {
    $('mode-menu').hidden = true;
    setMode(id);
  };
  $('mode-menu').append(b);
}
$('mode').onclick = () => ($('mode-menu').hidden = !$('mode-menu').hidden);

// 每一轮（用户发一条消息到模型答完）的信任档状态
function newRound(userMessage) {
  return { userMessage, auto: 0, tight: false, sig: null, capped: false };
}

// 需不需要问：常规档和现在一样（点击、输入、打开网址都问）；信任档只有白名单里的才免问
async function needsApprovalFor(s, round, name, args, signal) {
  round.sig = null;
  s.askWhy = '';
  if (!NEEDS_APPROVAL.has(name)) return false;
  if (mode !== 'trust' || round.tight || name === 'open_url') return true;
  if (round.auto >= MAX_AUTO) {
    if (!round.capped) {
      round.capped = true;
      show(s, `信任档这一轮已经自动做了 ${MAX_AUTO} 步，之后每步都问。`);
    }
    return true;
  }
  try {
    signal.throwIfAborted();
    const tabId = await checkedTarget(s);
    const { frameId, local } = parseRef(args.ref);
    if (s.frames?.get(frameId)?.captcha) return true;
    const info = await inject(tabId, inspectPage, [local], frameId); // 此刻的真实页面
    signal.throwIfAborted();
    // 框架里的元素：顶层网页的源也要受信任
    const verdict = judge(info && { ...info, topOrigin: originOf(s.target.url) }, { name, args, trusted: s.trusted, userMessage: round.userMessage });
    if (!verdict.auto) {
      s.askWhy = verdict.reason; // 写在审批卡上：信任档为什么还要问
      return true;
    }
    round.auto++;
    round.sig = JSON.stringify(info);
    show(s, `信任档，自动执行（第 ${round.auto} 步）：${describe(s, name, args)}\n网页：${s.target.url}`);
    return false;
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    s.askWhy = `检查时出错：${e.message}`;
    return true; // 任何意外都改成问
  }
}

async function runInRound(s, round, name, args) {
  const sig = round.sig;
  round.sig = null;
  const signal = s.abort.signal;
  let result = await runTool(s, name, args, { sig, signal });
  if (result?.changed) {
    // 判断之后页面变了：不点，改成问，本轮之后也每步问
    round.tight = true;
    show(s, '这个元素在检查之后变了，没有动手。本轮之后每步都问。');
    if (!(await approve(s, name, args, signal))) return { error: '用户拒绝了这个操作' };
    result = await runTool(s, name, args, { signal });
  }
  if (mode === 'trust' && (name === 'click' || name === 'press_key') && !round.tight) {
    try {
      const now = originOf((await activeTab()).url);
      if (now && !s.trusted.has(now)) {
        round.tight = true;
        show(s, `点击之后页面到了别的网站（${now}）。本轮之后每步都问。`);
      }
    } catch {
      round.tight = true;
    }
  }
  return result;
}

// 卡片上“本站都信任”要信任的源：打开网址看目的地，点链接看链接去向，其余看当前网页
function originToTrust(s, name, args) {
  if (name === 'open_url') return originOf(args.url);
  const href = name === 'click' ? s.kinds.get(String(args.ref))?.href : '';
  return originOf(href || s.target?.url || '');
}

function approve(s, name, args, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const { div: card, entry } = show(s, `要执行：${describe(s, name, args)}\n网页：${s.target?.url ?? '当前标签页'}\n${mode === 'trust' && s.askWhy ? `信任档仍要问：${s.askWhy}\n` : ''}`, 'bot', true);
    card.classList.add('approve');
    const done = (ok) => {
      signal.removeEventListener('abort', onAbort);
      card.querySelectorAll('button').forEach((b) => b.remove());
      card.append(ok ? '已允许' : '已拒绝');
      entry.text += ok ? '已允许' : '已拒绝';
      entry.pending = false;
      save(s);
      resolve(ok);
    };
    const onAbort = () => done(false);
    signal.addEventListener('abort', onAbort);
    for (const [label, ok] of [['允许', true], ['拒绝', false]]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onclick = () => done(ok);
      card.append(button, ' ');
    }
    const origin = mode === 'trust' && s.trusted ? originToTrust(s, name, args) : '';
    if (origin && !s.trusted.has(origin)) {
      const trust = document.createElement('button');
      trust.type = 'button';
      trust.textContent = '本站都信任';
      trust.title = `允许这一步，并且之后在 ${origin} 上符合自动条件的操作不再问`;
      trust.onclick = () => {
        s.trusted.add(origin);
        done(true);
      };
      card.append(trust, ' ');
    }
    card.scrollIntoView({ block: 'nearest' });
  });
}

// ---------- 外部 AI 软件经由桥发来的请求（在侧边栏底部单独显示，不进任何对话） ----------

const bridgeState = {
  tab: { id: 'bridge' }, chatEl: $('bridge-area'), view: [], logLines: [], persist: false,
  target: null, labels: new Map(), kinds: new Map(),
};
bridgeState.logEl = document.createElement('ul');

async function serve({ name, args }) {
  if ([...states.values()].some((s) => s.abort)) return { error: '插件里的对话正在进行，请稍后再试' };
  bridging = true;
  try {
    // 超时短于桥的 120 秒，避免对方放弃之后才执行
    if (NEEDS_APPROVAL.has(name) && !(await approve(bridgeState, name, args, AbortSignal.timeout(100_000)))) {
      return { error: '用户拒绝了这个操作' };
    }
    return await runTool(bridgeState, name, args);
  } catch (e) {
    return { error: e.message };
  } finally {
    bridging = false;
  }
}

async function connectBridge() {
  bridge?.abort();
  const mine = (bridge = new AbortController());
  if (!global.bridgeToken) return;
  const base = `http://127.0.0.1:${Number(global.bridgePort) || 8765}`;
  const headers = { Authorization: `Bearer ${global.bridgeToken}` };
  while (!mine.signal.aborted) {
    try {
      const res = await fetch(`${base}/next`, { headers, signal: mine.signal });
      if (res.status === 401) return status('连接密钥不对。', true);
      if (res.status !== 200) continue;
      const request = await res.json();
      const result = await serve(request);
      await fetch(`${base}/result`, { method: 'POST', headers, body: JSON.stringify({ id: request.id, result }) });
    } catch {
      // 桥没启动，稍后重试
      await sleep(2000);
    }
  }
}

// ---------- 标签（多个对话框） ----------

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').className = bad ? 'bad' : '';
}

function renderTabs() {
  const bar = $('tabs');
  bar.replaceChildren();
  for (const tab of tabs) {
    const wrap = document.createElement('span');
    wrap.className = 'tab';
    wrap.dataset.id = tab.id;
    const name = document.createElement('button');
    name.type = 'button';
    name.role = 'tab';
    name.className = 'tab-name';
    name.textContent = tab.title;
    name.title = tab.type === 'site' ? tab.url : '接口助手';
    name.setAttribute('aria-selected', String(tab.id === activeId));
    name.onclick = () => activate(tab.id);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.textContent = '×';
    close.setAttribute('aria-label', `关闭 ${tab.title}`);
    close.onclick = () => closeTab(tab.id);
    wrap.append(name, close);
    bar.append(wrap);
  }
}

function activate(id) {
  activeId = id;
  for (const s of states.values()) s.pane.hidden = s.tab.id !== id;
  const s = active();
  const isApi = s.tab.type === 'api';
  for (const el of [$('composer'), $('clear'), $('toggle-log'), $('toggle-settings')]) el.hidden = !isApi;
  for (const el of [$('login'), $('reload'), $('desktop')]) el.hidden = isApi;
  if (!isApi) {
    $('desktop').setAttribute('aria-pressed', String(Boolean(s.tab.desktop)));
    fitSite(s);
  }
  settingsForm.hidden = true;
  if (isApi) {
    fillSettings(s.tab.settings);
    if (!s.tab.settings.baseUrl && !s.view.length) settingsForm.hidden = false;
    busy(Boolean(s.abort));
    s.chatEl.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }
  renderTabs();
  saveTabs();
}

function titleFor(settings) {
  return PROVIDERS.find((p) => p.id === settings.provider && p.id !== 'custom')?.name.replace(/（.*）/, '') || '助手';
}

async function addTab(tab) {
  tabs.push(tab);
  if (tab.type === 'site') await syncEmbedRules();
  makeState(tab);
  activate(tab.id);
}

function newApiTab(settings = { provider: 'custom' }) {
  return { id: newId(), type: 'api', title: titleFor(settings), settings };
}

async function closeTab(id) {
  const s = states.get(id);
  if (s.tab.type === 'api' && s.view.length && !confirm(`关闭「${s.tab.title}」？这个框的对话记录会删除。`)) return;
  s.abort?.abort();
  s.pane.remove();
  states.delete(id);
  const index = tabs.findIndex((t) => t.id === id);
  tabs.splice(index, 1);
  await chrome.storage.local.remove(sessionKey(id));
  if (s.tab.type === 'site') await syncEmbedRules();
  if (!tabs.length) return addTab(newApiTab());
  if (activeId === id) activate(tabs[Math.max(0, index - 1)].id);
  else {
    renderTabs();
    saveTabs();
  }
}

// 只放开本插件侧边栏里的框，只针对用户加的网站。规则在 embed.js 里。
async function syncEmbedRules() {
  const hosts = [...new Set(tabs.filter((t) => t.type === 'site').map((t) => new URL(t.url).hostname))];
  const old = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: old.map((r) => r.id),
    addRules: embedRules(hosts, chrome.runtime.id),
  });
}

$('add-tab').onclick = () => ($('add-menu').hidden = !$('add-menu').hidden);
for (const site of SITES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.add = site.id;
  b.textContent = `${site.name} 官网`;
  b.title = site.url;
  $('site-presets').append(b);
}
$('add-menu').onclick = async (e) => {
  const kind = e.target.closest('button[data-add]')?.dataset.add;
  if (!kind) return;
  $('add-menu').hidden = true;
  if (kind === 'api') return addTab(newApiTab());
  const site = SITES.find((x) => x.id === kind);
  await addTab({ id: newId(), type: 'site', title: site.name, url: site.url });
};
$('custom-site').onsubmit = async (e) => {
  e.preventDefault();
  let url;
  try {
    url = new URL(e.target.elements.url.value.trim());
  } catch {
    return status('网址格式不对，应该像 https://example.com', true);
  }
  if (url.protocol !== 'https:') return status('官网框只能打开 https:// 开头的网址', true);
  $('add-menu').hidden = true;
  e.target.reset();
  await addTab({ id: newId(), type: 'site', title: url.hostname.replace(/^www\./, ''), url: url.href });
};

// ---------- 发送、停止、新对话 ----------

function busy(on) {
  $('send').disabled = on;
  $('clear').disabled = on;
  $('stop').hidden = !on;
}

// 对话太长会超出存储和模型的上限：从最早的提问开始丢，直到够小
function trim(list, limit = 1_500_000) {
  let out = list.slice();
  while (JSON.stringify(out).length > limit) {
    const next = out.findIndex((m, i) => i > 1 && m.role === 'user');
    if (next < 0) break;
    out = [out[0], ...out.slice(next)];
  }
  return out;
}

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const s = active();
  const text = $('input').value.trim();
  if (!text || s.tab.type !== 'api' || s.abort || bridging) return;
  const settings = s.tab.settings;
  if (!settings.baseUrl || !settings.model) {
    settingsForm.hidden = false;
    show(s, '请先填好设置。', 'error');
    return;
  }
  $('input').value = '';
  show(s, text, 'user');
  s.messages.push({ role: 'user', content: text });
  s.abort = new AbortController();
  busy(true);
  const round = newRound(text);
  try {
    // 信任的源 = 这条消息发出时所在网页的源（再加卡片上点过“本站都信任”的）
    s.trusted.add(originOf((await activeTab()).url));
  } catch {
    // 取不到当前网页：没有起始信任源，信任档下每步都问
  }
  try {
    await runAgent({
      messages: s.messages,
      model: (m, signal) => callModel(settings, m, signal),
      runTool: (name, args) => runInRound(s, round, name, args),
      needsApproval: (name, args) => needsApprovalFor(s, round, name, args, s.abort.signal),
      approve: async (name, args) => {
        const ok = await approve(s, name, args, s.abort.signal);
        if (!ok) round.tight = true; // 拒绝一次，本轮退回每步问
        return ok;
      },
      onText: (t) => show(s, t),
      signal: s.abort.signal,
    });
  } catch (e) {
    show(s, e.name === 'AbortError' ? '已停止。' : e.message, e.name === 'AbortError' ? 'bot' : 'error');
  } finally {
    s.abort = null;
    if (active() === s) busy(false);
    s.committed = trim(s.messages);
    save(s);
  }
};

$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
};
$('stop').onclick = () => active()?.abort?.abort();
$('clear').onclick = () => {
  const s = active();
  s.messages = s.messages.slice(0, 1);
  s.committed = s.messages.slice();
  s.view = [];
  s.logLines = [];
  s.target = null;
  s.chatEl.replaceChildren();
  s.logEl.replaceChildren();
  save(s);
};
$('toggle-log').onclick = () => (active().logEl.hidden = !active().logEl.hidden);
$('toggle-settings').onclick = () => (settingsForm.hidden = !settingsForm.hidden);

// ---------- 官网框：只显示官网，让用户自己聊。插件不往里填字，也不读回复 ----------

function reloadSite(s) {
  const frame = s.pane.querySelector('iframe');
  frame.src = s.tab.url;
}
$('reload').onclick = () => reloadSite(active());

// 电脑版：官网按 DESKTOP_WIDTH 宽排版，再整体缩小到侧边栏的宽度。
// 小米 MiMo 在窄框里会弹“请切换至电脑端”（实测宽度 600 起就不弹）。
const DESKTOP_WIDTH = 1024;
function fitSite(s) {
  const frame = s.pane.querySelector('iframe');
  if (!s.tab.desktop) {
    frame.removeAttribute('style');
    return;
  }
  const k = Math.min(1, s.pane.clientWidth / DESKTOP_WIDTH) || 1;
  frame.style.cssText = `flex:none;width:${DESKTOP_WIDTH}px;height:${s.pane.clientHeight / k}px;transform:scale(${k});transform-origin:0 0`;
}
const fitter = new ResizeObserver(() => {
  for (const s of states.values()) if (s.tab.type === 'site' && !s.pane.hidden) fitSite(s);
});
fitter.observe($('panes'));
$('desktop').onclick = () => {
  const s = active();
  s.tab.desktop = !s.tab.desktop;
  $('desktop').setAttribute('aria-pressed', String(s.tab.desktop));
  fitSite(s);
  saveTabs();
  // 网站一般只在打开时看宽度，所以换完重新加载
  reloadSite(s);
};

// 登录：在普通标签页打开官网（密码只在普通标签页里输入）。
// 用户关掉那个标签页，或者回到侧边栏点一下，官网框就自动刷新，带上刚登录的账号。
let loginWait = null; // { stateId, tabId }
$('login').onclick = async () => {
  const s = active();
  const tab = await chrome.tabs.create({ url: s.tab.url, active: true });
  loginWait = { stateId: s.tab.id, tabId: tab.id };
  status('请在新打开的标签页里登录，登录完回到这里。');
};
function finishLogin() {
  if (!loginWait) return;
  const s = states.get(loginWait.stateId);
  loginWait = null;
  if (s) {
    reloadSite(s);
    status('已刷新。');
  }
}
chrome.tabs.onRemoved.addListener((tabId) => tabId === loginWait?.tabId && finishLogin());
window.addEventListener('focus', finishLogin);

// “复制本页”：当前网页的文字，按同样的规则打码（框里填的内容不复制，卡号遮掉）
$('copy-page').onclick = async () => {
  try {
    const tab = await activeTab();
    const page = await inject(tab.id, readPage);
    if (!page) throw new Error('页面保护没有加载，已停止复制');
    await navigator.clipboard.writeText(`${page.title}\n${page.url}\n\n${page.text}`);
    status('已复制本页文字。');
  } catch (e) {
    status(`复制失败：${e.message}`, true);
  }
};

// ---------- 设置（每个接口框各一份；连接密钥是共用的） ----------

const providerSelect = settingsForm.elements.provider;
for (const p of PROVIDERS) providerSelect.append(new Option(p.name, p.id));

function showHint() {
  const p = PROVIDERS.find((x) => x.id === providerSelect.value);
  $('provider-hint').textContent = p?.hint ?? '';
  return p;
}

function showPlanWarning() {
  const f = settingsForm.elements;
  $('plan-warning').hidden = !isMimoPlan({ baseUrl: f.baseUrl.value, apiKey: f.apiKey.value });
}

function fillSettings(settings = {}) {
  for (const key of API_FIELDS) settingsForm.elements[key].value = settings[key] ?? '';
  if (!providerSelect.value) providerSelect.value = 'custom';
  settingsForm.elements.bridgeToken.value = global.bridgeToken ?? '';
  settingsForm.elements.bridgePort.value = global.bridgePort ?? '';
  $('test-result').textContent = '';
  showHint();
  showPlanWarning();
}

providerSelect.onchange = () => {
  const p = showHint();
  $('test-result').textContent = '';
  if (p && p.id !== 'custom') {
    settingsForm.elements.baseUrl.value = p.baseUrl;
    settingsForm.elements.model.value = p.model;
  }
  showPlanWarning();
};
settingsForm.elements.baseUrl.oninput = showPlanWarning;
settingsForm.elements.apiKey.oninput = showPlanWarning;

$('test').onclick = async () => {
  const out = $('test-result');
  out.textContent = '测试中…';
  $('test').disabled = true;
  const result = await testConnection(Object.fromEntries(new FormData(settingsForm)));
  out.textContent = result.message;
  out.className = result.ok ? 'ok' : 'bad';
  $('test').disabled = false;
};

settingsForm.onsubmit = async (event) => {
  event.preventDefault();
  const s = active();
  const form = Object.fromEntries(new FormData(settingsForm));
  try {
    if (form.baseUrl) chatUrl(form.baseUrl);
  } catch (e) {
    show(s, e.message, 'error');
    return;
  }
  s.tab.settings = Object.fromEntries(API_FIELDS.map((k) => [k, form[k] ?? '']));
  s.tab.title = titleFor(s.tab.settings);
  global = { bridgeToken: form.bridgeToken, bridgePort: form.bridgePort };
  await chrome.storage.local.set({ settings: global });
  await saveTabs();
  renderTabs();
  settingsForm.hidden = true;
  show(s, '设置已保存。');
  connectBridge();
};

// ---------- 启动：读出保存的框；老版本的设置和记录搬进第一个接口框 ----------

const stored = await chrome.storage.local.get(['settings', 'tabs', 'activeTab', 'session', 'approveMode']);
mode = stored.approveMode === 'trust' ? 'trust' : 'normal';
showMode();

global = stored.settings || {};
if (Array.isArray(stored.tabs) && stored.tabs.length) {
  tabs = stored.tabs;
} else {
  const old = Object.fromEntries(API_FIELDS.map((k) => [k, global[k] ?? '']));
  if (!old.provider) old.provider = 'custom';
  const first = newApiTab(old);
  tabs = [first];
  const moved = { tabs };
  if (stored.session) moved[sessionKey(first.id)] = stored.session;
  global = { bridgeToken: global.bridgeToken, bridgePort: global.bridgePort };
  moved.settings = global;
  // 先写新的，再删旧的，中途出错也不会丢
  await chrome.storage.local.set(moved);
  await chrome.storage.local.remove('session');
}
await syncEmbedRules();
const sessions = await chrome.storage.local.get(tabs.filter((t) => t.type === 'api').map((t) => sessionKey(t.id)));
for (const tab of tabs) {
  const s = makeState(tab);
  if (tab.type === 'api') restore(s, sessions[sessionKey(tab.id)]);
}
activate(tabs.some((t) => t.id === stored.activeTab) ? stored.activeTab : tabs[0].id);
connectBridge();
