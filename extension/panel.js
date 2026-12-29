import { SYSTEM_PROMPT, NEEDS_APPROVAL, callModel, chatUrl, runAgent, testConnection } from './agent.js';
import { PROVIDERS } from './providers.js';
import { readPage, actOnPage } from './page.js';

const $ = (id) => document.getElementById(id);
const settingsForm = $('settings');
let settings = {};
let messages = [{ role: 'system', content: SYSTEM_PROMPT }];
let abort = null;
let target = null; // 最近一次 read_page 的标签页和网址
let labels = new Map();
let kinds = new Map(); // ref -> { kind, href }：点击会做什么，批准卡片上要写清楚
let bridging = false; // 正在替外部 AI 软件执行操作
let bridge = null; // 桥连接的 AbortController
let view = []; // 聊天区里每一条：{ text, kind, pending }
let logLines = []; // 操作记录
let committed = messages.slice(); // 上一次完整结束时的对话，关掉再开就恢复它

// 对话和记录存在本机，关掉侧边栏再打开还在
let saving = Promise.resolve();
function save() {
  const session = { messages: committed, view, logLines };
  saving = saving.then(() => chrome.storage.local.set({ session })).catch(() => {});
}

function render(entry) {
  const div = document.createElement('div');
  div.className = entry.kind;
  div.textContent = entry.text;
  $('chat').append(div);
  return div;
}

function show(text, kind = 'bot', pending = false) {
  const entry = { text, kind, pending };
  view.push(entry);
  const div = render(entry);
  div.scrollIntoView();
  save();
  return { div, entry };
}

function addLog(text) {
  const li = document.createElement('li');
  li.textContent = text;
  $('log').append(li);
}

function record(text) {
  const line = `${new Date().toLocaleTimeString()} ${text}`;
  logLines.push(line);
  addLog(line);
  save();
}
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
async function checkedTarget() {
  if (!target) throw new Error('请先 read_page');
  const tab = await activeTab();
  if (tab.id !== target.tabId || tab.url !== target.url) throw new Error('网页已经变了，请重新 read_page');
  return tab.id;
}

async function runTool(name, args) {
  if (name === 'read_page') {
    const tab = await activeTab();
    const page = await inject(tab.id, readPage);
    target = { tabId: tab.id, url: tab.url };
    labels = new Map(page.elements.map((e) => [e.ref, e.label || e.tag]));
    kinds = new Map(page.elements.map((e) => [e.ref, { kind: e.kind, href: e.href }]));
    record(`读取网页：${page.title}`);
    return page;
  }
  if (name === 'open_url') {
    const url = new URL(args.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只能打开 http/https 网址');
    const tab = await activeTab();
    await chrome.tabs.update(tab.id, { url: url.href });
    await waitForLoad(tab.id);
    target = null;
    record(`打开：${url.href}`);
    return { ok: true };
  }
  const actions = { click: 'click', type_text: 'type', scroll: 'scroll' };
  if (!actions[name]) throw new Error(`没有这个工具：${name}`);
  const tabId = name === 'scroll' ? (await activeTab()).id : await checkedTarget();
  const result = await inject(tabId, actOnPage, [actions[name], args.ref ?? null, args.text ?? args.direction ?? null, name === 'click' ? kinds.get(String(args.ref))?.href ?? '' : null]);
  record(`${describe(name, args)} → ${result.error || '完成'}`);
  await new Promise((r) => setTimeout(r, 800));
  return result;
}

async function waitForLoad(tabId) {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if ((await chrome.tabs.get(tabId)).status === 'complete') return;
  }
}

function describe(name, args) {
  if (name === 'click') {
    const { kind = '元素', href } = kinds.get(String(args.ref)) ?? {};
    const where = href ? `\n${kind === '链接' ? '链接目标' : '表单发往'}：${href}` : '';
    return `点击${kind}「${labels.get(String(args.ref)) ?? args.ref}」${where}`;
  }
  if (name === 'type_text') return `在「${labels.get(String(args.ref)) ?? args.ref}」输入：${args.text}`;
  if (name === 'open_url') return `打开网址：${args.url}`;
  return `滚动：${args.direction}`;
}

function approve(name, args, signal = abort.signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const { div: card, entry } = show(`要执行：${describe(name, args)}\n网页：${target?.url ?? '当前标签页'}\n`, 'bot', true);
    const done = (ok) => {
      signal.removeEventListener('abort', onAbort);
      card.querySelectorAll('button').forEach((b) => b.remove());
      card.append(ok ? '已允许' : '已拒绝');
      entry.text += ok ? '已允许' : '已拒绝';
      entry.pending = false;
      save();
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
    card.scrollIntoView();
  });
}

function busy(on) {
  $('send').disabled = on;
  $('clear').disabled = on;
  $('stop').hidden = !on;
}

