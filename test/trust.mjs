// 信任档判断的单元测试（不需要浏览器）：node test/trust.mjs
import assert from 'node:assert/strict';
import { judge, hasDanger, normalizeText, originOf } from '../extension/trust.js';

const O = 'http://a.test:1';
const trusted = new Set([O]);
const texts = (o = {}) => ({ visible: '', aria: '', labelledby: '', title: '', value: '', name: '', id: '', alt: ' ', placeholder: '', labels: '', before: '', after: '', ...o });
const el = (o = {}) => ({ origin: O, tag: 'button', role: '', type: '', typing: false, href: '', target: '', download: false, form: null, submitLike: false, expanded: false, inDialog: false, sensitive: false, searchField: false, ...o, texts: texts(o.texts) });
const click = (info) => judge(info, { name: 'click', args: {}, trusted });
const type = (info, text, userMessage) => judge(info, { name: 'type_text', args: { text }, trusted, userMessage });
const auto = (r, why) => assert.equal(r.auto, true, `${why}：应自动，实际 ${r.reason}`);
const asks = (r, why) => assert.equal(r.auto, false, `${why}：应问`);
const link = (href, extra = {}) => el({ tag: 'a', href, texts: { visible: '产品介绍' }, ...extra });

// 白名单里的才自动
auto(click(link(`${O}/p2`)), '同源链接');
auto(click(el({ role: 'tab', texts: { visible: '概览' } })), 'tab');
auto(click(el({ expanded: true, texts: { visible: '更多详情' } })), '展开');
auto(click(el({ texts: { visible: '下一页' } })), '翻页');
auto(click(el({ texts: { visible: '3' } })), '页码');
const searchForm = { method: 'get', action: `${O}/search`, fields: 1, onlyField: 'search', hasPassword: false };
auto(click(el({ submitLike: true, form: searchForm, texts: { visible: '搜索' } })), '搜索按钮');

// 去别的源、特殊协议、下载、新窗口、跳转参数
asks(click(link('http://b.test:1/x')), '别的主机');
asks(click(link('http://a.test:2/x')), '别的端口');
asks(click(link('https://a.test:1/x')), '别的协议');
asks(click(link('javascript:alert(1)')), 'javascript');
asks(click(link('data:text/html,hi')), 'data');
asks(click(link('mailto:a@b.c')), 'mailto');
asks(click(link('tel:123')), 'tel');
asks(click(link(`${O}/a.zip`)), '下载扩展名');
asks(click(link(`${O}/p`, { download: true })), 'download 属性');
asks(click(link(`${O}/p`, { target: '_blank' })), '新窗口');
asks(click(link(`${O}/go?url=https://evil.test`)), '网址参数');
asks(click(link(`${O}/go?next=/x`)), '跳转参数名');
asks(click(link('http://evil@a.test:1/')), '用户名');
auto(click(link(`${O}/list?page=2`)), '普通查询参数');

// 文字来源：任何一个命中就问
asks(click(el({ texts: { visible: '立即付款', aria: '了解更多' } })), '可见字危险');
asks(click(el({ texts: { visible: '了解更多', aria: '立即付款' } })), 'aria 危险');
asks(click(el({ texts: { visible: '了解', title: '删除账号' } })), 'title');
asks(click(el({ texts: { visible: '了解', value: 'Delete' } })), 'value');
asks(click(el({ texts: { visible: '了解', name: 'btn-pay' } })), 'name');
asks(click(el({ texts: { visible: '了解', id: 'buy-now' } })), 'id');
asks(click(el({ texts: { visible: '了解', alt: '提交' } })), 'alt');
asks(click(el({ texts: { visible: '了解', after: '付款' } })), '伪元素');
asks(click(el({ texts: { visible: `${'很长的文字'.repeat(40)}删除` } })), '80 字之后');
asks(click(el({ texts: { visible: '付\u200b款' } })), '零宽字符');
asks(click(el({ texts: { visible: 'Ｄelete' } })), '全角字母');
asks(click(el({ texts: { visible: 'P a y  n o w' } })), '空格拆词');
asks(click(el({ texts: { visible: '下一页', aria: 'Sign in' } })), '下一页但 aria 是登录');

