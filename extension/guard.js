// 银行卡保护。作为普通脚本注入网页的隔离环境（网页自己的脚本改不到它）。
// 规则：
// 1. 输入框、多行框、可编辑区域里已填的值，一律不发给模型（只说“已填/空”）。这一条在 page.js 里做。
// 2. 文字里的卡号（13-19 位、过 Luhn）遮掉。先把不间断空格、零宽字符、全角数字规整再认。
// 3. 模型要写的内容像卡号，拒绝；认出的卡号/安全码/有效期框，拒绝写。
// shortcut: 认框靠名字和说明文字，完全没有线索的框认不出来；这时还有第 1、3 条兜底（读不到值，也写不进卡号）。
globalThis.__xd = (() => {
  // 不间断空格、各种窄空格、全角空格 -> 普通空格；零宽字符删掉；全角数字 -> 半角
  function normalize(text) {
    return String(text)
      .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
      .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
      .replace(/[\uFF10-\uFF19]/g, (d) => String(d.charCodeAt(0) - 0xff10))
      .replace(/[\uFF0D\u2010-\u2015\u2212]/g, '-');
  }

  function luhn(d) {
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = d.charCodeAt(d.length - 1 - i) - 48;
      if (i % 2) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
    }
    return sum % 10 === 0;
  }
  const isCard = (d) => d.length >= 13 && d.length <= 19 && luhn(d);

  // 发卡号段：Visa 4、万事达 51-55/22-27、美运通 34/37、大来 30/36/38、JCB 35、Discover/银联 6
  const IIN = /^(4|5[1-5]|2[2-7]|3[0-8]|6)/;
  // 用“松”分隔符（换行、制表符、多个空格、" - "）隔开时，只认卡片上常见的分组形状
  const SHAPES = new Set(['4-4-4-4', '4-4-4-4-1', '4-4-4-4-2', '4-4-4-4-3', '4-6-5', '4-6-4', '4-4-4-1', '4-4-4-2', '4-4-4-3', '4-4-5', '4-4-4']);

  // 在一串“数字 + 分隔符”里找卡号。按分隔符分组，连续几组拼起来是 13-19 位且过 Luhn 就算。
  // 这样“订单 2026 4242 4242 4242 4242”里的卡号也能找到。返回 [开始, 结束] 列表（在规整后的文字里）。
  // 紧分隔符（单个空格、-、.）：任何分组都算。
  // 松分隔符（表格格子、分行、多个空格、" - "）：还要分组形状像卡片、开头是发卡号段，
  // 免得数字表格、订单号列表被大片遮掉。
  // 而且这几组要单独成一段（整行正好 4 格、前后不是同样分隔的数字）。
  // shortcut: 每行正好 4 个 4 位数的表格，约 4% 的行会被误遮（随机数实测 20/500）；6 列表格、一列数字实测 0 误遮。
  function findCards(text) {
    const spans = [];
    const SEP = /^(?:[ .-]|[ \t]*[-.][ \t]*|\s{1,8})$/;
    for (const m of text.matchAll(/\d+(?:(?:[ \t]*[-.][ \t]*|\s{1,8})\d+)*/g)) {
      const groups = [];
      let last = 0;
      for (const g of m[0].matchAll(/\d+/g)) {
        const sep = m[0].slice(last, g.index);
        last = g.index + g[0].length;
        groups.push({ start: m.index + g.index, end: m.index + last, d: g[0], sep, loose: groups.length > 0 && !/^[ .-]$/.test(sep) && SEP.test(sep) });
      }
      for (let i = 0; i < groups.length; i++) {
        let d = '';
        const shape = [];
        let loose = false;
        const seps = new Set();
        for (let j = i; j < groups.length; j++) {
          d += groups[j].d;
          shape.push(groups[j].d.length);
          if (j > i) {
            seps.add(groups[j].sep);
            if (groups[j].loose) loose = true;
          }
          if (d.length > 19) break;
          if (!isCard(d)) continue;
          if (!loose) {
            spans.push([groups[i].start, groups[j].end]);
            continue;
          }
          // 松分隔：中间只用一种分隔符，而且这几组前后没有用同一种分隔符接着别的数字
          // （一整行 4 格、单独几行），不是长表格里随便截出来的一段
          const [kind] = seps;
          const alone = seps.size === 1 && groups[i].sep !== kind && groups[j + 1]?.sep !== kind;
          if (alone && SHAPES.has(shape.join('-')) && IIN.test(d)) spans.push([groups[i].start, groups[j].end]);
        }
      }
    }
    return spans;
  }

  function scrub(text) {
    let t = normalize(text);
    const spans = findCards(t);
    if (!spans.length) return t;
    // 合并重叠的区间，从后往前替换
    spans.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const s of spans) {
      const last = merged.at(-1);
      if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
      else merged.push([...s]);
    }
    for (const [a, b] of merged.reverse()) t = `${t.slice(0, a)}[已隐藏卡号]${t.slice(b)}`;
    return t;
  }
  const hasCard = (text) => findCards(normalize(text)).length > 0;

  // ---------- 认框（只用来拒绝写入） ----------
  // 先把 card_number / cardNumber / card-number 拆成单词，方便用 \b 判断
  const words = (s) =>
    normalize(s || '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_\-.[\]]+/g, ' ')
      .toLowerCase();

  const CARD_EN = [
    /\bcard ?(number|no|num|#)\b/, /\bcc ?(num|number|no|exp|expiry|csc|cvc|cvv)\b/, /\bcredit ?card\b/, /\bdebit ?card\b/,
    /\bcard ?holder\b/, /\bname on card\b/, /\bcard ?code\b/, /\bcard ?(verification|security)\b/,
    /\bcv[vc]\d?\b/, /\bcvn\b/, /\bcsc\b/, /\bcid\b/, /\bsecurity ?code\b/, /\bcode on (the )?back\b/, /\bback of (the |your )?card\b/,
    /\bpan\b/, /\bprimary account number\b/,
    /\bvalid ?(thru|through|until)\b/, /\bgood ?thru\b/,
    /\bmm ?\/ ?yy(yy)?\b/, /\bmm ?yy\b/,
    /^\s*\d ?(or ?\d ?)?digits?\s*$/, /\b[34] digits?\b/,
  ];
  // exp / expiry / expiration 只在没有提到密码、证件时算
  const EXPIRY_EN = /\b(exp|expiry|expiration|expires|expiration date|exp date|exp month|exp year)\b/;
  const NOT_CARD_EXPIRY = /\b(password|pw|pwd|passport|license|licence|id|document|subscription|trial|coupon|voucher|membership)\b|密码|证件|身份证|护照|驾照|驾驶证|签证|执照|会员|优惠/;
  const CARD_ZH = /卡号|银行卡|信用卡|储蓄卡|借记卡|安全码|卡验证码|卡背面|背面\s*[三四34]\s*位|末\s*[三四34]\s*位|持卡人/;
  const EXPIRY_ZH = /(?<!(证件|身份证|护照|驾照|驾驶证|签证|执照|会员|优惠券|密码|合同|证|照))有效期/;

  function hintOf(el) {
    const parts = [
      el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title'),
      el.getAttribute('data-testid'), el.getAttribute('data-name'), el.getAttribute('formcontrolname'), el.getAttribute('aria-placeholder'),
    ];
    for (const l of el.labels || []) parts.push(l.textContent);
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/)) if (id) parts.push(el.getRootNode().getElementById?.(id)?.textContent);
    const prev = el.previousElementSibling;
    if (prev && !prev.matches('input,textarea,select')) parts.push(prev.textContent?.slice(0, 40));
    // 父元素里只有这一个框时，父元素的文字多半就是它的说明
    const parent = el.parentElement;
    if (parent && parent.querySelectorAll('input,textarea,select,[contenteditable]').length <= 1) parts.push(parent.textContent?.slice(0, 60));
    // 表格排版：同一行里，前面格子的文字
    const cell = el.closest('td,th');
    if (cell) {
      let c = cell.previousElementSibling;
      for (let i = 0; c && i < 2; i++, c = c.previousElementSibling) parts.push(c.textContent?.slice(0, 40));
    }
    return parts.filter(Boolean).join(' | ');
  }

  function isCardField(el) {
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (/\bcc-/.test(ac) || ac.includes('cc-')) return true;
    const raw = hintOf(el);
    const w = words(raw);
    if (CARD_EN.some((re) => re.test(w)) || CARD_ZH.test(raw)) return true;
    if (EXPIRY_ZH.test(raw) && !NOT_CARD_EXPIRY.test(raw)) return true;
    if (EXPIRY_EN.test(w) && !NOT_CARD_EXPIRY.test(w)) return true;
    // 单独的 MM / YY 占位符：YY 一定算；MM 只在旁边有 YY 框时算（避免挡生日的“月”）
    const ph = (el.getAttribute('placeholder') || '').trim().toUpperCase();
    if (ph === 'YY') return true;
    if (ph === 'MM' && el.parentElement?.querySelector('input[placeholder="YY" i]')) return true;
    const value = el.isContentEditable ? el.textContent : el.value;
    if (typeof value === 'string' && hasCard(value)) return true;
    return false;
  }

  // 卡号分成 4 格：连续 3 个以上 maxlength=4 的框，整组都算
  function splitCardFields() {
    const set = new Set();
    let run = [];
    const flush = () => {
      if (run.length >= 3) run.forEach((el) => set.add(el));
      run = [];
    };
    for (const el of deepAll('input')) {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'tel', 'number', 'password', 'search'].includes(type)) continue;
      if (el.maxLength === 4) run.push(el);
      else flush();
    }
    flush();
    return set;
  }

  function isBlocked(el) {
    return isCardField(el) || splitCardFields().has(el);
  }


  // ---------- 穿过开放的 shadow DOM 找元素 ----------
  // shortcut: 只穿“开放”的 shadow root；封闭的读不到。最多处理 500 个 root。
  function roots() {
    const out = [document];
    for (let i = 0; i < out.length && out.length < 500; i++) {
      for (const n of out[i].querySelectorAll('*')) if (n.shadowRoot) out.push(n.shadowRoot);
    }
    return out;
  }
  const deepAll = (sel) => roots().flatMap((r) => [...r.querySelectorAll(sel)]);
  // 向上找最近的匹配元素，遇到 shadow 边界就跳到宿主
  function closest(el, sel) {
    for (let n = el; n; n = n.parentElement || n.getRootNode()?.host || null) if (n.matches?.(sel)) return n;
    return null;
  }

  // ---------- 元素特征：页面重绘后，编号丢了就靠它重新认人 ----------
  // 读页时给每个编号记一份特征（只在本地，不发给模型）。重绘后只有“唯一一个特征全部一致”的元素才算同一个。
  const fnorm = (s) => normalize(s || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
  function fingerprint(el) {
    const a = (k) => fnorm(el.getAttribute(k));
    const typingEl = el.matches('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]');
    const link = closest(el, 'a[href]');
    return {
      tag: el.tagName.toLowerCase(), role: a('role'), type: a('type'), name: a('name'), aria: a('aria-label'), ph: a('placeholder'), title: a('title'),
      text: typingEl ? '' : fnorm(el.innerText || el.value),
      href: link ? link.href : '',
      form: el.form ? (el.getAttribute('formaction') ? el.formAction : el.form.action) : '',
    };
  }
  const FP_KEYS = ['tag', 'role', 'type', 'name', 'aria', 'ph', 'title', 'text', 'form'];
  // 输入框重绘后常被加上 role=combobox（如维基百科的搜索框）。只对 input/textarea、只在这几种“打字用”的角色之间放宽；其余各项仍要完全一致。
  const TYPING_ROLES = new Set(['', 'combobox', 'searchbox', 'textbox']);
  const sameRole = (x, y) => x.role === y.role || (['input', 'textarea'].includes(x.tag) && TYPING_ROLES.has(x.role) && TYPING_ROLES.has(y.role));
  const sameFp = (x, y, ignoreHref) => FP_KEYS.every((k) => (k === 'role' ? sameRole(x, y) : x[k] === y[k])) && (ignoreHref || x.href === y.href);
  // 按编号找元素。编号还在元素上就用它；不在了（页面重绘）就按特征找，必须唯一且完全一致。
  function findRef(ref) {
    const sel = `[data-xd-ref="${CSS.escape(String(ref))}"]`;
    for (const root of roots()) {
      const el = root.querySelector(sel);
      if (el) return { el, fp: globalThis.__xdFps?.get(String(ref)) ?? null };
    }
    const fp = globalThis.__xdFps?.get(String(ref));
    if (!fp) return { el: null };
    const found = deepAll(fp.tag).filter((c) => {
      const t = (c.getAttribute('type') || '').toLowerCase();
      return t !== 'password' && t !== 'hidden' && c.getClientRects().length > 0 && sameFp(fp, fingerprint(c));
    });
    if (found.length === 1) {
      found[0].setAttribute('data-xd-ref', String(ref));
      return { el: found[0], fp, relocated: true };
    }
    // 没找到时，告诉调用方最像的那个差在哪几项（只有项目名，不含内容）
    let best = null;
    for (const c of deepAll(fp.tag)) {
      if (!c.getClientRects().length) continue;
      const cf = fingerprint(c);
      const diff = [...FP_KEYS, 'href'].filter((k) => (k === 'role' ? !sameRole(fp, cf) : cf[k] !== fp[k]));
      if (!best || diff.length < best.length) best = diff;
    }
    return { el: null, ambiguous: found.length > 1, nearest: best };
  }

  // ---------- 网址只给模型“来源 + 路径 + 无害参数” ----------
  // 令牌类参数（名字像 token/key/code/session…，或值像一长串随机字符）和 # 后面的内容一律不发。
  const SECRET_KEY = /(token|secret|passw(or)?d|pwd|jwt|csrf|xsrf|bearer|credential|apikey|sessionid|session|signature|sig|otp|ticket|nonce|auth|authorization|code|key|state|sid)$/;
  const tokenish = (v) => v.length >= 20 && /^[A-Za-z0-9_\-.~+/=%]+$/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v);
  function safeUrl(raw) {
    let u;
    try {
      u = new URL(raw, location.href);
    } catch {
      return '[网址看不懂]';
    }
    if (!/^https?:$/.test(u.protocol)) return `${u.protocol}…`;
    const path = u.pathname.split('/').map((s) => (tokenish(decodeURIComponent(s.replace(/%(?![0-9a-f]{2})/gi, ''))) ? '…' : s)).join('/');
    const q = u.search
      .slice(1)
      .split('&')
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf('=');
        const k = i < 0 ? p : p.slice(0, i);
        let v = i < 0 ? '' : p.slice(i + 1);
        try { v = decodeURIComponent(v); } catch { /* 保持原样 */ }
        return SECRET_KEY.test(k.toLowerCase().replace(/[_\-.]/g, '')) || tokenish(v) ? `${k}=[已隐藏]` : p;
      })
      .join('&');
    return `${u.origin}${path}${q ? `?${q}` : ''}${u.hash ? '#…' : ''}`;
  }
  // 正文里出现的网址同样处理
  const scrubUrls = (text) => text.replace(/https?:\/\/[^\s"'<>)\]]+/g, (m) => safeUrl(m));
  return { normalize, scrub, hasCard, isBlocked, roots, deepAll, closest, safeUrl, scrubUrls, fingerprint, sameFp, findRef };
})();


