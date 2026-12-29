// 这几个函数会被注入到网页里运行（每个框架各跑一份），所以必须自包含，不能引用外部变量。
// 它们依赖先注入的 guard.js（银行卡保护、穿 shadow 找元素、网址打码，放在 globalThis.__xd）。
// 元素编号：每个框架自己从 1 开始写在元素上；panel.js 给非顶层框架加 “f<框架号>:” 前缀。

// 框里已填的内容一律不读，只说“已填/空”。正文里的卡号遮掉。框架里、shadow 里一样。
export function readPage() {
  const xd = globalThis.__xd;
  if (!xd) return null; // 保护没装上：这个框架不读
  xd.deepAll('[data-xd-ref]').forEach((el) => el.removeAttribute('data-xd-ref'));
  const fps = (globalThis.__xdFps = new Map()); // 编号 -> 读页时的元素特征（只在本地，不发给模型）
  const typing = 'input,textarea,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]';
  const base = `a[href],button,summary,select,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=menuitem],[role=option],[role=treeitem],[role=switch],[tabindex]:not([tabindex="-1"]),[onclick],${typing}`;
  const MAX = 300;
  const vh = window.innerHeight;
  // ---------- 安全取字：给模型的所有标签文字都走这里 ----------
  // 1) 起点自己或任何祖先隐藏（display:none、visibility:hidden、hidden、aria-hidden=true）：整段不要
  // 2) 往下走时跳过：输入框、多行框、下拉和选项、可编辑区域、role=textbox/searchbox/combobox/listbox、隐藏的子元素
  // 3) 结果再过卡号遮挡（xd.scrub）
  const SKIP = 'input,textarea,select,option,optgroup,datalist,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox],[role=listbox],script,style,template,noscript';
  const hiddenEl = (n) => {
    if (n.hidden || n.getAttribute('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(n);
    return cs.display === 'none' || cs.visibility === 'hidden';
  };
  const hiddenUp = (n) => {
    for (let a = n; a; a = a.parentElement || a.getRootNode()?.host || null) if (a.nodeType === 1 && hiddenEl(a)) return true;
    return false;
  };
  const walk = (node) => {
    let out = '';
    for (const c of node.childNodes) {
      if (c.nodeType === 3) out += c.textContent;
      else if (c.nodeType === 1 && !c.matches(SKIP) && !hiddenEl(c)) {
        const inline = getComputedStyle(c).display.startsWith('inline');
        out += inline ? walk(c) : ` ${walk(c)} `;
      }
    }
    return out;
  };
  // inner：起点本身是被标注的元素（按钮、链接），它本身看得见，只看下面；否则起点和祖先都要看得见、起点本身不能是框
  const safeText = (node, inner = false) => {
    if (!node || node.nodeType !== 1) return '';
    if (!inner && (node.matches(SKIP) || hiddenUp(node))) return '';
    return xd.scrub(walk(node).replace(/\s+/g, ' ').trim());
  };
  const byIds = (el, attr) =>
    (el.getAttribute(attr) || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((i) => safeText(el.getRootNode().getElementById?.(i)))
      .filter(Boolean)
      .join(' ');
  const isCombo = (el) => el.getAttribute('role') === 'combobox' || !!el.getAttribute('aria-haspopup');
  // 没名字的下拉：用占位字、外层的 aria-labelledby、前面挨着的文字（最多往上找 5 层）。
  // 不用下拉当前显示的值（那是用户选的内容）。
  const comboLabel = (el) => {
    let n = el;
    for (let i = 0; i < 5 && n; i++, n = n.parentElement) {
      const ph = safeText(n.querySelector?.('[class*="placeholder"]'));
      if (ph) return ph;
      const lb = byIds(n, 'aria-labelledby');
      if (lb) return lb;
      for (let q = n.previousElementSibling, k = 0; q && k < 2; q = q.previousElementSibling, k++) {
        if (q.matches('input,textarea,select,[contenteditable]') || q.querySelector('input,textarea,select,[contenteditable],[role=combobox]')) break;
        const t = safeText(q);
        if (t && t.length <= 40) return t;
      }
    }
    return '';
  };
  // 候选：选择器命中的 + 鼠标样式是手形、而且上一层不是手形的（常见的 div 做的按钮）
  const seen = new Set(xd.deepAll(base));
  const pointer = [];
  let scanned = 0;
  for (const el of xd.deepAll('div,span,li,td,img,svg,i,label,p')) {
    if (++scanned > 6000) break;
    if (seen.has(el)) continue;
    const parent = el.parentElement;
    if (getComputedStyle(el).cursor === 'pointer' && (!parent || getComputedStyle(parent).cursor !== 'pointer')) pointer.push(el);
  }
  const candidates = [...seen, ...pointer];
  const rows = [];
  for (const el of candidates) {
    // 可编辑区域里的子元素不单独列出
    if (xd.closest(el.parentElement, '[contenteditable]:not([contenteditable=false])')) continue;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!box.width || !box.height || style.visibility === 'hidden') continue;
    if (el.closest('select') && el.tagName === 'OPTION') continue;
    rows.push({ el, box, inView: box.bottom > 0 && box.top < vh });
    if (rows.length > 2000) break;
  }
  // 视口里的优先，其余按页面顺序；每个框架最多 MAX 个
  rows.sort((a, b) => Number(b.inView) - Number(a.inView));
  const elements = [];
  for (const { el, inView } of rows) {
    if (elements.length >= MAX) break;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') continue;
    const isTyping = el.matches(typing) && !['checkbox', 'radio', 'submit', 'button', 'image', 'reset', 'file', 'range', 'color'].includes(type);
    const ref = String(elements.length + 1);
    el.setAttribute('data-xd-ref', ref);
    fps.set(ref, xd.fingerprint(el));
    const label =
      el.getAttribute('aria-label') ||
      safeText(el.labels?.[0]) ||
      el.getAttribute('placeholder') ||
      byIds(el, 'aria-labelledby') ||
      (isCombo(el) ? comboLabel(el) : '') ||
      (isTyping || el.tagName === 'SELECT' ? '' : safeText(el, true)) ||
      (type === 'submit' || type === 'button' ? el.value : '') ||
      el.getAttribute('name') ||
      el.getAttribute('title') ||
      '';
    const item = { ref, tag: el.tagName.toLowerCase(), label: xd.scrub(label.trim().replace(/\s+/g, ' ').slice(0, 80)), inView };
    if (el.getAttribute('role')) item.role = el.getAttribute('role');
    if (type) item.type = type;
    // 点击会去哪里：链接显示目标网址，提交按钮显示表单发往哪里。fullHref 只给侧边栏用（批准卡、比对），不会发给模型
    const link = xd.closest(el, 'a[href]');
    if (link) {
      item.kind = '链接';
      item.fullHref = link.href.slice(0, 300);
      item.href = xd.safeUrl(link.href);
      if (link.target && !['_self', ''].includes(link.target)) item.target = link.target;
    } else if (el.matches('button,[role=button],input[type=submit],input[type=button],input[type=image],input[type=reset]')) {
      item.kind = '按钮';
      if (el.form && (el.tagName === 'BUTTON' ? type !== 'button' && type !== 'reset' : type === 'submit' || type === 'image')) {
        item.kind = '提交按钮';
        item.fullHref = (el.getAttribute('formaction') ? el.formAction : el.form.action).slice(0, 300);
        item.href = xd.safeUrl(item.fullHref);
      }
    }
    if (isTyping) {
      const value = el.isContentEditable || !('value' in el) ? el.textContent : el.value;
      item.filled = String(value || '').trim() ? '已填' : '空';
      if (xd.isBlocked(el)) item.note = '银行卡相关，不能填';
      else if (/captcha|验证码|校验码/i.test(`${el.name || ''} ${el.id || ''} ${label}`)) item.note = '验证码，请交给用户自己填';
    } else if (el.tagName === 'SELECT') {
      item.options = [...el.options].slice(0, 50).map((o) => xd.scrub(o.text));
      // 选中的是哪一项不告诉模型（是用户自己选的内容），只说选没选
      item.chosen = el.selectedIndex >= 0 && el.value !== '' ? '已选' : '未选';
    } else if (type === 'checkbox' || type === 'radio') {
      item.checked = el.checked;
    } else if (el.getAttribute('aria-haspopup') || el.getAttribute('role') === 'combobox') {
      item.popup = true; // 自定义下拉：用 select_option
    }
    elements.push(item);
  }
  // 读正文前，先把多行框、下拉框和可编辑区域暂时藏起来，正文里就不会带上里面写的内容
  const hidden = xd.deepAll('textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox]').map((el) => [
    el,
    el.style.getPropertyValue('display'),
    el.style.getPropertyPriority('display'),
  ]);
  let text = '';
  try {
    hidden.forEach(([el]) => el.style.setProperty('display', 'none', 'important'));
    text = document.body?.innerText || '';
  } finally {
    hidden.forEach(([el, d, p]) => (d ? el.style.setProperty('display', d, p) : el.style.removeProperty('display')));
  }
  return {
    title: xd.scrub(document.title),
    url: xd.safeUrl(location.href),
    origin: location.origin,
    text: xd.scrubUrls(xd.scrub(text.slice(0, 8000))),
    elements,
  };
}

// 信任档：按编号取元素，返回它此刻的真实情况（inspect.js 提供）
export function inspectPage(ref) {
  const { el } = globalThis.__xd.findRef(ref);
  return el && globalThis.__xdInspect ? globalThis.__xdInspect(el) : null;
}

// 页面“摘要”：每步前后各取一次，比较就知道页面变了没有。只在本地比较，哈希不会发给模型。
export function digestPage() {
  const xd = globalThis.__xd;
  if (!xd) return null;
  const vis = (el) => el.getClientRects().length > 0;
  const text = (document.body?.innerText || '').slice(0, 20000);
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  const els = xd.deepAll('a[href],button,input,select,textarea,[role=button],[role=link],[role=option],[role=menuitem],[role=tab]').filter(vis).length;
  const dialogs = xd.deepAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],[role=listbox],[role=menu]').filter(vis).length;
  return { h, els, dialogs, title: document.title, href: location.href };
}

// expectSig：信任档自动执行时传入；此刻元素的情况和判断时不完全一样，就不动手。
// extra：{ key, option, direction } 新工具的参数
export async function actOnPage(action, ref, value, expectHref, expectSig, extra = {}) {
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const xd = globalThis.__xd;
  if (!xd) return { error: '页面保护没有加载，已停止操作' };
  const scrollable = (n) => {
    const s = getComputedStyle(n);
    return /(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 4;
  };
  if (action === 'scroll') {
    const dir = value === 'up' ? -1 : 1;
    if (ref) {
      let n = xd.findRef(ref).el;
      if (!n) return { error: '找不到这个元素，请重新读网页' };
      while (n && !scrollable(n)) n = n.parentElement || n.getRootNode()?.host || null;
      if (!n) return { error: '这个元素所在的区域不能滚动' };
      const before = n.scrollTop;
      n.scrollBy(0, dir * n.clientHeight * 0.8);
      return { ok: true, scrolled: n.scrollTop !== before };
    }
    const before = window.scrollY;
    window.scrollBy(0, dir * window.innerHeight * 0.8);
    if (window.scrollY !== before) return { ok: true, scrolled: true };
    // 整页滚不动：试试页面里最大的可滚动区域（后台页面、聊天窗口常见）
    let best = null;
    let area = 0;
    for (const n of xd.deepAll('div,main,section,ul,ol,table,aside,article')) {
      if (!scrollable(n)) continue;
      const r = n.getBoundingClientRect();
      if (r.width * r.height > area && r.bottom > 0 && r.top < innerHeight) { best = n; area = r.width * r.height; }
    }
    if (!best) return { ok: true, scrolled: false };
    const b = best.scrollTop;
    best.scrollBy(0, dir * best.clientHeight * 0.8);
    return { ok: true, scrolled: best.scrollTop !== b, inner: true };
  }
  const found = xd.findRef(ref);
  const el = found.el;
  if (!el) return { error: found.ambiguous ? '找不到这个元素：页面重绘后有好几个一样的，不知道是哪个，没有操作。请重新读网页' : `找不到这个元素（页面重绘后也没找到唯一一样的${found.nearest ? '；最像的一个有这些项不同：' + found.nearest.join('、') : ''}），没有操作。请重新读网页` };
  // 键顺序可能被传输改过，所以按排好序的键比较
  const stable = (o) => (o && typeof o === 'object' ? `{${Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',')}}` : JSON.stringify(o));
  if (expectSig && stable(globalThis.__xdInspect?.(el) ?? null) !== stable(JSON.parse(expectSig))) {
    return { changed: true, error: '这个元素在检查之后变了，没有动手' };
  }
  // 元素还在，但文字/用途和读页时不一样了（原地改成了别的按钮）：不动手
  if (found.fp && !xd.sameFp(found.fp, xd.fingerprint(el), true)) return { error: '这个元素和读页时不一样了（文字或用途变了），没有操作。请重新读网页' };
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') return { error: '不允许操作密码框' };
  // 网页自己的脚本可能给卡号框也贴上 ref，所以这里再查一遍
  if (action === 'type' || action === 'press') {
    if (xd.isBlocked(el)) return { error: '不允许操作银行卡相关的框' };
  }
  if (action === 'type') {
    if (xd.hasCard(value ?? '')) return { error: '不允许写入像银行卡号的内容' };
    if (/captcha|验证码|校验码/i.test(`${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`)) {
      return { error: '这是验证码框，要用户自己填，不能代填' };
    }
  }
  if (action === 'click') {
    const link = xd.closest(el, 'a[href]');
    const form = !link && el.form && el.matches('button,input') ? (el.getAttribute('formaction') ? el.formAction : el.form.action) : '';
    const now = (link ? link.href : form).slice(0, 300);
    if (expectHref !== undefined && expectHref !== null && expectHref !== now) {
      return { error: '点击目标在你批准之后变了，已停止。请重新读网页' };
    }
  }
  // 点击前复查：元素还在、没被别的东西盖住
  const topAt = (x, y) => {
    let root = document;
    let hit = null;
    for (let i = 0; i < 8; i++) {
      const n = root.elementFromPoint(x, y);
      if (!n || n === hit) break;
      hit = n;
      if (n.shadowRoot) root = n.shadowRoot;
      else break;
    }
    return hit;
  };
  const covered = () => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
    const t = topAt(x, y);
    if (!t || t === el || el.contains(t) || t.contains(el)) return null;
    const lab = el.closest('label');
    if (lab?.contains(t)) return null;
    if (xd.closest(t, 'a,button,[role=button]') && xd.closest(t, 'a,button,[role=button]') === xd.closest(el, 'a,button,[role=button]')) return null;
    return t;
  };
  if (!el.isConnected) return { error: '这个元素已经不在页面上了，请重新读网页' };
  el.scrollIntoView({ block: 'center' });
  if (action === 'click' || action === 'select' || action === 'hover') {
    const t = covered();
    if (t) return { error: `这个位置被别的元素盖住了（${t.tagName.toLowerCase()}），没有操作。请重新读网页` };
  }
  const point = () => {
    const r = el.getBoundingClientRect();
    return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true, composed: true, view: window };
  };
  const mouse = (target, type, extraInit = {}) => {
    const C = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    target.dispatchEvent(new C(type, { ...point(), ...extraInit }));
  };
  const fullClick = (target) => {
    for (const t of ['pointerdown', 'mousedown']) mouse(target, t, { button: 0, buttons: 1 });
    target.focus?.();
    for (const t of ['pointerup', 'mouseup']) mouse(target, t, { button: 0 });
    target.click();
  };

  if (action === 'click') {
    el.click();
    return { ok: true };
  }
  if (action === 'hover') {
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
      el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { ...point(), bubbles: !t.endsWith('enter') }));
    }
    return { ok: true, note: '只发了鼠标移上去的事件；只靠 CSS :hover 的菜单不会展开' };
  }
  if (action === 'select') {
    const want = String(extra.option ?? value ?? '').trim();
    if (!want) return { error: '请说明要选哪一项' };
    const norm = (s) => xd.normalize(s).replace(/\s+/g, ' ').trim().toLowerCase();
    if (el.tagName === 'SELECT') {
      const option = [...el.options].find((o) => o.text === want || o.value === want);
      if (!option) return { error: '没有这个选项', options: [...el.options].slice(0, 30).map((o) => xd.scrub(o.text)) };
      el.focus();
      el.value = option.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    // 自定义下拉：先像真人那样“按下去”打开，等弹层出来（最多约 1 秒），只在这个弹层里找选项。
    // 弹层 = 下拉自己 aria-controls/aria-owns 指向的、或点开之后才出现的 listbox/下拉层。页面别处的菜单不算。
    const shown = (n) => {
      const r = n.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden';
    };
    const POPUP = '[role=listbox],[role=menu],[role=tree],[role=grid],[class*="dropdown"],[class*="popup"],[class*="popover"],[class*="listbox"],[class*="select-menu"],[class*="options"]';
    const OPTION = '[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=treeitem],[class*="option"],[class*="item"],li';
    const linked = () => {
      const ids = `${el.getAttribute('aria-controls') || ''} ${el.getAttribute('aria-owns') || ''}`.split(/\s+/).filter(Boolean);
      // 指向的元素本身看不见（如 antd 的 0 尺寸无障碍列表）时，用包着它的、看得见的那个弹层
      return ids
        .map((i) => el.getRootNode().getElementById?.(i) || document.getElementById(i))
        .filter(Boolean)
        .map((t) => (shown(t) ? t : [...xd.deepAll(POPUP)].filter((q) => q.contains(t) && shown(q) && !q.contains(el)).sort((a, b) => (a.contains(b) ? 1 : -1))[0] || t));
    };
    const popupsNow = () => [...linked(), ...xd.deepAll(POPUP)].filter((p) => shown(p) && !p.contains(el) && !el.contains(p));
    const before = new Set(popupsNow());
    const textOf = (o) => norm(o.innerText || o.textContent || '');
    // 一个弹层里的选项：可见、有字、里面不再套着别的选项（取最里层）
    const optionsIn = (popups) => {
      const out = [];
      for (const p of popups) {
        for (const o of p.querySelectorAll(OPTION)) {
          if (!shown(o) || !textOf(o) || o.getAttribute('aria-disabled') === 'true') continue;
          if ([...o.querySelectorAll(OPTION)].some((c) => shown(c) && textOf(c))) continue;
          if (!out.includes(o)) out.push(o);
        }
      }
      return out;
    };
    const wasOpen = el.getAttribute('aria-expanded') === 'true';
    // 弹层只认下拉自己的，分不清就不选：
    // - 下拉有 aria-controls/aria-owns：只等它指向的那个（看得见、有选项），别的弹层一概不看；窗口内没等到就报错。
    // - 没有：点开后等满整个窗口（WINDOW），再数新出现的弹层（去掉互相包含的）；正好 1 个才用，0 个或多个都报错。
    //   选之前再等一小会儿复数一次，又冒出新弹层也报错。
    // shortcut: 自家弹层晚于窗口才出现、而别人的弹层在窗口内出现时，仍可能认错；要更稳只能靠 aria-controls 或更长的窗口。
    const WINDOW = 1200;
    const ownIds = `${el.getAttribute('aria-controls') || ''} ${el.getAttribute('aria-owns') || ''}`.trim();
    let manyPopups = false;
    const freshTops = () => {
      const fresh = popupsNow().filter((q) => !before.has(q) && optionsIn([q]).length);
      return fresh.filter((q) => !fresh.some((o) => o !== q && o.contains(q)));
    };
    const pick = () => {
      manyPopups = false;
      if (ownIds) return optionsIn(linked().filter((q) => shown(q)));
      const tops = freshTops();
      if (tops.length > 1) manyPopups = true;
      return tops.length === 1 ? optionsIn(tops) : [];
    };
    let opts = [];
    if (wasOpen && ownIds) opts = pick();
    else if (wasOpen) return { error: '这个下拉已经开着，又没有标明自己的弹层，分不清，没有选。可以先按 Escape 关上再试' };
    if (!opts.length) {
      fullClick(el);
      if (ownIds) {
        for (let t = 0; t < WINDOW && !(opts = pick()).length; t += 100) await sleep(100);
      } else {
        await sleep(WINDOW);
        // 不少下拉（如 antd）点开以后才加上 aria-controls：这时也只认它指向的弹层
        const lateIds = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
        if (lateIds) {
          manyPopups = false;
          opts = optionsIn(linked().filter((q) => shown(q)));
        } else opts = pick();
        if (opts.length && !lateIds) {
          const first = freshTops()[0];
          await sleep(300);
          const again = freshTops();
          if (again.length !== 1 || again[0] !== first) {
            manyPopups = true;
            opts = [];
          }
        }
      }
    }
    if (manyPopups) return { error: '点开以后同时出现了好几个弹层，分不清哪个是这个下拉的，没有选。请重新读网页' };
    if (!opts.length) return { error: '点开以后没有看到下拉选项，没有选。可以先 click 这个下拉，再 read_page 看看' };
    const exact = opts.filter((o) => textOf(o) === norm(want));
    if (exact.length > 1) return { error: '弹层里有好几个同名的选项，分不清，没有选', options: opts.slice(0, 30).map((o) => xd.scrub((o.innerText || o.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40))) };
    const loose = opts.filter((o) => textOf(o).includes(norm(want)));
    const hit = exact[0] || (loose.length === 1 ? loose[0] : null);
    if (!hit) return { error: '弹出的选项里没有这一项（或有好几个相近的），没有选', options: opts.slice(0, 30).map((o) => xd.scrub((o.innerText || o.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40))) };
    // 等待之后再复查：下拉本身还是读页时那个，选项没被盖住
    if (!el.isConnected || (found.fp && !xd.sameFp(found.fp, xd.fingerprint(el), true))) return { error: '等待期间这个下拉变了，没有选。请重新读网页' };
    hit.scrollIntoView({ block: 'nearest' });
    const r = hit.getBoundingClientRect();
    const t = topAt(r.left + r.width / 2, r.top + r.height / 2);
    if (t && t !== hit && !hit.contains(t) && !t.contains(hit)) return { error: `这个选项被别的元素盖住了（${t.tagName.toLowerCase()}），没有选` };
    const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true, composed: true, view: window };
    for (const ty of ['pointerdown', 'mousedown']) hit.dispatchEvent(new (ty.startsWith('pointer') ? PointerEvent : MouseEvent)(ty, { ...at, button: 0, buttons: 1 }));
    for (const ty of ['pointerup', 'mouseup']) hit.dispatchEvent(new (ty.startsWith('pointer') ? PointerEvent : MouseEvent)(ty, { ...at, button: 0 }));
    hit.click();
    return { ok: true, chose: xd.scrub(textOf(hit).slice(0, 40)) };
  }
  if (action === 'press') {
    const KEYS = {
      Enter: ['Enter', 13], Escape: ['Escape', 27], Tab: ['Tab', 9], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37],
      ArrowRight: ['ArrowRight', 39], Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], ' ': ['Space', 32], Space: ['Space', 32],
    };
    const raw = String(extra.key || '');
    const shift = /^shift\+/i.test(raw);
    const name = raw.replace(/^shift\+/i, '');
    const def = KEYS[name] || KEYS[name[0]?.toUpperCase() + name.slice(1)];
    if (!def) return { error: `不支持这个按键。可用：${Object.keys(KEYS).filter((k) => k !== ' ').join('、')}` };
    const key = name === 'Space' ? ' ' : name;
    el.focus();
    const init = { key, code: def[0], keyCode: def[1], which: def[1], bubbles: true, cancelable: true, composed: true, shiftKey: shift };
    const down = new KeyboardEvent('keydown', init);
    el.dispatchEvent(down);
    if (key === 'Enter' || key === ' ') el.dispatchEvent(new KeyboardEvent('keypress', init));
    // 脚本发的按键，浏览器不会自己做默认动作，这里补上最常见的几个
    if (!down.defaultPrevented) {
      const tag = el.tagName;
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (key === 'Enter') {
        if (tag === 'INPUT' && el.form && !['checkbox', 'radio', 'button', 'submit', 'image', 'reset', 'file'].includes(type)) el.form.requestSubmit();
        else if (tag === 'A' || tag === 'BUTTON' || (tag === 'INPUT' && ['button', 'submit', 'image', 'reset', 'checkbox', 'radio'].includes(type)) || el.getAttribute('role') === 'button') el.click();
      } else if (key === ' ' && (tag === 'BUTTON' || (tag === 'INPUT' && ['button', 'submit', 'checkbox', 'radio'].includes(type)))) {
        el.click();
      } else if (key === 'Tab') {
        const list = xd.deepAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])').filter((n) => !n.disabled && n.getClientRects().length > 0 && n.type !== 'hidden');
        const i = list.indexOf(el);
        const next = list[(i + (shift ? -1 : 1) + list.length) % list.length];
        next?.focus();
      } else if ((key === 'ArrowDown' || key === 'ArrowUp') && tag === 'SELECT') {
        const i = el.selectedIndex + (key === 'ArrowDown' ? 1 : -1);
        if (i >= 0 && i < el.options.length) {
          el.selectedIndex = i;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    }
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return { ok: true, note: '按键是脚本发的，不是真按键；网页只认真按键时可能没反应' };
  }

  // type
  el.focus();
  if (el.tagName === 'SELECT') {
    const option = [...el.options].find((o) => o.text === value || o.value === value);
    if (!option) return { error: '没有这个选项' };
    el.value = option.value;
  } else if (el.isContentEditable) {
    // 先走浏览器自己的“插入文字”（Quill、ProseMirror、Lexical 都认），不行再直接改
    const sel = getSelection();
    sel.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.addRange(range);
    if (value === '') document.execCommand('delete');
    else document.execCommand('insertText', false, value);
    await sleep(60); // 编辑器框架常在稍后把不认的改动还原
    if (value !== '' && !(el.textContent || '').includes(value)) {
      // 浏览器的插入没被编辑器接受：直接把“插入文字”意图交给编辑器
      el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: value, bubbles: true, cancelable: true, composed: true }));
      await sleep(60);
      if (!(el.textContent || '').includes(value)) el.textContent = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true };
  } else {
    // 用原生 setter，React 等框架才能感知到变化
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (!setter || !(el instanceof (el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement))) {
      return { error: '这个元素不能输入文字' };
    }
    setter.call(el, value);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}
