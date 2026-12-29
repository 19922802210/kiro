// 这两个函数会被注入到网页里运行，所以必须自包含，不能引用外部变量。
// 它们依赖先注入的 guard.js（银行卡保护，放在 globalThis.__xd）。

export function readPage() {
  const xd = globalThis.__xd;
  if (!xd) throw new Error('页面保护没有加载，已停止读取');
  document.querySelectorAll('[data-xd-ref]').forEach((el) => el.removeAttribute('data-xd-ref'));
  const blocked = xd.blocked();
  const selector = 'a[href],button,input,textarea,select,[role=button],[role=link],[role=tab],[contenteditable=true]';
  const elements = [];
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= 200) break;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!box.width || !box.height || style.visibility === 'hidden') continue;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') continue;
    if (blocked.has(el)) continue;
    const ref = String(elements.length + 1);
    el.setAttribute('data-xd-ref', ref);
    const label =
      el.getAttribute('aria-label') ||
      el.labels?.[0]?.innerText ||
      el.getAttribute('placeholder') ||
      (el.isContentEditable ? '' : el.innerText) ||
      (type === 'submit' || type === 'button' ? el.value : '') ||
      el.getAttribute('name') ||
      el.getAttribute('title') ||
      '';
    const item = { ref, tag: el.tagName.toLowerCase(), label: xd.scrub(label.trim().replace(/\s+/g, ' ').slice(0, 80)) };
    if (type) item.type = type;
    // 点击会去哪里：链接显示目标网址，提交按钮显示表单发往哪里
    const link = el.closest('a[href]');
    if (link) {
      item.kind = '链接';
      item.href = link.href.slice(0, 300);
    } else if (el.matches('button,[role=button],input[type=submit],input[type=button],input[type=image],input[type=reset]')) {
      item.kind = '按钮';
      if (el.form && (el.tagName === 'BUTTON' ? type !== 'button' && type !== 'reset' : type === 'submit' || type === 'image')) {
        item.kind = '提交按钮';
        item.href = (el.getAttribute('formaction') ? el.formAction : el.form.action).slice(0, 300);
      }
    }
    if (el.tagName === 'SELECT') item.options = [...el.options].slice(0, 50).map((o) => xd.scrub(o.text));
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') item.value = xd.scrub(String(el.value).slice(0, 80));
    elements.push(item);
  }
  // 读正文前，先把不能读的框暂时藏起来，正文里就不会带上它们的内容
  const hidden = [...blocked].map((el) => [el, el.style.display]);
  let text = '';
  try {
    hidden.forEach(([el]) => (el.style.display = 'none'));
    text = document.body?.innerText || '';
  } finally {
    hidden.forEach(([el, d]) => (el.style.display = d));
  }
  return { title: document.title, url: location.href, text: xd.scrub(text.slice(0, 8000)), elements };
}

export function actOnPage(action, ref, value, expectHref) {
  if (action === 'scroll') {
    window.scrollBy(0, (value === 'up' ? -1 : 1) * window.innerHeight * 0.8);
    return { ok: true };
  }
  const xd = globalThis.__xd;
  if (!xd) return { error: '页面保护没有加载，已停止操作' };
  const el = document.querySelector(`[data-xd-ref="${CSS.escape(String(ref))}"]`);
  if (!el) return { error: '找不到这个元素，请重新读网页' };
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') return { error: '不允许操作密码框' };
  // 网页自己的脚本可能给卡号框也贴上 ref，所以这里再查一遍
  if (xd.blocked().has(el)) return { error: '不允许操作银行卡相关的框' };
  if (action === 'click') {
    const link = el.closest('a[href]');
    const form = !link && el.form && el.matches('button,input') ? (el.getAttribute('formaction') ? el.formAction : el.form.action) : '';
    const now = (link ? link.href : form).slice(0, 300);
    if (expectHref !== undefined && expectHref !== null && expectHref !== now) {
      return { error: '点击目标在你批准之后变了，已停止。请重新读网页' };
    }
  }
  el.scrollIntoView({ block: 'center' });
  if (action === 'click') {
    el.click();
    return { ok: true };
  }
  el.focus();
  if (el.tagName === 'SELECT') {
    const option = [...el.options].find((o) => o.text === value || o.value === value);
    if (!option) return { error: '没有这个选项' };
    el.value = option.value;
  } else if (el.isContentEditable) {
    el.textContent = value;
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
