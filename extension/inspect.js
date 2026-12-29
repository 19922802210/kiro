// 信任档用：在网页的隔离环境里，按“此刻的真实页面”描述一个元素（文字来源、去向、表单、是否敏感）。
// 普通脚本注入（和 guard.js 一样，网页脚本改不到它）。判断在 trust.js；这里只取事实。
// 批准前查一次，点击/输入那一刻再查一次，两次结果（JSON）必须完全一样，不一样就不动、改成问。
globalThis.__xdInspect = (el) => {
  const attr = (n) => el.getAttribute(n) || '';
  const type = attr('type').toLowerCase();
  const tag = el.tagName.toLowerCase();
  const typing = (tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'image', 'reset', 'file', 'range', 'color'].includes(type)) || tag === 'textarea' || el.isContentEditable;
  const xd = globalThis.__xd;
  const link = xd ? xd.closest(el, 'a[href]') : el.closest('a[href]');
  const form = el.form || null;
  const pseudo = (p) => {
    try {
      const c = getComputedStyle(el, p).content;
      return c && c !== 'none' && c !== 'normal' ? c.replace(/^["']|["']$/g, '') : '';
    } catch {
      return '';
    }
  };
  const byId = (ids) => ids.split(/\s+/).map((i) => el.getRootNode().getElementById?.(i)?.textContent || '').join(' ');
  const labels = el.labels ? [...el.labels].map((l) => l.textContent).join(' ') : '';
  const texts = {
    visible: (typing ? '' : el.innerText || el.textContent || '').slice(0, 5000),
    aria: attr('aria-label'),
    labelledby: byId(attr('aria-labelledby')),
    title: attr('title'),
    value: typing ? '' : el.value && typeof el.value === 'string' ? el.value : attr('value'),
    name: attr('name'),
    id: attr('id'),
    alt: attr('alt') + ' ' + [...el.querySelectorAll('img[alt]')].map((i) => i.alt).join(' '),
    placeholder: attr('placeholder'),
    labels,
    before: pseudo('::before'),
    after: pseudo('::after'),
  };
  const ident = [texts.name, texts.id, attr('autocomplete'), texts.placeholder, texts.aria, texts.title, labels].join(' ');
  const sensitive =
    type === 'password' ||
    type === 'hidden' ||
    /pass|pwd|密码|口令|card|cc-|cvv|cvc|卡号|银行卡|身份证|证件|护照|passport|ssn|social.?sec|idcard|id.?number|otp|验证码|校验码|动态码|one-time|security.?code/i.test(ident);
  const submitLike = form && (tag === 'button' ? type !== 'button' && type !== 'reset' : type === 'submit' || type === 'image');
  let formInfo = null;
  if (form) {
    const fields = [...form.elements].filter((f) => {
      const t = (f.getAttribute('type') || '').toLowerCase();
      return ['INPUT', 'TEXTAREA', 'SELECT'].includes(f.tagName) && !['hidden', 'submit', 'button', 'image', 'reset'].includes(t);
    });
    const method = (el.getAttribute('formmethod') || form.getAttribute('method') || 'get').toLowerCase();
    formInfo = {
      method,
      action: el.hasAttribute('formaction') ? el.formAction : form.action,
      fields: fields.length,
      onlyField: fields.length === 1 ? (fields[0] === el ? 'self' : fields[0].getAttribute('type') || fields[0].tagName.toLowerCase()) : '',
      hasPassword: fields.some((f) => f.type === 'password'),
    };
  }
  const nameOnly = /^(q|s|search|query|keyword|kw|wd)$/i.test(texts.name);
  // 普通文本框：input 的 text/search/email/tel/url/number（无 type 也算）或 textarea；可编辑区域、下拉不算
  const plainField = !el.isContentEditable && (tag === 'textarea' || (tag === 'input' && ['', 'text', 'search', 'email', 'tel', 'url', 'number'].includes(type)));
  const searchField = typing && (type === 'search' || attr('role') === 'searchbox' || nameOnly) && !!form && formInfo.fields === 1 && !formInfo.hasPassword;
  return {
    origin: location.origin,
    tag,
    role: attr('role'),
    type,
    typing,
    texts,
    href: link ? link.href : '',
    target: link ? link.target : el.getAttribute('target') || '',
    download: link ? link.hasAttribute('download') : false,
    form: formInfo,
    submitLike: !!submitLike,
    expanded: el.hasAttribute('aria-expanded') || tag === 'summary',
    inDialog: !!(xd ? xd.closest(el, 'dialog,[role=dialog],[role=alertdialog],[aria-modal=true]') : el.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]')),
    sensitive,
    searchField,
    plainField,
  };
};
