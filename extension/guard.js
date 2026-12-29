// 银行卡保护。作为普通脚本注入网页的隔离环境（网页自己的脚本改不到它），
// 读网页和写网页都用同一份规则：判定为卡号、安全码、有效期的框，值不外发，也不让模型写入。
// shortcut: 只看名字、说明文字、值是否像卡号（Luhn）、4 位一格的连续框；
// 完全没有任何线索的 3 位安全码框认不出来。iframe 里的框根本不会被读取或操作（只处理顶层页面）。
globalThis.__xd = (() => {
  const HINT = new RegExp(
    [
      'card(?!i)', 'cvv', 'cvc', 'cvn', '\\bcsc\\b', 'security.?code', 'expir', 'exp.?(date|month|year)',
      'cc.?(num|exp|csc|cvc|name)', '卡号', '银行卡', '信用卡', '储蓄卡', '借记卡', '安全码', '校验码', '验证码背面',
      '有效期', '卡片', '卡密', '末三位', '背面',
    ].join('|'),
    'i',
  );
  const SPACED = /\d{4}[ -]\d{4}[ -]\d{2,4}/;
  const digits = (s) => String(s).replace(/[\s-]/g, '');

  function luhn(d) {
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = Number(d[d.length - 1 - i]);
      if (i % 2) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
    }
    return sum % 10 === 0;
  }
  const looksLikeCard = (v) => {
    const d = digits(v);
    return /^\d{12,19}$/.test(d) && luhn(d);
  };
  // 文字里夹着的卡号也遮掉
  const scrub = (text) =>
    String(text).replace(/\d(?:[ -]?\d){11,18}/g, (m) => (luhn(digits(m)) ? '[已隐藏卡号]' : m));

  function hintText(el) {
    const parts = [
      el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'),
      el.getAttribute('title'), el.getAttribute('data-testid'), el.getAttribute('data-name'),
      el.getAttribute('formcontrolname'),
    ];
    for (const l of el.labels || []) parts.push(l.innerText || l.textContent);
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/)) {
      if (id) parts.push(document.getElementById(id)?.textContent);
    }
    parts.push(el.previousElementSibling?.textContent?.slice(0, 40));
    // 父元素里只有这一个框时，父元素的文字多半就是它的说明
    const parent = el.parentElement;
    if (parent && parent.querySelectorAll('input,textarea,select').length <= 1) parts.push(parent.textContent?.slice(0, 60));
    return parts.filter(Boolean).join(' ');
  }

  // 返回当前页面上所有“不能读、不能写”的元素
  function blocked() {
    const set = new Set();
    const controls = [...document.querySelectorAll(
      'input,textarea,select,[contenteditable=true],[contenteditable=""],[role=textbox],[role=combobox],[role=spinbutton]',
    )];
    for (const el of controls) {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const hint = hintText(el);
      const value = el.isContentEditable ? el.textContent : el.value;
      if (/(^|\s)(section-\S+\s+)?cc-/.test(ac) || ac.includes('cc-') || HINT.test(hint) || SPACED.test(el.getAttribute('placeholder') || '') ||
        looksLikeCard(value || '') || (typeof value === 'string' && scrub(value) !== value)) set.add(el);
    }
    // 卡号分成 4 格：连续 3 个以上 maxlength=4 的框，整组都挡掉
    let run = [];
    const flush = () => {
      if (run.length >= 3) run.forEach((el) => set.add(el));
      run = [];
    };
    for (const el of document.querySelectorAll('input')) {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'tel', 'number', 'password', 'search'].includes(type)) continue;
      if (el.getAttribute('maxlength') === '4' || el.maxLength === 4) run.push(el);
      else flush();
    }
    flush();
    return set;
  }

  return { blocked, scrub, looksLikeCard };
})();
