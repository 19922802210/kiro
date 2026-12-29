// “信任”档的判断（纯函数，可单独测）。原则：只有已知安全的几类才自动做，其余一律问；危险词只是多加一道，不是唯一防线。
// 输入 info 来自 inspect.js（点击那一刻页面里的真实情况）。返回 { auto, reason }。
// shortcut: 同形字（西里尔字母等）认不出，只能靠“只有白名单才自动”兜底；要加固就加字符映射表。

export const MAX_AUTO = 10; // 信任档每轮最多自动做的步数，之后每步问

const DANGER = [
  // 中文
  '付款', '支付', '结算', '下单', '购买', '提交订单', '删除', '移除', '清空', '注销', '销毁', '发送', '发布', '转发', '提交', '确认', '同意', '接受',
  '授权', '允许', '登录', '登陆', '注册', '转账', '汇款', '提现', '订阅', '续费', '开通', '取消订阅', '绑定', '解绑', '修改密码', '安装', '下载', '付费', '充值', '打赏', '报名', '预约',
  // 英文（比较前已去空格并转小写）
  'pay', 'buy', 'purchase', 'checkout', 'placeorder', 'order', 'delete', 'remove', 'erase', 'send', 'post', 'publish', 'share', 'submit', 'confirm',
  'agree', 'accept', 'authorize', 'allow', 'grant', 'approve', 'signin', 'login', 'logon', 'signup', 'register', 'transfer', 'withdraw', 'subscribe', 'renew',
  'unsubscribe', 'install', 'download', 'deploy', 'merge', 'donate', 'reset',
];
// 中性确认词：单独出现看不出会做什么，一律问
const NEUTRAL = new Set(['ok', 'yes', 'continue', 'proceed', 'done', 'go', '确定', '继续', '是', '好', '好的', '行', '完成', '知道了']);
const PAGING = /^(下一页|下页|上一页|上页|前一页|后一页|翻页|nextpage|next|previouspage|previous|prev|›|»|‹|«|>|<|\d{1,3})$/;
const URL_KEYS = /^(url|u|uri|redirect|redir|redirect_?uri|next|goto|return|return_?url|continue|dest|destination|target|link|to|out|jump)$/i;
const FILE_EXT = /\.(zip|rar|7z|exe|msi|dmg|apk|pkg|deb|iso|pdf|docx?|xlsx?|pptx?|csv|torrent)$/i;

// 去零宽/格式字符，全角转半角（NFKC），去所有空白，转小写
export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[\p{Cf}\u00AD]/gu, '')
    .replace(/\s+/gu, '')
    .toLowerCase();
}

export function hasDanger(texts) {
  for (const t of Object.values(texts)) {
    const n = normalizeText(t);
    if (n && DANGER.some((w) => n.includes(w))) return true;
  }
  return false;
}

export function originOf(url) {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol) ? u.origin : '';
  } catch {
    return '';
  }
}

function urlParamTrouble(u) {
  const pairs = [...u.searchParams.entries()];
  if (u.hash.includes('://')) return true;
  return pairs.some(([k, v]) => (v && URL_KEYS.test(k)) || /:\/\//.test(v) || v.startsWith('//') || /^(javascript|data):/i.test(v));
}

const ask = (reason) => ({ auto: false, reason });
const auto = (reason) => ({ auto: true, reason });

/**
 * @param {object|null} info inspect.js 的结果
 * @param {{name:string, args:object, trusted:Set<string>, userMessage:string}} ctx
 */
export function judge(info, { name, args = {}, trusted, userMessage = '' }) {
  if (!info) return ask('找不到这个元素');
  // 新工具（悬停、选下拉、其余按键）默认都问；只有「本站搜索框里按回车」算本站搜索
  if (!['click', 'type_text', 'press_key'].includes(name)) return ask('这类操作默认要问');
  if (!trusted.has(info.origin)) return ask('这个网站还没有被信任');
  // 在框架里：顶层网页和框架的源都受信任才算
  if (info.topOrigin !== undefined && !trusted.has(info.topOrigin)) return ask('顶层网页还没有被信任');
  if (info.sensitive) return ask('像密码、卡号、证件号、验证码的框');
  if (info.inDialog) return ask('在弹窗里');
  const t = info.texts;
  if (hasDanger(t)) return ask('文字里有付款/删除/发送/提交/登录等词');

  if (name === 'press_key') {
    const f = info.form;
    if (String(args.key) !== 'Enter' || !info.searchField || !f) return ask('只有在本站搜索框里按回车才自动');
    if (f.method === 'get' && originOf(f.action) === info.origin && !f.hasPassword && f.fields === 1) return auto('本站搜索框按回车（同源 GET）');
    return ask('表单不是同源 GET 搜索');
  }

  if (name === 'type_text') {
    const text = String(args.text ?? '');
    if (!info.plainField) return ask('不是普通文本框（下拉、可编辑区域等一律问）');
    if (!text.trim() || text.length > 200) return ask('输入为空或太长');
    if (!userMessage.includes(text)) return ask('要输入的字不在你这条消息里');
    if (/\d{13,19}/.test(text.replace(/[\s-]/g, '')) || /\d{17}[\dXx]/.test(text)) return ask('输入像卡号或证件号');
    return auto('普通文本框，输入的字来自你的消息');
  }

  // click
  const seen = [t.visible, t.aria, t.labelledby, t.title, t.value, t.alt, t.labels, t.before, t.after].some((x) => normalizeText(x));
  if (!seen) return ask('没有文字，看不出用途');
  if (t.visible.length >= 5000) return ask('文字太长');
  const label = normalizeText(t.aria || t.visible || t.value || t.title);
  const all = [t.visible, t.aria, t.labelledby, t.title, t.value, t.alt].map(normalizeText);
  if (all.some((x) => NEUTRAL.has(x))) return ask('只有“确定/继续/OK”这类词，看不出用途');

  if (info.href) {
    let u;
    try {
      u = new URL(info.href);
    } catch {
      return ask('网址看不懂');
    }
    if (!['http:', 'https:'].includes(u.protocol)) return ask('不是普通网页链接');
    if (u.origin !== info.origin) return ask('去别的网站');
    if (u.username || u.password) return ask('网址带用户名');
    if (info.target && !['_self', ''].includes(info.target)) return ask('会开新窗口');
    if (info.download || FILE_EXT.test(u.pathname)) return ask('像是下载');
    if (urlParamTrouble(u)) return ask('网址里带跳转参数');
    return auto('同源普通链接');
  }
  if (info.role === 'tab') return auto('标签页');
  if (info.expanded) return auto('展开/折叠');
  if (info.submitLike) {
    const f = info.form;
    if (f && f.method === 'get' && originOf(f.action) === info.origin && f.onlyField && f.onlyField !== 'self' && ['search', 'text', 'input'].includes(f.onlyField) && !f.hasPassword && info.target !== '_blank') {
      return auto('同源 GET 搜索');
    }
    return ask('表单提交，不是同源 GET 搜索');
  }
  if (PAGING.test(label) && (info.tag === 'button' || info.role === 'button') && !info.form) return auto('翻页');
  return ask('不在自动白名单里');
}
