// 这两个函数会被注入到网页里运行，所以必须自包含，不能引用外部变量。

export function readPage() {
  document.querySelectorAll('[data-xd-ref]').forEach((el) => el.removeAttribute('data-xd-ref'));
  const selector = 'a[href],button,input,textarea,select,[role=button],[role=link],[role=tab],[contenteditable=true]';
  const elements = [];
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= 200) break;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!box.width || !box.height || style.visibility === 'hidden') continue;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') continue;
    if ((el.getAttribute('autocomplete') || '').startsWith('cc-')) continue;
    const ref = String(elements.length + 1);
    el.setAttribute('data-xd-ref', ref);
    const label =
      el.getAttribute('aria-label') ||
      el.labels?.[0]?.innerText ||
      el.getAttribute('placeholder') ||
      el.innerText ||
      (type === 'submit' || type === 'button' ? el.value : '') ||
      el.getAttribute('name') ||
      el.getAttribute('title') ||
      '';
    const item = { ref, tag: el.tagName.toLowerCase(), label: label.trim().replace(/\s+/g, ' ').slice(0, 80) };
    if (type) item.type = type;
    if (el.tagName === 'SELECT') item.options = [...el.options].slice(0, 50).map((o) => o.text);
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') item.value = String(el.value).slice(0, 80);
    elements.push(item);
  }
  return {
    title: document.title,
    url: location.href,
    text: (document.body?.innerText || '').slice(0, 8000),
    elements,
  };
}

export function actOnPage(action, ref, value) {
  if (action === 'scroll') {
    window.scrollBy(0, (value === 'up' ? -1 : 1) * window.innerHeight * 0.8);
    return { ok: true };
  }
  const el = document.querySelector(`[data-xd-ref="${CSS.escape(String(ref))}"]`);
  if (!el) return { error: '找不到这个元素，请重新读网页' };
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') return { error: '不允许操作密码框' };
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