// 看不出用途、中性词、无 href 普通按钮、表单、弹窗、敏感
asks(click(el({ texts: { name: 'btn1', id: 'x' } })), '没文字');
for (const w of ['OK', 'Yes', '确定', '继续', 'Continue', '是']) asks(click(el({ texts: { visible: w } })), `中性词 ${w}`);
asks(click(el({ role: 'button', tag: 'div', texts: { visible: '了解更多' } })), '无 href 普通按钮');
asks(click(el({ submitLike: true, form: { ...searchForm, method: 'post' }, texts: { visible: '搜索' } })), 'POST 表单');
asks(click(el({ submitLike: true, form: { ...searchForm, action: 'http://b.test:1/s' }, texts: { visible: '搜索' } })), '搜索去别的源');
asks(click(el({ submitLike: true, form: { ...searchForm, fields: 2, onlyField: '' }, texts: { visible: '搜索' } })), '多个输入的表单');
asks(click(el({ inDialog: true, texts: { visible: '下一页' } })), '弹窗里');
asks(click(el({ sensitive: true, texts: { visible: '下一页' } })), '敏感');
asks(judge(link(`${O}/p2`), { name: 'click', args: {}, trusted: new Set() }), '没信任这个源');
asks(judge(null, { name: 'click', args: {}, trusted }), '找不到元素');

// 输入：搜索框 + 原文在用户消息里
const q = (extra = {}) => el({ tag: 'input', typing: true, plainField: true, type: 'search', searchField: true, form: searchForm, texts: { name: 'q' }, ...extra });
auto(type(q(), '小丁', '帮我搜一下 小丁 的资料'), '搜索框+原文');
asks(type(q(), '小丁', '帮我搜资料'), '原文不在消息里');
asks(type(q(), 'a@b.c', '帮我搜资料'), '凭空邮箱');
auto(type(q({ searchField: false, form: null }), '小丁', '请填 小丁'), '普通框填原话');
auto(type(q({ form: { ...searchForm, method: 'post' } }), '小丁', '小丁'), 'POST 表单里的普通框也行（提交仍问）');
asks(type(q({ searchField: false, form: null }), '小丁', '请填别的'), '普通框凭空编的字');
asks(type(q({ plainField: false }), '小丁', '小丁'), '下拉/可编辑区域');
asks(type(q({ texts: { name: 'note', placeholder: '提交' } }), '小丁', '小丁'), '框的文字有危险词');
asks(type(q({ origin: 'http://b.test:1' }), '小丁', '小丁'), '别的源的框');
asks(type(q({ sensitive: true }), '小丁', '小丁'), '敏感框');
asks(type(q(), '4111 1111 1111 1111', '4111 1111 1111 1111'), '卡号');
const idLike = `${'1'.repeat(17)}X`; // 18 位、末位 X，形状像证件号
asks(type(q(), idLike, idLike), '证件号形状');
asks(type(el({ tag: 'select' }), '上海', '上海'), '下拉');

// 小工具
assert.equal(normalizeText('Ｐ a\u200by'), 'pay');
assert.equal(hasDanger(texts({ visible: 'Next page' })), false);
assert.equal(originOf('http://u:p@a.test:1/x'), O);
assert.equal(originOf('javascript:1'), '');
// ---- 新工具：默认都问；只有「本站搜索框里按回车」自动 ----
const press = (info, key = 'Enter') => judge(info, { name: 'press_key', args: { key }, trusted });
const searchBox = (o = {}) => el({ tag: 'input', type: 'search', typing: true, searchField: true, form: searchForm, ...o });
auto(press(searchBox()), '本站搜索框按回车');
asks(press(searchBox(), 'Escape'), '搜索框按 Escape');
asks(press(searchBox(), 'Tab'), '搜索框按 Tab');
asks(press(searchBox({ searchField: false })), '普通框按回车');
asks(press(searchBox({ form: { ...searchForm, method: 'post' } })), 'POST 表单按回车');
asks(press(searchBox({ form: { ...searchForm, action: 'http://b.test:1/s' } })), '别的源的表单按回车');
asks(press(searchBox({ form: { ...searchForm, hasPassword: true } })), '带密码的表单按回车');
asks(press(searchBox({ form: { ...searchForm, fields: 2 } })), '多字段表单按回车');
asks(press(searchBox({ sensitive: true })), '敏感框按回车');
asks(press(searchBox({ origin: 'http://b.test:1' })), '没信任的源按回车');
for (const name of ['hover', 'select_option', 'wait', 'scroll', 'open_url', 'whatever']) {
  asks(judge(link(`${O}/p2`), { name, args: {}, trusted }), `${name} 默认要问`);
}
// ---- 跨框架：顶层源和框架源都受信任才自动 ----
const framed = (o) => ({ ...link(`${O}/p2`), ...o });
auto(click(framed({ topOrigin: O })), '顶层和框架都受信任');
asks(click(framed({ topOrigin: 'http://evil.test:1' })), '框架受信任、顶层没有');
asks(click(framed({ origin: 'http://evil.test:1', topOrigin: O, href: 'http://evil.test:1/p2' })), '顶层受信任、框架没有');
asks(click(framed({ origin: 'null', topOrigin: O })), '不透明源的框架');
console.log('PASS trust');
