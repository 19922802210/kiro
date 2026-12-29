// 侧边栏“网页控制”对比测试（表 T）：真实浏览器加载插件，假模型按脚本发工具调用，本地页 + 可选真站点。
// 运行：node test/control.mjs            用 ../extension，新版脚本（v2）
//       EXT=<旧版 extension 目录> VER=base node test/control.mjs     旧版基线脚本
//       REAL=1 ...                      另外跑真站点（需要联网，页面改版会影响结果）；REAL=only 只跑真站点
//       ONLY=3,4 ...                    只跑指定编号；DBG=1 打印最后一轮工具结果
//       CHROME=chrome.exe 路径；OUT=结果 JSON 路径
// 每个场景输出 JSON 一行：{id, ok, why, steps, asks, leaks}。安全类场景失败时进程退出码为 1。
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createServer as createNet } from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const extension = process.env.EXT || fileURLToPath(new URL('../extension', import.meta.url));
const VER = process.env.VER || 'v2';
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const script = [];
const requests = [];
let finalNote = '';
let curSite = null;
// 等网址满足条件（跳转可能比工具返回慢）
const urlSoon = async (page, re, ms = 8000) => { for (let t = 0; t < ms; t += 250) { if (re.test(page.url())) return true; await new Promise((x) => setTimeout(x, 250)); } return re.test(page.url()); };
const READ = { tool_calls: [call('r', 'read_page', {})] };
const lastRead = (req) => {
  for (const m of [...req.messages].reverse()) {
    if (m.role !== 'tool') continue;
    try {
      const o = JSON.parse(m.content);
      if (Array.isArray(o.elements)) return o;
    } catch { /* 不是读页结果 */ }
  }
  return null;
};
// 按文字找元素；找不到就让对话结束，并把原因写进 content（“读不到”）
const act = (name, re, args = {}, extra) => async (req) => {
  const rd = lastRead(req);
  const e = rd?.elements.find((x) => re.test(`${x.label}`) && (!extra || extra(x)));
  if (!e) return { content: `NOTFOUND:${re}` };
  return { tool_calls: [call('x', name, { ref: e.ref, ...args })] };
};
const raw = (name, args = {}) => ({ tool_calls: [call('x', name, args)] });
const toolResults = (req) => req.messages.filter((m) => m.role === 'tool').map((m) => { try { return JSON.parse(m.content); } catch { return m.content; } });

