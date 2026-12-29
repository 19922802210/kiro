import { SYSTEM_PROMPT, NEEDS_APPROVAL, callModel, chatUrl, runAgent, testConnection } from './agent.js';
import { PROVIDERS, SITES, isMimoPlan } from './providers.js';
import { readPage, actOnPage } from './page.js';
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
  const s = { tab, pane, abort: null, target: null, labels: new Map(), kinds: new Map() };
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

async function inject(tabId, func, args = []) {
  // 先装银行卡保护（在扩展自己的隔离环境里，网页脚本改不到），再跑真正的读/写
  await chrome.scripting.executeScript({ target: { tabId }, files: ['guard.js'] });
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return result;
}

// 批准时看到的网页，必须就是执行时的网页
async function checkedTarget(s) {
  if (!s.target) throw new Error('请先 read_page');
  const tab = await activeTab();
  if (tab.id !== s.target.tabId || tab.url !== s.target.url) throw new Error('网页已经变了，请重新 read_page');
  return tab.id;
}

async function runTool(s, name, args) {
  if (name === 'read_page') {
    const tab = await activeTab();
    const page = await inject(tab.id, readPage);
    s.target = { tabId: tab.id, url: tab.url };
    s.labels = new Map(page.elements.map((e) => [e.ref, e.label || e.tag]));
    s.kinds = new Map(page.elements.map((e) => [e.ref, { kind: e.kind, href: e.href }]));
    record(s, `读取网页：${page.title}`);
    return page;
  }
  if (name === 'open_url') {
    const url = new URL(args.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只能打开 http/https 网址');
    const tab = await activeTab();
    await chrome.tabs.update(tab.id, { url: url.href });
    await waitForLoad(tab.id);
    s.target = null;
    record(s, `打开：${url.href}`);
    return { ok: true };
  }
  const actions = { click: 'click', type_text: 'type', scroll: 'scroll' };
  if (!actions[name]) throw new Error(`没有这个工具：${name}`);
  const tabId = name === 'scroll' ? (await activeTab()).id : await checkedTarget(s);
  const expectHref = name === 'click' ? s.kinds.get(String(args.ref))?.href ?? '' : null;
  const result = await inject(tabId, actOnPage, [actions[name], args.ref ?? null, args.text ?? args.direction ?? null, expectHref]);
  record(s, `${describe(s, name, args)} → ${result.error || '完成'}`);
  await sleep(800);
  return result;
}

async function waitForLoad(tabId) {
  for (let i = 0; i < 50; i++) {
    await sleep(300);
    if ((await chrome.tabs.get(tabId)).status === 'complete') return;
  }
}

function describe(s, name, args) {
  if (name === 'click') {
    const { kind = '元素', href } = s.kinds.get(String(args.ref)) ?? {};
    const where = href ? `\n${kind === '链接' ? '链接目标' : '表单发往'}：${href}` : '';
    return `点击${kind}「${s.labels.get(String(args.ref)) ?? args.ref}」${where}`;
  }
  if (name === 'type_text') return `在「${s.labels.get(String(args.ref)) ?? args.ref}」输入：${args.text}`;
  if (name === 'open_url') return `打开网址：${args.url}`;
  return `滚动：${args.direction}`;
}

function approve(s, name, args, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const { div: card, entry } = show(s, `要执行：${describe(s, name, args)}\n网页：${s.target?.url ?? '当前标签页'}\n`, 'bot', true);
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
  try {
    await runAgent({
      messages: s.messages,
      model: (m, signal) => callModel(settings, m, signal),
      runTool: (name, args) => runTool(s, name, args),
      approve: (name, args) => approve(s, name, args, s.abort.signal),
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

const stored = await chrome.storage.local.get(['settings', 'tabs', 'activeTab', 'session']);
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
