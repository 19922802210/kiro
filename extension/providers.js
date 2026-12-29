// 服务商预设。地址和模型名来自各家官方文档；文档里没有明确的就留空，让用户自己填。
// 核对日期：2026-12-29。文档会变，如果测试连接报 404，请对照官方文档。
export const PROVIDERS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    docs: 'https://api-docs.deepseek.com/' },
  { id: 'kimi', name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro',
    docs: 'https://platform.kimi.com/docs/guide/start-using-kimi-api' },
  { id: 'qwen', name: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: '',
    hint: '百炼的模型名请到官方模型列表里复制。密钥要和地域一致，北京地域用这个地址。',
    docs: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope' },
  { id: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.4',
    docs: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: '',
    hint: '模型名请到 OpenAI 官方模型页复制，要选支持工具调用的聊天模型。',
    docs: 'https://platform.openai.com/docs/models' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '',
    hint: '模型名在 openrouter.ai/models 里复制，格式像 厂商/模型名。',
    docs: 'https://openrouter.ai/docs/quickstart' },
  { id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-helium',
    docs: 'https://aistudio.google.com/docs/openai' },
  { id: 'mimo', name: '小米 MiMo（按量付费）', baseUrl: 'https://api.xiaomimimo.com/v1', model: 'mimo-v2.6-flash',
    docs: 'https://mimo.mi.com/docs/en-US/quick-start/summary/first-api-call.md' },
  { id: 'custom', name: '自定义（任何 OpenAI 兼容接口）', baseUrl: '', model: '' },
];

// 小米订阅（Token Plan）：地址含 token-plan，或密钥以 tp- / ttp- 开头。只提示，不拦。
export function isMimoPlan({ baseUrl = '', apiKey = '' }) {
  return /token-plan/i.test(baseUrl) || /^\s*t?tp-/i.test(apiKey);
}

// 官网型对话框的预设。核对日期：2026-12-29。
export const SITES = [
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/app' },
  { id: 'mimo', name: '小米 MiMo', url: 'https://mimo.mi.com/studio/' },
];