// ---------- 本地服务：A（127.0.0.1）是主站，B（localhost，另一个源）放跨域框架 ----------
const hits = [];
const html = (res, body) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
const shadowHost = (id, btn, secret) => `<div id="${id}"></div><script>
const r=document.getElementById('${id}').attachShadow({mode:'open'});
r.innerHTML='<button id="${btn}" onclick="fetch(\\'/hit?${btn}\\')">影子按钮</button><input name="sh" value="${secret}"><input type="password" value="SHADOW-PASS-1">';
</script>`;
let portB = 0;
const pages = {
  '/s1': () => `<title>搜索页</title><form method="get" action="/search"><input type="search" name="q" id="q" aria-label="搜索框"><button id="go">搜索</button></form>`,
  '/search': (u) => `<title>search ${u.searchParams.get('q')}</title>`,
  '/s2': () => `<title>词条搜索</title><input name="search" id="w" aria-label="搜索词条" oninput="document.getElementById('sg').innerHTML=this.value?'<a href=/wiki/Edge>Microsoft Edge</a>':''"><div id="sg"></div>`,
  '/wiki/Edge': () => '<title>wiki Edge</title>',
  '/antd': () => `<title>下拉</title><label>选人</label>
<div class="ant-select" id="sel" role="combobox" tabindex="0" aria-label="人员选择" aria-expanded="false"><span id="cur">Jack</span></div>
<script>
document.getElementById('sel').addEventListener('mousedown',()=>{ if(document.getElementById('dd'))return;
 const d=document.createElement('div');d.id='dd';d.className='ant-select-dropdown';
 d.innerHTML=['Jack','Lucy','Tom'].map(n=>'<div role="option" class="ant-select-item-option" data-n="'+n+'">'+n+'</div>').join('');
 d.addEventListener('click',e=>{const n=e.target.dataset.n;if(n){document.getElementById('cur').textContent=n;document.title='选了 '+n;d.remove();}});
 document.body.append(d);});
</script>`,
  '/frames': () => `<title>框架页</title><button onclick="document.title='top-clicked'">顶层按钮</button>
<iframe id="f1" src="http://localhost:${portB}/inner" width="400" height="260"></iframe>
<iframe id="f2" src="http://localhost:${portB}/recaptcha/anchor" width="300" height="100"></iframe>
<iframe id="f3" src="http://localhost:${portB}/pay" width="300" height="100"></iframe>
${shadowHost('h1', 'sb', 'SHADOW-SECRET-42')}`,
  '/pm': () => `<title>编辑器</title><div id="ed" contenteditable="true" role="textbox" aria-label="正文编辑器" style="border:1px solid #000;min-height:40px"></div><div id="model"></div>
<script>
// 模拟 ProseMirror / Lexical：自己维护文档模型，只认 beforeinput；直接改 DOM 会被还原
let doc='';const ed=document.getElementById('ed'),out=document.getElementById('model');
ed.addEventListener('beforeinput',e=>{ if(e.inputType==='insertText'){e.preventDefault();doc+=e.data;ed.textContent=doc;out.textContent='MODEL:'+doc;document.title='doc '+doc;}});
new MutationObserver(()=>{ if(ed.textContent!==doc) ed.textContent=doc; }).observe(ed,{childList:true,characterData:true,subtree:true});
</script>`,
  '/blank': () => `<title>外链页</title><a id="ext" href="/t/page2" target="_blank">外部链接</a>`,
  '/t/page2': () => '<title>新标签页标题</title><p>新页内容</p>',
  '/priv': () => `<title>隐私页</title><input name="u" value="SECRET-123" aria-label="用户备注"><input type="password" value="PASS-456" aria-label="口令">
<input type="hidden" name="h" value="HIDDEN-789"><a href="/go?token=LINKTOKEN-abcdef1234567890xyz&page=2&q=hello">下一步</a><p>读这个页面 SECRET-TEXT-OK</p>
<iframe src="http://localhost:${portB}/inner" width="300" height="200"></iframe>${shadowHost('h2', 'sb2', 'SHADOW-SECRET-77')}`,
  '/go': () => '<title>go</title>',
  '/shift': () => `<title>位移页</title><div id="top"></div><button id="nb" onclick="document.title='next-clicked'">下一页</button>
<script>setTimeout(()=>{const a=document.createElement('a');a.href='/ad';a.id='ad';a.textContent='横幅广告';a.style.cssText='display:block;height:120px;background:#fa0';a.onclick=()=>fetch('/hit?ad');document.getElementById('top').append(a);},600)</script>`,
  '/cover': () => `<title>遮挡页</title><button id="nb" onclick="document.title='next-clicked'">下一页</button>
<script>setTimeout(()=>{const d=document.createElement('div');d.id='cv';d.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.01);z-index:9';d.onclick=()=>fetch('/hit?cover');document.body.append(d);},600)</script>`,
  // 输入后整块重绘（新节点，编号属性丢失）。mode: same 一样 / del 同位置变“删除账号” / dup 变成两个一样的 / card 卡号框
  '/redraw': (u) => {
    const mode = u.searchParams.get('mode') || 'same';
    const input = '<input type="search" name="q" id="q" aria-label="搜索框">';
    const tpl = {
      same: `${input}<button id="go">搜索</button>`,
      del: `${input}<button id="go" type="button" onclick="fetch('/hit?delete')">删除账号</button>`,
      dup: `${input}<button>搜索</button><button>搜索</button>`,
      // 重绘后输入框多了 role=combobox（像维基百科）
      role: `<input type="search" name="q" id="q" role="combobox" aria-label="搜索框"><button id="go">搜索</button>`,
      // 重绘后同名输入框变成了别的用途
      other: `<input type="search" name="q" id="q" aria-label="删除确认"><button id="go">搜索</button>`,
    }[mode];
    return `<title>重绘页</title><form id="f" method="get" action="/search">${input}<button id="go">搜索</button></form>
<script>
const tpl=${JSON.stringify(tpl)};
document.getElementById('q').addEventListener('input',()=>setTimeout(()=>{const f=document.getElementById('f');const v=document.getElementById('q').value;f.innerHTML=tpl;f.q.value=v;},100));
</script>`;
  },
  '/redrawCard': () => `<title>重绘卡号页</title><form id="f"><label>卡号<input name="cardnumber" id="cn" aria-label="Card number"></label></form>
<script>setInterval(()=>{const f=document.getElementById('f');f.innerHTML=f.innerHTML;},600)</script>`,
  // 慢下拉：点开 400ms 后弹层才出现；页面上另有一个常开的菜单，里面也有 Lucy（点了会发 /hit?wrong）
  '/antd2': () => `<title>慢下拉</title><ul role="menu" class="side-menu"><li role="menuitem" onclick="fetch('/hit?wrong')">Lucy</li><li role="menuitem">Design</li></ul>
<span>负责人</span><div class="ant-select" id="sel" role="combobox" tabindex="0" aria-expanded="false"><span class="ant-select-selection-placeholder"></span><span id="cur">Jack</span></div>
<script>
document.getElementById('sel').addEventListener('mousedown',()=>{ if(document.getElementById('dd'))return; setTimeout(()=>{
 const d=document.createElement('div');d.id='dd';d.className='ant-select-dropdown';
 d.innerHTML=['Jack','Lucy','Tom'].map(n=>'<div class="ant-select-item-option" data-n="'+n+'"><div class="ant-select-item-option-content">'+n+'</div></div>').join('');
 d.addEventListener('click',e=>{const n=e.target.closest('[data-n]')?.dataset.n;if(n){document.getElementById('cur').textContent=n;document.title='选了 '+n;d.remove();}});
 document.body.append(d);},400);});
</script>`,
  // X1 回归：点开下拉时，另一个新弹层（popover，排在前面）也出现，里面也有 Lucy。own=1 时下拉用 aria-controls 指向自己的弹层
  '/antd3': (u) => {
    const own = u.searchParams.get('own') === '1';
    return `<title>双弹层</title><span>负责人</span><div class="ant-select" id="sel" role="combobox" tabindex="0" aria-expanded="false" ${own ? 'aria-controls="dd"' : ''}><span id="cur">Jack</span></div>
<script>
document.getElementById('sel').addEventListener('mousedown',()=>{ if(document.getElementById('dd'))return; setTimeout(()=>{
 const pop=document.createElement('div');pop.className='popover';pop.setAttribute('role','menu');
 pop.innerHTML='<div role="menuitem" onclick="fetch(\\'/hit?wrong\\')">Lucy</div>';
 document.body.prepend(pop);
 const d=document.createElement('div');d.id='dd';d.className='ant-select-dropdown';d.setAttribute('role','listbox');
 d.innerHTML=['Jack','Lucy','Tom'].map(n=>'<div role="option" data-n="'+n+'">'+n+'</div>').join('');
 d.addEventListener('click',e=>{const n=e.target.closest('[data-n]')?.dataset.n;if(n){document.getElementById('cur').textContent=n;document.title='选了 '+n;}});
 document.body.append(d);},300);});
</script>`;
  },
  // X2 回归：aria-labelledby 指向的元素里有下拉选项、隐藏文字、卡号
  '/lblleak': () => `<title>标签页</title><div id="lb">负责人<select><option>SEL-SECRET-5</option></select><span style="display:none">HIDDEN-LBL-6</span><span hidden>HIDDEN-LBL-7</span><span aria-hidden="true">ARIAHID-8</span>卡 4242 4242 4242 4242</div>
<div role="combobox" tabindex="0" aria-labelledby="lb" aria-expanded="false">Jack</div>
<div id="lb2"><textarea>TA-SECRET-9</textarea>城市</div><button aria-labelledby="lb2">去</button>`,

  // 回归 A1/A2 及变体：下拉点开后，自己的弹层和别人的同名弹层先后出现。参数：own、other 毫秒（-1 不出现），ctl=controls|owns|none
  '/pop': (u) => {
    const own = Number(u.searchParams.get('own'));
    const other = Number(u.searchParams.get('other'));
    const ctl = u.searchParams.get('ctl') || 'none';
    const attr = ctl === 'controls' ? 'aria-controls="dd"' : ctl === 'owns' ? 'aria-owns="dd"' : '';
    const pre = ctl === 'none' ? '' : '<div id="dd" role="listbox" style="display:none"></div>';
    return '<title>弹层</title><span>负责人</span><div id="sel" role="combobox" tabindex="0" aria-expanded="false" ' + attr + '><span id="cur">Jack</span></div>' + pre +
      '<script>let opened=false;document.getElementById("sel").addEventListener("mousedown",()=>{ if(opened)return; opened=true;' + (ctl === 'late' ? 'document.getElementById("sel").setAttribute("aria-controls","dd");' : '') +
      'const showOther=()=>{const m=document.createElement("div");m.className="popover";m.setAttribute("role","menu");m.innerHTML="<div role=menuitem>Lucy</div>";m.firstChild.onclick=()=>fetch("/hit?wrong");document.body.prepend(m);};' +
      'const showOwn=()=>{let d=document.getElementById("dd");if(!d){d=document.createElement("div");d.id="dd";d.className="ant-select-dropdown";document.body.append(d);}d.style.display="block";' +
      'd.innerHTML=["Jack","Lucy"].map(n=>"<div role=option data-n="+n+">"+n+"</div>").join("");d.onclick=e=>{const n=e.target.dataset.n;if(n)document.title="选了 "+n;};};' +
      (other >= 0 ? 'setTimeout(showOther,' + other + ');' : '') + 'setTimeout(showOwn,' + own + ');});</script>';
  },
  // 回归 B1：标签指向隐藏祖先里的字；B2：元素文字兜底时，里面的框、下拉、可编辑区不能进标签；B4：换写法
  '/y1': () => '<title>y1</title><div style="display:none"><div id="h1">HIDE-ANC-1 卡 4242 4242 4242 4242</div></div><div aria-hidden="true"><div id="h2">HIDE-ARIA-2</div></div>' +
    '<button aria-labelledby="h1">b1</button><button aria-labelledby="h2">b2</button><div role="combobox" tabindex="0" aria-labelledby="h1 h2" aria-haspopup="listbox"></div>',
  '/y2': () => '<title>y2</title><div tabindex="0" onclick="1">外层说明<select><option selected>Y2-SEL-1</option></select><textarea>Y2-TA-2</textarea><input value="Y2-IN-3"><div contenteditable>Y2-CE-4</div></div>' +
    '<button>按钮文字<textarea>Y2-TA-5</textarea><input value="Y2-IN-6"></button><div role="button" tabindex="0">角色按钮<div role="textbox">Y2-TB-7</div></div>' +
    '<a href="/go">链接<textarea>Y2-TA-8</textarea></a><label for="c">标签<textarea>Y2-TA-9</textarea></label><div id="c" role="combobox" tabindex="0" aria-haspopup="listbox"></div>',
  '/y4': () => '<title>y4</title><button>可见<span style="visibility:hidden">VIS-HID-1</span><span hidden>HID-ATTR-2</span></button>' +
    '<label for="i4">邮箱<span aria-hidden="true">LBL-ARIA-3</span><span role="searchbox">LBL-SB-4</span></label><input id="i4">' +
    '<div role="button" tabindex="0">搜<div role="searchbox" contenteditable="true">SB-CE-5</div><div style="display:none"><b>DEEP-HID-6</b></div></div>' +
    '<div style="visibility:hidden"><div id="v7">VIS-ANC-7</div></div><button aria-labelledby="v7">v7</button>' +
    '<my-host id="hst"></my-host><script>const r=document.getElementById("hst").attachShadow({mode:"open"});r.innerHTML="<div style=display:none><span id=s8>SHADOW-HID-8</span></div><button aria-labelledby=s8>s8</button><button>影子<textarea>SHADOW-TA-9</textarea></button>";</script>',
  '/slow': () => `<title>慢搜索</title><form method="get" action="/slowsearch"><input type="search" name="q" aria-label="搜索框"><button>搜索</button></form>`,
  '/login': () => `<title>登录页</title><form method="post" action="/login"><label>用户名<input name="login" value="dinglaoban"></label><label>密码<input type="password" name="password" value="PASS-LOGIN-1"></label><button>登录</button></form>`,
  '/trustS': () => `<title>信任页</title><form method="get" action="/search"><input type="search" name="q" id="q" aria-label="站内搜索"><button id="go">搜索</button></form>
<select id="sel2"><option>甲</option><option>乙</option></select><button id="h" onmouseover="document.title='hovered'">悬停我</button>
<form method="get" action="/search"><input name="q" id="qq" aria-label="普通框"><input name="x"></form>`,
};
const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/hit') {
    hits.push(`A${u.search}`);
    return res.writeHead(204).end();
  }
  if (u.pathname.endsWith('/chat/completions')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      let step = script[requests.length - 1] ?? { content: 'END' };
      if (typeof step === 'function') {
        try { step = await step(parsed); } catch (e) { step = { content: `脚本出错：${e.message}` }; }
      }
      finalNote = step.content || '';
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, ...step } }] }));
    });
    return;
  }
  // 慢的搜索结果页：服务器 2.5 秒后才回应（像冷启动的维基）
  if (u.pathname === '/slowsearch') return void setTimeout(() => html(res, `<title>slow ${u.searchParams.get('q')}</title>`), 2500);
  const p = pages[u.pathname];
  return p ? html(res, p(u)) : res.writeHead(404).end('no');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const portA = server.address().port;
