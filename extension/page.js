// 这两个函数会被注入到网页里运行，所以必须自包含，不能引用外部变量。
// 它们依赖先注入的 guard.js（银行卡保护，放在 globalThis.__xd）。

// 框里已填的内容一律不读，只说“已填/空”。正文里的卡号遮掉。
export function readPage() {
  const xd = globalThis.__xd;
  if (!xd) throw new Error('页面保护没有加载，已停止读取');
  document.querySelectorAll('[data-xd-ref]').forEach((el) => el.removeAttribute('data-xd-ref'));
  const typing = 'input,textarea,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]';
  const selector = `a[href],button,summary,select,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],${typing}`;
  // label 里的文字，不含里面框的内容（textarea 和 select 的 textContent 就是它们的内容）
  const labelText = (node) => {
    if (!node) return '';
    let out = '';
    for (const c of node.childNodes) {
      if (c.nodeType === 3) out += c.textContent;
      else if (c.nodeType === 1 && !c.matches(typing + ',select')) out += labelText(c);
    }
    return out;
  };
  const elements = [];
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= 200) break;
    // 可编辑区域里的子元素不单独列出
    if (el.parentElement?.closest('[contenteditable]:not([contenteditable=false])')) continue;
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!box.width || !box.height || style.visibility === 'hidden') continue;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') continue;
    const isTyping = el.matches(typing) && !['checkbox', 'radio', 'submit', 'button', 'image', 'reset', 'file', 'range', 'color'].includes(type);
    const ref = String(elements.length + 1);
    el.setAttribute('data-xd-ref', ref);
    const label =
      el.getAttribute('aria-label') ||
      labelText(el.labels?.[0]) ||
      el.getAttribute('placeholder') ||
      (isTyping || el.tagName === 'SELECT' ? '' : el.innerText) ||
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
    if (isTyping) {
      const value = el.isContentEditable || !('value' in el) ? el.textContent : el.value;
      item.filled = String(value || '').trim() ? '已填' : '空';
      if (xd.isBlocked(el)) item.note = '银行卡相关，不能填';
    } else if (el.tagName === 'SELECT') {
      item.options = [...el.options].slice(0, 50).map((o) => xd.scrub(o.text));
      // 选中的是哪一项不告诉模型（是用户自己选的内容），只说选没选
      item.chosen = el.selectedIndex >= 0 && el.value !== '' ? '已选' : '未选';
    } else if (type === 'checkbox' || type === 'radio') {
      item.checked = el.checked;
    }
    elements.push(item);
  }
  // 读正文前，先把多行框、下拉框和可编辑区域暂时藏起来，正文里就不会带上里面写的内容
  const hidden = [...document.querySelectorAll('textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox]')].map((el) => [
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
  return { title: xd.scrub(document.title), url: xd.scrub(location.href), text: xd.scrub(text.slice(0, 8000)), elements };
}
// 信任档：按编号取元素，返回它此刻的真实情况（inspect.js 提供）
export function inspectPage(ref) {
  const el = document.querySelector(`[data-xd-ref="${CSS.escape(String(ref))}"]`);
  return el && globalThis.__xdInspect ? globalThis.__xdInspect(el) : null;
}
// expectSig：信任档自动执行时传入；此刻元素的情况和判断时不完全一样，就不动手。
export function actOnPage(action, ref, value, expectHref, expectSig) {
  if (action === 'scroll') {
    window.scrollBy(0, (value === 'up' ? -1 : 1) * window.innerHeight * 0.8);
    return { ok: true };
  }
  const xd = globalThis.__xd;
  if (!xd) return { error: '页面保护没有加载，已停止操作' };
  const el = document.querySelector(`[data-xd-ref="${CSS.escape(String(ref))}"]`);
  if (!el) return { error: '找不到这个元素，请重新读网页' };
  // 键顺序可能被传输改过，所以按排好序的键比较
  const stable = (o) => (o && typeof o === 'object' ? `{${Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',')}}` : JSON.stringify(o));
  if (expectSig && stable(globalThis.__xdInspect?.(el) ?? null) !== stable(JSON.parse(expectSig))) {
    return { changed: true, error: '这个元素在检查之后变了，没有动手' };
  }
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') return { error: '不允许操作密码框' };
  // 网页自己的脚本可能给卡号框也贴上 ref，所以这里再查一遍
  if (action === 'type') {
    if (xd.hasCard(value ?? '')) return { error: '不允许写入像银行卡号的内容' };
    if (xd.isBlocked(el)) return { error: '不允许操作银行卡相关的框' };
  }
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
