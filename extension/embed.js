// 官网型对话框：网站一般用 X-Frame-Options 和 CSP frame-ancestors 禁止被别人嵌入。
// 这条规则只在下面三个条件同时满足时，去掉这两个响应头：
// 1. 请求的是用户加过的网站（requestDomains，含子域名）；
// 2. 是一个 iframe 页面（sub_frame）；
// 3. 不属于任何标签页（tabIds: [-1]）。侧边栏不是标签页，普通网页都在标签页里，
//    所以普通标签页和别的网页嵌这些网站，保护一点不变。
// shortcut: 别的扩展自己的侧边栏/弹窗也不属于标签页，它们嵌同一个网站时也会被放开；
// 只有用户在本插件加过的网站才会这样。
export function embedRules(hosts) {
  if (!hosts.length) return [];
  return [
    {
      id: 1,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        responseHeaders: [
          { header: 'x-frame-options', operation: 'remove' },
          { header: 'content-security-policy', operation: 'remove' },
        ],
      },
      condition: { requestDomains: hosts, resourceTypes: ['sub_frame'], tabIds: [-1] },
    },
  ];
}