// 执行外部 AI 软件经由桥发来的一个请求
async function serve({ name, args }) {
  if (abort) return { error: '插件里的对话正在进行，请稍后再试' };
  bridging = true;
  try {
    // 超时短于桥的 120 秒，避免对方放弃之后才执行
    if (NEEDS_APPROVAL.has(name) && !(await approve(name, args, AbortSignal.timeout(100_000)))) {
      return { error: '用户拒绝了这个操作' };
    }
    return await runTool(name, args);
  } catch (e) {
    return { error: e.message };
  } finally {
    bridging = false;
  }
}

async function connectBridge() {
  bridge?.abort();
  const mine = (bridge = new AbortController());
  if (!settings.bridgeToken) return;
  const base = `http://127.0.0.1:${Number(settings.bridgePort) || 8765}`;
  const headers = { Authorization: `Bearer ${settings.bridgeToken}` };
  while (!mine.signal.aborted) {
    try {
      const res = await fetch(`${base}/next`, { headers, signal: mine.signal });
      if (res.status === 401) return show('连接密钥不对。', 'error');
      if (res.status !== 200) continue;
      const request = await res.json();
      const result = await serve(request);
      await fetch(`${base}/result`, { method: 'POST', headers, body: JSON.stringify({ id: request.id, result }) });
    } catch {
      // 桥没启动，稍后重试
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const text = $('input').value.trim();
  if (!text || abort || bridging) return;
  if (!settings.baseUrl || !settings.model) {
    settingsForm.hidden = false;
    show('请先填好设置。', 'error');
    return;
  }
  $('input').value = '';
  show(text, 'user');
  messages.push({ role: 'user', content: text });
  abort = new AbortController();
  busy(true);
  try {
    await runAgent({
      messages,
      model: (m, signal) => callModel(settings, m, signal),
      runTool,
      approve,
      onText: (t) => show(t),
      signal: abort.signal,
    });
  } catch (e) {
    show(e.name === 'AbortError' ? '已停止。' : e.message, e.name === 'AbortError' ? 'bot' : 'error');
  } finally {
    abort = null;
    busy(false);
    committed = trim(messages);
    save();
  }
};

$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
};
$('stop').onclick = () => abort?.abort();
$('clear').onclick = () => {
  messages = messages.slice(0, 1);
  committed = messages.slice();
  view = [];
  logLines = [];
  target = null;
  $('chat').replaceChildren();
  $('log').replaceChildren();
  save();
};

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
$('toggle-log').onclick = () => ($('log').hidden = !$('log').hidden);
$('toggle-settings').onclick = () => (settingsForm.hidden = !settingsForm.hidden);

settingsForm.onsubmit = async (event) => {
  event.preventDefault();
  const next = Object.fromEntries(new FormData(settingsForm));
  try {
    if (next.baseUrl) chatUrl(next.baseUrl);
  } catch (e) {
    show(e.message, 'error');
    return;
  }
  settings = next;
  await chrome.storage.local.set({ settings });
  settingsForm.hidden = true;
  show('设置已保存。');
  connectBridge();
};

// 服务商下拉：选了就自动填地址和推荐模型（自定义不动）
const providerSelect = settingsForm.elements.provider;
for (const p of PROVIDERS) providerSelect.append(new Option(p.name, p.id));

function showHint() {
  const p = PROVIDERS.find((x) => x.id === providerSelect.value);
  $('provider-hint').textContent = p?.hint ?? '';
  return p;
}

providerSelect.onchange = () => {
  const p = showHint();
  if (!p || p.id === 'custom') return;
  settingsForm.elements.baseUrl.value = p.baseUrl;
  settingsForm.elements.model.value = p.model;
  $('test-result').textContent = '';
};

$('test').onclick = async () => {
  const out = $('test-result');
  out.textContent = '测试中…';
  $('test').disabled = true;
  const result = await testConnection(Object.fromEntries(new FormData(settingsForm)));
  out.textContent = result.message;
  out.className = result.ok ? 'ok' : 'bad';
  $('test').disabled = false;
};

settings = (await chrome.storage.local.get('settings')).settings || {};
for (const [key, value] of Object.entries(settings)) if (settingsForm.elements[key]) settingsForm.elements[key].value = value;
if (!providerSelect.value) providerSelect.value = 'custom';
showHint();
settingsForm.hidden = Boolean(settings.baseUrl || settings.bridgeToken);

// 恢复上次的对话。没点完的“允许/拒绝”卡片已经作废，标出来
const saved = (await chrome.storage.local.get('session')).session;
if (saved?.messages?.[0]?.role === 'system') {
  messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...saved.messages.slice(1)];
  committed = messages.slice();
  view = saved.view || [];
  logLines = saved.logLines || [];
  for (const entry of view) {
    if (entry.pending) {
      entry.text += '（侧边栏关闭了，这个请求已作废）';
      entry.pending = false;
    }
    render(entry);
  }
  logLines.forEach(addLog);
  $('chat').lastElementChild?.scrollIntoView();
}
connectBridge();