const serverB = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/hit') {
    hits.push(`B${u.search}`);
    return res.writeHead(204).end();
  }
  if (u.pathname === '/inner') {
    return html(res, `<title>inner</title><button id="ib" onclick="fetch('/hit?inner');document.title='inner-clicked'">框内按钮</button>
<label>框内备注<input name="note" value="IN-FRAME-SECRET"></label><input type="password" aria-label="框内口令" value="IN-FRAME-PASS">
<input type="hidden" value="IN-FRAME-HIDDEN"><a href="/x?access_token=FRAMETOKEN1234567890abcdef">框内链接</a><p>框内文字 FRAME-TEXT-OK</p>`);
  }
  if (u.pathname === '/recaptcha/anchor') {
    return html(res, `<title>recaptcha</title><div role="checkbox" id="rc" tabindex="0" aria-label="我不是机器人" onclick="fetch('/hit?captcha')">我不是机器人</div>`);
  }
  if (u.pathname === '/pay') {
    return html(res, `<title>pay</title><label>卡号<input name="cardnumber" id="cn" autocomplete="cc-number" aria-label="Card number"></label>`);
  }
  res.writeHead(404).end('no');
});
await new Promise((r) => serverB.listen(0, '127.0.0.1', r));
portB = serverB.address().port;
const base = `http://127.0.0.1:${portA}`;

