import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

/**
 * 模型配置：环境变量优先，其次本机 MiniMax 配置里的 custom_provider。
 * 密钥只在内存里用，不写进任何文件。
 */
export function loadConfig() {
  const env = process.env;
  const providerName = env.MINI_PROVIDER || 'commandcode';
  const configPath = env.MINI_CONFIG || path.join(os.homedir(), '.minimax', 'config.yaml');
  let baseURL = env.MINI_BASE_URL;
  let apiKey = env.MINI_API_KEY;
  let model = env.MINI_MODEL;

  if (!baseURL || !apiKey || !model) {
    if (!fs.existsSync(configPath)) {
      throw new Error('找不到模型配置：' + configPath + '\n请设置 MINI_BASE_URL、MINI_API_KEY、MINI_MODEL。');
    }
    const cfg = YAML.parse(fs.readFileSync(configPath, 'utf8'));
    const provider = cfg?.custom_provider?.[providerName];
    if (!provider) {
      const names = Object.keys(cfg?.custom_provider || {});
      throw new Error('配置里没有服务商 "' + providerName + '"。可用：' + (names.join(', ') || '(无)'));
    }
    baseURL = baseURL || provider.options?.baseURL;
    apiKey = apiKey || provider.options?.apiKey;
    if (!model) {
      const models = Object.entries(provider.models || {}).filter(([, m]) => m?.enabled !== false);
      model = (models.find(([, m]) => m?.tool_call === true) || models[0] || [])[0];
    }
  }

  if (!baseURL || !apiKey || !model) {
    throw new Error('模型配置不完整：需要 baseURL、apiKey、model。');
  }
  return { baseURL: baseURL.replace(/\/+$/, ''), apiKey, model };
}
