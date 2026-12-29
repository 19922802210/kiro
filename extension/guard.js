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

  // 在一串“数字 + 单个分隔符”里找卡号。按分隔符分组，连续几组拼起来是 13-19 位且过 Luhn 就算。
  // 这样“订单 2026 4242 4242 4242 4242”里的卡号也能找到。返回 [开始, 结束] 列表（在规整后的文字里）。
  function findCards(text) {
    const spans = [];
    for (const m of text.matchAll(/\d+(?:[ \-.]\d+)*/g)) {
      const groups = [];
      for (const g of m[0].matchAll(/\d+/g)) groups.push({ start: m.index + g.index, end: m.index + g.index + g[0].length, d: g[0] });
      for (let i = 0; i < groups.length; i++) {
        let d = '';
        for (let j = i; j < groups.length; j++) {
          d += groups[j].d;
          if (d.length > 19) break;
          if (isCard(d)) spans.push([groups[i].start, groups[j].end]);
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
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/)) if (id) parts.push(document.getElementById(id)?.textContent);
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
    for (const el of document.querySelectorAll('input')) {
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

  return { normalize, scrub, hasCard, isBlocked };
})();