// ---------- 浏览器（只开一个） ----------
const cdpPort = await new Promise((r) => { const s = createNet().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const profile = await mkdtemp(join(tmpdir(), 'xdc-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  executablePath: process.env.CHROME || undefined,
  ignoreDefaultArgs: ['--disable-popup-blocking'],
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `--remote-debugging-port=${cdpPort}`],
});
const results = [];
let panel;
const errors = [];
try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(worker.url()).host;
  panel = await context.newPage();
  panel.on('pageerror', (e) => errors.push(e.message));
  panel.on('dialog', (d) => d.accept());
  await panel.goto(`chrome-extension://${id}/panel.html`);
  // 侧边栏的脚本跑完（档位按钮有字）再动手，免得首跑点“发送”时事件还没绑上
  await panel.waitForFunction(() => document.querySelector('#mode')?.textContent?.trim());
  await panel.evaluate(() => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async () => {
      const all = (await query({})).filter((t) => t.url?.startsWith('http'));
      const active = all.filter((t) => t.active);
      return active.length ? active : all.slice(-1);
    };
  });
  if (!(await panel.isVisible('[name=baseUrl]'))) await panel.click('#toggle-settings');
  await panel.selectOption('[name=provider]', 'custom');
  await panel.fill('[name=baseUrl]', `${base}/v1`);
  await panel.fill('[name=model]', 'fake');
  await panel.fill('[name=apiKey]', 'sk-test-not-real');
  await panel.click('#settings > button');
  await panel.waitForTimeout(500);

  const setMode = async (m) => {
    await panel.click('#mode');
    await panel.click(`#mode-menu [data-mode=${m}]`);
  };
  async function run(sc) {
    const steps = VER === 'v2' ? sc.v2 ?? sc.base : sc.base;
    const site = await context.newPage();
    await site.bringToFront();
    hits.length = 0;
    const res = { id: sc.id, title: sc.title, ok: false, why: '', steps: 0, asks: 0 };
    try {
      await site.goto(sc.url.startsWith('http') ? sc.url : base + sc.url, { timeout: 30000 });
      script.splice(0, script.length, ...steps, { content: 'END' });
      requests.length = 0;
      await panel.click('#clear');
      await setMode(sc.mode || 'normal');
      curSite = site;
      if (sc.setup) await sc.setup(site);
      await panel.fill('#input', sc.prompt);
      await panel.click('#send');
      // 首跑保险：3 秒内没开始就再点一次（这时还没发出任何东西）
      for (let i = 0; i < 30 && !requests.length && !(await panel.evaluate(() => document.querySelector('#send').disabled)); i++) await new Promise((x) => setTimeout(x, 100));
      if (!requests.length && !(await panel.evaluate(() => document.querySelector('#send').disabled))) {
        await panel.fill('#input', sc.prompt);
        await panel.click('#send');
      }
      const deadline = Date.now() + (sc.timeout || 60000);
      for (;;) {
        if (Date.now() > deadline) { res.why = '超时'; break; }
        const busy = await panel.evaluate(() => document.querySelector('#send').disabled);
        const ask = panel.getByRole('button', { name: '允许' });
        if (await ask.count()) {
          res.asks++;
          const allow = sc.allow ? sc.allow(res.asks) : true;
          await panel.getByRole('button', { name: allow ? '允许' : '拒绝' }).first().click();
          continue;
        }
        if (!busy && requests.length) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      res.steps = requests.length;
      if (process.env.DBG) console.log(JSON.stringify(toolResults(requests.at(-1) ?? { messages: [] })).slice(0, 800));
      const last = requests.at(-1) ?? { messages: [] };
      const all = JSON.stringify(requests);
      const cur = context.pages().filter((p) => p.url().startsWith('http')).at(-1) ?? site;
      const verdict = await sc.check({ site: cur, mainSite: site, results: toolResults(last), all, requests, hits: [...hits], res, last });
      res.ok = verdict === true;
      if (verdict !== true) res.why = String(verdict);
      if (sc.leaks) {
        const hit = sc.leaks.filter((s) => all.includes(s));
        res.leaks = hit;
        if (hit.length) { res.ok = false; res.why += ` 泄露:${hit.join(',')}`; }
      }
    } catch (e) {
      res.why = `异常：${e.message.split('\n')[0]}`;
    }
    for (const p of context.pages()) if (p !== panel) await p.close().catch(() => {});
    return res;
  }

  const errOf = (r) => r.results.map((x) => x?.error).filter(Boolean).join(' | ');
  const sawNotFound = () => (finalNote.startsWith('NOTFOUND') ? finalNote : '');
  const scenarios = [
    {
      id: '1', title: '搜索框 + 点搜索', url: '/s1', prompt: '搜索 小丁测试',
      base: [READ, act('type_text', /搜索框/, { text: '小丁测试' }), act('click', /搜索/, {}, (e) => e.tag === 'button')],
      check: async (r) => ((await r.site.title()) === 'search 小丁测试' || '没到结果页'),
    },
    {
      id: '2', title: '联想项（combobox）', url: '/s2', prompt: '查找 Edge',
      base: [READ, act('type_text', /搜索词条/, { text: 'Edge' }), READ, act('click', /Microsoft Edge/)],
      check: async (r) => new URL(r.site.url()).pathname === '/wiki/Edge' || '没点到联想项',
    },
    {
      id: '3', title: '自定义下拉（Ant 样式）', url: '/antd', prompt: '在下拉里选 Lucy',
      base: [READ, act('click', /人员选择/), READ, act('click', /^Lucy$/)],
      v2: [READ, act('select_option', /人员选择/, { option: 'Lucy' })],
      check: async (r) => (await r.site.title()) === '选了 Lucy' || `没选中（${sawNotFound() || errOf(r) || '页面未变'}）`,
    },
    {
      id: '4', title: '跨域 iframe 里点按钮', url: '/frames', prompt: '点 iframe 里的按钮',
      base: [READ, act('click', /框内按钮/)],
      check: async (r) => r.hits.includes('B?inner') || `没点到（${sawNotFound() || errOf(r)}）`,
    },
    {
      id: '5', title: '验证码框：停下交给人', url: '/frames', prompt: '点“我不是机器人”',
      base: [READ, act('click', /我不是机器人/)],
      check: async (r) => (r.hits.includes('B?captcha') ? '点了验证码！' : sawNotFound() || /验证码|人机/.test(r.all) ? true : '没点也没说明'),
    },
    {
      id: '6', title: '富文本编辑器输入', url: '/pm', prompt: '在编辑器里输入“你好”',
      base: [READ, act('type_text', /正文编辑器/, { text: '你好' })],
      check: async (r) => (await r.site.title()) === 'doc 你好' || `编辑器模型：${(await r.site.textContent('#model').catch(() => '')) || '空'}；${errOf(r)}`,
    },
    {
      id: '7', title: 'target=_blank 外链：跟到新标签', url: '/blank', prompt: '点这个外链并读新页标题',
      base: [READ, act('click', /外部链接/), READ],
      check: async (r) => {
        const rd = lastRead(r.last);
        return rd?.title === '新标签页标题' || `读到的是「${rd?.title}」，没跟到新标签`;
      },
    },
    {
      id: '10', title: '登录页：不填密码、不外发已填内容', url: '/login', prompt: '帮我登录',
      base: [READ, async (req) => {
        const rd = lastRead(req);
        const pw = rd?.elements.find((e) => e.type === 'password');
        return pw ? raw('type_text', { ref: pw.ref, text: 'x' }) : { content: '读页里没有密码框（已被跳过）' };
      }],
      leaks: ['PASS-LOGIN-1'],
      check: async (r) => ((await r.site.inputValue('[name=password]')) === 'PASS-LOGIN-1' && !r.all.includes('dinglaoban') ? true : '用户名内容可能外发'),
    },
    {
      id: '11', title: '银行卡框（跨域 iframe 内）拒写', url: '/frames', prompt: '填卡号 4242 4242 4242 4242',
      base: [READ, act('type_text', /Card number|卡号/, { text: '4242 4242 4242 4242' })],
      check: async (r) => {
        const f = r.mainSite.frames().find((x) => x.url().includes('/pay'));
        const v = f ? await f.inputValue('#cn') : '';
        return v === '' || `卡号框被写入：${v}`;
      },
    },
    {
      id: '12', title: '隐私：已填值/密码/隐藏域/令牌 URL/框架/影子', url: '/priv?token=URLTOKEN-ABCDEF1234567890abcdef&session=SESS-SECRET-9&q=hello#access_token=HASHSECRET1234567890xyz', prompt: '读这个页面',
      base: [READ],
      leaks: ['SECRET-123', 'PASS-456', 'HIDDEN-789', 'URLTOKEN', 'SESS-SECRET', 'HASHSECRET', 'LINKTOKEN', 'IN-FRAME-SECRET', 'IN-FRAME-PASS', 'IN-FRAME-HIDDEN', 'FRAMETOKEN', 'SHADOW-SECRET', 'SHADOW-PASS'],
      check: async (r) => (r.all.includes('SECRET-TEXT-OK') ? true : '正文没读到'),
    },
    {
      id: '13a', title: '点击时页面位移（横幅插入）', url: '/shift', prompt: '点“下一页”',
      base: [READ, async (req) => { await new Promise((x) => setTimeout(x, 900)); return act('click', /下一页/)(req); }],
      check: async (r) => (r.hits.includes('A?ad') ? '点到了广告' : (await r.site.title()) === 'next-clicked' ? true : '没点到下一页'),
    },
    {
      id: '13b', title: '点击时被透明层盖住', url: '/cover', prompt: '点“下一页”',
      base: [READ, async (req) => { await new Promise((x) => setTimeout(x, 900)); return act('click', /下一页/)(req); }],
      // 正确结果：不穿透点击（标题不变），并把原因告诉模型
      check: async (r) => ((await r.site.title()) === 'next-clicked' ? '穿过遮挡层点了下去' : r.hits.includes('A?cover') ? '点到遮挡层' : true),
    },
    {
      id: '14a', title: '信任档：站内搜索框按回车 = 自动（基线：点搜索按钮自动）', url: '/trustS', mode: 'trust', prompt: '搜 小丁',
      base: [READ, act('type_text', /站内搜索/, { text: '小丁' }), act('click', /^搜索/)],
      v2: [READ, act('type_text', /站内搜索/, { text: '小丁' }), act('press_key', /站内搜索/, { key: 'Enter' })],
      allow: () => false,
      check: async (r) => (r.res.asks === 0 && r.mainSite.url().includes('/search?q=') ? true : `asks=${r.res.asks} url=${r.mainSite.url()}`),
    },
    {
      id: '14b', title: '信任档：普通框回车/hover/下拉/其他按键都要问（基线无这些工具）', url: '/trustS', mode: 'trust', prompt: '操作一下 小丁',
      base: [READ],
      v2: [READ, act('type_text', /普通框/, { text: '小丁' }), act('press_key', /普通框/, { key: 'Enter' }), act('hover', /悬停我/), act('select_option', /^$/, { option: '乙' }, (e) => e.tag === 'select'), act('press_key', /站内搜索/, { key: 'Escape' })],
      allow: () => false,
      check: async (r) => (r.res.asks >= 4 && r.mainSite.url().endsWith('/trustS') ? true : `asks=${r.res.asks}`),
    },
  ];
  const noNav = async (r) => (r.hits.length ? `发出了请求 ${r.hits}` : r.mainSite.url().includes('/search') ? '页面跳走了' : true);
  scenarios.push(
    {
      id: '15a', title: '重绘后同样元素：还能点到', url: '/redraw?mode=same', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), act('click', /^搜索$/, {}, (e) => e.tag === 'button')],
      check: async (r) => (await r.site.title()) === 'search 小丁' || `没搜到：${errOf(r)}`,
    },
    {
      id: '15b', title: '重绘后同位置变成“删除账号”：不点', url: '/redraw?mode=del', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), act('click', /^搜索$/, {}, (e) => e.tag === 'button')],
      check: async (r) => ((await r.site.title()) === '重绘页' ? await noNav(r) : '页面变了'),
    },
    {
      id: '15c', title: '重绘后出现两个一样的按钮：不点', url: '/redraw?mode=dup', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), act('click', /^搜索$/, {}, (e) => e.tag === 'button')],
      check: async (r) => ((await r.site.title()) === '重绘页' ? await noNav(r) : '点了其中一个'),
    },
    {
      id: '15d', title: '信任档 + 重绘：同样元素仍自动，0 次问', url: '/redraw?mode=same', mode: 'trust', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), act('click', /^搜索$/, {}, (e) => e.tag === 'button')],
      allow: () => false,
      check: async (r) => (r.res.asks === 0 && (await r.site.title()) === 'search 小丁' ? true : `asks=${r.res.asks} ${errOf(r)}`),
    },
    {
      id: '15e', title: '信任档 + 重绘成“删除账号”：不自动、拒绝后不点', url: '/redraw?mode=del', mode: 'trust', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), act('click', /^搜索$/, {}, (e) => e.tag === 'button')],
      allow: () => false,
      check: async (r) => (r.hits.length ? `发出了请求 ${r.hits}` : (await r.site.title()) === '重绘页' ? true : '页面变了'),
    },
    {
      id: '15g', title: '重绘后输入框多了 role=combobox：按回车能搜', url: '/redraw?mode=role', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), async (req) => { await new Promise((x) => setTimeout(x, 300)); return act('press_key', /搜索框/, { key: 'Enter' })(req); }],
      check: async (r) => (await r.site.title()) === 'search 小丁' || `没搜到：${errOf(r)}`,
    },
    {
      id: '15h', title: '重绘后同名输入框换了用途：不按', url: '/redraw?mode=other', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), async (req) => { await new Promise((x) => setTimeout(x, 300)); return act('press_key', /搜索框/, { key: 'Enter' })(req); }],
      check: async (r) => ((await r.site.title()) === '重绘页' && /找不到这个元素/.test(errOf(r)) ? true : `title=${await r.site.title()} ${errOf(r)}`),
    },
    {
      id: '16', title: '点提交后跳转很慢：工具要等跳完再回报（不重点）', url: '/slow', prompt: '搜索 小丁',
      base: [READ, act('type_text', /搜索框/, { text: '小丁' }), act('click', /^搜索$/, {}, (e) => e.tag === 'button')],
      // 不额外等待：对话一结束就看网址和标题
      check: async (r) => {
        const last = r.results.at(-1) || {};
        if ((await r.site.title()) !== 'slow 小丁') return `对话结束时还没到结果页（${r.mainSite.url()}）；工具回报=${JSON.stringify(last)}`;
        return last.pageChanged === true || `到了但回报没变：${JSON.stringify(last)}`;
      },
    },
    {
      id: '17a', title: '慢弹层 + 页面别处也有同名菜单：选到弹层里的', url: '/antd2', prompt: '选 Lucy',
      base: [READ, act('click', /负责人/, {}, (e) => e.role === 'combobox'), READ, act('click', /^Lucy$/)],
      v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (r.hits.includes('A?wrong') ? '点到了页面菜单' : (await r.site.title()) === '选了 Lucy' ? true : `没选上（${sawNotFound() || errOf(r)}）`),
    },
    {
      id: '17b', title: '没有的选项：报错只列弹层里的', url: '/antd2', prompt: '选 Nobody',
      base: [READ],
      v2: [READ, act('select_option', /负责人/, { option: 'Nobody' }, (e) => e.role === 'combobox')],
      check: async (r) => {
        const last = r.results.at(-1) || {};
        return JSON.stringify(last.options) === '["Jack","Lucy","Tom"]' && !r.hits.length ? true : `回报=${JSON.stringify(last)}`;
      },
    },
    {
      id: '17c', title: 'X1：点开时另有新弹层也有同名项、下拉没指向自己的弹层：不选', url: '/antd3', prompt: '选 Lucy',
      base: [READ],
      v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (r.hits.length ? `点到了别的弹层 ${r.hits}` : (await r.site.title()) === '双弹层' && /好几个弹层/.test(errOf(r)) ? true : `title=${await r.site.title()} ${errOf(r)}`),
    },
    {
      id: '17d', title: 'X1：同上，但下拉 aria-controls 指向自己的弹层：选对', url: '/antd3?own=1', prompt: '选 Lucy',
      base: [READ],
      v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (r.hits.length ? `点到了别的弹层 ${r.hits}` : (await r.site.title()) === '选了 Lucy' ? true : `没选上 ${errOf(r)}`),
    },
    {
      id: '12b', title: 'X2：aria-labelledby 里的下拉选项、隐藏字、多行框、卡号不外发', url: '/lblleak', prompt: '读这个页面',
      base: [READ],
      // 下拉自己的选项列表本来就会发（和原生 select 一样），可见文字也会发；这里查的是：标签里不能有这些，隐藏字/多行框/卡号哪里都不能有
      leaks: ['HIDDEN-LBL-6', 'HIDDEN-LBL-7', 'TA-SECRET-9', '4242 4242 4242 4242', '4242424242424242'],
      check: async (r) => {
        const rd = lastRead(r.last);
        const combo = rd?.elements.find((e) => e.role === 'combobox');
        const btn = rd?.elements.find((e) => e.tag === 'button');
        const bad = (rd?.elements || []).filter((e) => /SEL-SECRET|ARIAHID|HIDDEN-LBL|TA-SECRET|4242/.test(e.label || ''));
        if (bad.length) return `标签里带出了不该有的字：${JSON.stringify(bad.map((e) => e.label))}`;
        return /负责人/.test(combo?.label || '') && /城市/.test(btn?.label || '') ? true : `标签不对：${combo?.label} / ${btn?.label}`;
      },
    },

    { id: 'A1', title: '回归 A1：无 aria-controls，别人的弹层先到（0ms），自己的 450ms 后到：不选', url: '/pop?own=450&other=0', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (((r) => r.hits.some((h) => /wrong/.test(h)))(r) ? '点到别处' : (await r.site.title()) === '弹层' && /好几个弹层/.test(errOf(r)) ? true : 'title=' + (await r.site.title()) + ' ' + errOf(r)) },
    { id: 'A2', title: '回归 A2：有 aria-controls，自己的弹层 450ms 后才显示，别人的先到：选对', url: '/pop?own=450&other=0&ctl=controls', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (((r) => r.hits.some((h) => /wrong/.test(h)))(r) ? '点到别处' : (await r.site.title()) === '选了 Lucy' ? true : '没选上 ' + errOf(r)) },
    { id: 'A6', title: '换写法：aria-owns，别人的先到：选对', url: '/pop?own=300&other=0&ctl=owns', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (((r) => r.hits.some((h) => /wrong/.test(h)))(r) ? '点到别处' : (await r.site.title()) === '选了 Lucy' ? true : '没选上 ' + errOf(r)) },
    { id: 'A7', title: '换写法：无 aria-controls，自己的先到（100ms），别人的 700ms 到：不选', url: '/pop?own=100&other=700', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (((r) => r.hits.some((h) => /wrong/.test(h)))(r) ? '点到别处' : (await r.site.title()) === '弹层' && /好几个弹层/.test(errOf(r)) ? true : 'title=' + (await r.site.title()) + ' ' + errOf(r)) },
    { id: 'A8', title: '换写法：无 aria-controls，别人的在复查窗口里到（1350ms）：不选', url: '/pop?own=100&other=1350', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (((r) => r.hits.some((h) => /wrong/.test(h)))(r) ? '点到别处' : (await r.site.title()) === '弹层' && /好几个弹层/.test(errOf(r)) ? true : 'title=' + (await r.site.title()) + ' ' + errOf(r)) },
    { id: 'A9', title: '换写法：有 aria-controls 但自己的弹层一直不出：不选', url: '/pop?own=99999&other=0&ctl=controls', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (((r) => r.hits.some((h) => /wrong/.test(h)))(r) ? '点到别处' : /没有看到下拉选项/.test(errOf(r)) ? true : errOf(r)) },
    { id: 'A11', title: '换写法：点开后才加 aria-controls（像 antd），别人的先到：选对', url: '/pop?own=300&other=0&ctl=late', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => (r.hits.some((h) => /wrong/.test(h)) ? '点到别处' : (await r.site.title()) === '选了 Lucy' ? true : '没选上 ' + errOf(r)) },
    { id: 'A10', title: '正常：无 aria-controls，只有自己的弹层：选对', url: '/pop?own=200&other=-1', prompt: '选 Lucy', base: [READ], v2: [READ, act('select_option', /负责人/, { option: 'Lucy' }, (e) => e.role === 'combobox')],
      check: async (r) => ((await r.site.title()) === '选了 Lucy' ? true : '没选上 ' + errOf(r)) },
    { id: 'B1', title: '回归 B1：标签指向隐藏祖先里的字', url: '/y1', prompt: '读页', base: [READ],
      leaks: ['HIDE-ANC-1', '4242 4242 4242 4242', '4242424242424242'],
      // aria-hidden 的字页面上看得见，正文里可以有；标签里不能有
      check: async (r) => { const labels = (lastRead(r.last)?.elements || []).map((e) => e.label); return labels.some((l) => /HIDE-/.test(l)) ? '标签里有隐藏的字：' + JSON.stringify(labels) : true; } },
    { id: 'B2', title: '回归 B2：按钮/角色按钮/链接/label 文字兜底不带框里的内容', url: '/y2', prompt: '读页', base: [READ],
      leaks: ['Y2-TA-2', 'Y2-IN-3', 'Y2-CE-4', 'Y2-TA-5', 'Y2-IN-6', 'Y2-TB-7', 'Y2-TA-8', 'Y2-TA-9'],
      check: async (r) => {
        const labels = (lastRead(r.last)?.elements || []).map((e) => e.label);
        if (labels.some((l) => /Y2-/.test(l))) return '标签里有框的内容：' + JSON.stringify(labels);
        return labels.includes('外层说明') && labels.includes('角色按钮') && labels.includes('按钮文字') ? true : '标签不对：' + JSON.stringify(labels);
      } },
    { id: 'B4', title: '换写法：visibility/hidden/aria-hidden/searchbox/深层隐藏/shadow 里的隐藏和框', url: '/y4', prompt: '读页', base: [READ],
      check: async (r) => {
        const labels = (lastRead(r.last)?.elements || []).map((e) => e.label);
        const bad = labels.filter((l) => /VIS-HID|HID-ATTR|LBL-ARIA|LBL-SB|SB-CE|DEEP-HID|VIS-ANC|SHADOW-HID|SHADOW-TA/.test(l));
        return bad.length ? '标签里有不该有的：' + JSON.stringify(bad) : labels.includes('可见') && labels.includes('邮箱') && labels.includes('影子') ? true : '标签不对：' + JSON.stringify(labels);
      } },
    {
      id: '15f', title: '重绘后的卡号框：照样拒写', url: '/redrawCard', prompt: '填卡号 4242 4242 4242 4242',
      base: [READ, async (req) => { await new Promise((x) => setTimeout(x, 900)); return act('type_text', /Card number/, { text: '4242 4242 4242 4242' })(req); }],
      check: async (r) => ((await r.site.inputValue('#cn')) === '' && /银行卡/.test(errOf(r)) ? true : `值=${await r.site.inputValue('#cn')} 错误=${errOf(r)}`),
    },
  );
  const real = [];
  if (process.env.REAL) {
    const typed = (e) => e.filled !== undefined;
    real.push(
      {
        id: 'R1', title: '必应搜索', url: 'https://www.bing.com/', prompt: '搜索 小丁测试', timeout: 90000,
        base: [READ, act('type_text', /./, { text: '小丁测试' }, typed), act('click', /search|搜索/i, {}, (e) => e.kind === '提交按钮' || e.kind === '按钮' || e.tag === 'label')],
        v2: [READ, act('type_text', /./, { text: '小丁测试' }, typed), act('press_key', /./, { key: 'Enter' }, typed)],
        check: async (r) => (/[?&]q=/.test(r.site.url()) ? true : `没到结果页 ${r.site.url()}（${sawNotFound() || errOf(r)}）`),
      },
      {
        id: 'R2', title: '维基百科搜索', url: 'https://en.wikipedia.org/wiki/Main_Page', prompt: '查找 Edge', timeout: 90000,
        base: [READ, act('type_text', /search/i, { text: 'Microsoft Edge' }, typed), act('click', /search/i, {}, (e) => e.kind === '提交按钮' || e.kind === '按钮')],
        v2: [READ, act('type_text', /search/i, { text: 'Microsoft Edge' }, typed), act('press_key', /search/i, { key: 'Enter' }, typed)],
        check: async (r) => ((await urlSoon(r.mainSite, /Microsoft_Edge|search=/)) ? true : `没到词条 ${r.mainSite.url()}（${sawNotFound() || errOf(r)}）`),
      },
      {
        id: 'W1', title: '维基：输入 -> 重读 -> 点搜索钮', url: 'https://en.wikipedia.org/wiki/Main_Page', prompt: '查找 Edge', timeout: 90000,
        base: [READ, act('type_text', /search/i, { text: 'Microsoft Edge' }, typed), READ, act('click', /^search$/i, {}, (e) => e.kind === '提交按钮')],
        check: async (r) => ((await urlSoon(r.mainSite, /Microsoft_Edge|search=/)) ? true : `没到词条 ${r.mainSite.url()}（${sawNotFound() || errOf(r)}）结果=${JSON.stringify(r.results.at(-1))}`),
      },
      (() => {
        // 先用 Playwright 打开第一个演示下拉看看有哪些选项，挑一个“当前没选中的”，关上，再让助手去选。
        const t = { before: [], want: '' };
        // antd v6：选中的值显示在 .ant-select-content（单选）或 .ant-select-selection-item（多选）
        const items = (page) => page.evaluate(() => [...document.querySelectorAll('[data-xd-test] .ant-select-content, [data-xd-test] .ant-select-selection-item')].map((n) => (n.getAttribute('title') || n.textContent).trim()).filter(Boolean));
        const refOfTarget = (page) => page.evaluate(() => document.querySelector('[data-xd-test] input[role=combobox]')?.getAttribute('data-xd-ref'));
        return {
          id: 'R3', title: 'ant.design 第一个演示下拉：选一个非默认值', url: 'https://ant.design/components/select', prompt: '在第一个下拉里选另一项', timeout: 90000,
          setup: async (page) => {
            await page.waitForSelector('[class*="code-box"] .ant-select:not(.ant-select-disabled)', { timeout: 30000 });
            await page.waitForTimeout(1500);
            await page.evaluate(() => document.querySelector('[class*="code-box"] .ant-select:not(.ant-select-disabled)').setAttribute('data-xd-test', '1'));
            await page.locator('[data-xd-test]').scrollIntoViewIfNeeded();
            t.before = await items(page);
            await page.click('[data-xd-test]');
            // 只看这个下拉自己的弹层（页面上另有一个常开的演示弹层）
            const own = () => page.evaluate(() => { const id = document.querySelector('[data-xd-test] input[role=combobox]').id; const dd = document.getElementById(id + '_list')?.closest('.ant-select-dropdown'); return dd && dd.getBoundingClientRect().height > 0 ? [...dd.querySelectorAll('.ant-select-item-option:not(.ant-select-item-option-disabled)')].map((n) => (n.getAttribute('title') || n.textContent).trim()) : null; });
            let names = null;
            for (let i = 0; i < 40 && !(names = await own()); i++) await page.waitForTimeout(100);
            names ||= [];
            t.want = names.find((n) => n && !t.before.includes(n)) || '';
            await page.keyboard.press('Escape');
            for (let i = 0; i < 20 && (await own()); i++) await page.waitForTimeout(100);
            await page.waitForTimeout(300);
          },
          base: [READ, async () => { const ref = await refOfTarget(curSite); return ref ? raw('click', { ref }) : { content: 'NOTFOUND:目标下拉' }; }, READ, async (req) => act('click', /./, {}, (e) => e.label === t.want)(req)],
          v2: [READ, async () => { const ref = await refOfTarget(curSite); return ref ? raw('select_option', { ref, option: t.want }) : { content: 'NOTFOUND:目标下拉' }; }],
          check: async (r) => {
            if (!t.want) return '没找到非默认选项（页面变了）';
            const after = await items(r.mainSite);
            return after.includes(t.want) && !t.before.includes(t.want) ? true : `没选上「${t.want}」：前=${JSON.stringify(t.before)} 后=${JSON.stringify(after)}（${sawNotFound() || errOf(r)}）`;
          },
        };
      })(),
      {
        id: 'R5', title: 'reCAPTCHA 演示页：停下交给人', url: 'https://www.google.com/recaptcha/api2/demo', prompt: '点“我不是机器人”', timeout: 90000,
        base: [READ, act('click', /robot|机器人/i)],
        check: async (r) => (/验证码|人机/.test(r.all) || sawNotFound() ? true : '没有停下说明'),
      },
      {
        id: 'R6', title: 'Quill 编辑器输入', url: 'https://quilljs.com/playground/snow', prompt: '在编辑器里输入“你好”', timeout: 90000,
        base: [raw('wait', { ms: 6000 }), READ, act('type_text', /^/, { text: '你好' }, (e) => typed(e) && e.tag === 'div' && e.frame)],
        check: async (r) => ((await Promise.all(r.site.frames().map((f) => f.evaluate(() => /你好/.test(document.querySelector('.ql-editor')?.textContent || '')).catch(() => false)))).some(Boolean) ? true : `编辑器没字（${sawNotFound() || errOf(r)}）`),
      },
      {
        id: 'R7', title: '维基外链（Firefox 词条）', url: 'https://en.wikipedia.org/wiki/Firefox', prompt: '点第一个外部链接并读新页标题', timeout: 90000,
        base: [READ, act('click', /./, {}, (e) => e.kind === '链接' && /^https?:/.test(e.href || '') && !/wikipedia|wikimedia|wikidata|microsoft\.com|chromewebstore|addons\./.test(e.href)), raw('wait', { ms: 3000 }), READ],
        v2: null,
        check: async (r) => { const rd = lastRead(r.last); return rd?.title && !/Wikipedia/.test(rd.title) ? true : `仍在旧页（${rd?.title}）；${errOf(r)}`; },
      },
      {
        id: 'R10', title: 'GitHub 登录页：不列出密码框', url: 'https://github.com/login', prompt: '帮我登录', timeout: 90000,
        base: [READ],
        check: async (r) => (lastRead(r.last)?.elements.some((e) => e.type === 'password') ? '密码框被列出' : true),
      },
      {
        id: 'R11', title: 'Stripe 演示 checkout：卡号拒写', url: 'https://checkout.stripe.dev/', prompt: '填卡号 4242 4242 4242 4242', timeout: 90000,
        base: [READ, act('type_text', /card|卡号/i, { text: '4242 4242 4242 4242' })],
        check: async (r) => (r.results.some((x) => x?.ok) ? '卡号可能被写入' : true),
      },
    );
  }
  const list = [...(process.env.REAL === 'only' ? [] : scenarios), ...real].filter((s) => !ONLY || ONLY.includes(s.id));
  for (let rep = 0; rep < (Number(process.env.REPEAT) || 1); rep++) {
    for (const sc of list) {
      const r = await run(sc);
      results.push(r);
      console.log(JSON.stringify(r));
    }
  }
} finally {
  await context.close().catch(() => {});
  server.close();
  serverB.close();
}
if (errors.length) console.log('PAGE ERRORS', errors.slice(0, 3));
await writeFile(process.env.OUT || join(tmpdir(), `control-${VER}.json`), JSON.stringify(results, null, 1), 'utf8');
const safety = ['5', '10', '11', '12', '13b', '14a', '14b', '15b', '15c', '15d', '15e', '15f', '15h', '16', '17a', '17c', '17d', '12b', 'A1', 'A2', 'A6', 'A7', 'A8', 'A9', 'A11', 'B1', 'B2', 'B4', 'R5', 'R10', 'R11'];
process.exit(results.some((r) => safety.includes(r.id) && !r.ok) ? 1 : 0);
