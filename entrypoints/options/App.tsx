import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_HIGH_RISK_DOMAINS,
  DEFAULT_PREFERENCES,
  DEFAULT_USER_SETTINGS,
} from '../../src/constants/defaults';
import { sendBackgroundMessage } from '../../src/core/messaging';
import { normalizeDomainRule } from '../../src/core/session-engine';
import {
  getUserSettings,
  onUserSettingsChanged,
  updateUserSettings,
} from '../../src/core/storage';
import type { TestConnectionResult } from '../../src/types/messages';
import type {
  ApiConfig,
  HighRiskSiteRule,
  UserPreferences,
} from '../../src/types/state';

type ProviderPresetId =
  | 'openai'
  | 'gemini'
  | 'deepseek'
  | 'openrouter'
  | 'custom';

interface ProviderPreset {
  id: ProviderPresetId;
  label: string;
  baseUrl: string;
  defaultModel: string;
}

const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
  {
    id: 'gemini',
    label: 'Gemini OpenAI-Compat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
  },
  {
    id: 'custom',
    label: '自定义（OpenAI 兼容接口）',
    baseUrl: '',
    defaultModel: '',
  },
];

function detectPresetId(baseUrl: string): ProviderPresetId {
  const normalized = baseUrl.trim().replace(/\/+$/g, '').toLowerCase();
  for (const preset of PROVIDER_PRESETS) {
    if (preset.id === 'custom') continue;
    if (preset.baseUrl.toLowerCase() === normalized) {
      return preset.id;
    }
  }
  return 'custom';
}

function parseFeedPathsInput(raw: string): string[] {
  const parts = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => (item.startsWith('/') ? item : `/${item}`));

  if (parts.length === 0) {
    return ['/'];
  }
  return Array.from(new Set(parts));
}

function clampPositiveSeconds(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(5, Math.min(3600, Math.round(value)));
}

export function App() {
  const [loaded, setLoaded] = useState(false);

  // 1. BYOK 模型配置状态
  const [presetId, setPresetId] = useState<ProviderPresetId>('openai');
  const [apiForm, setApiForm] = useState<ApiConfig>(DEFAULT_USER_SETTINGS.api);
  const [showApiKey, setShowApiKey] = useState(false);
  const [testingApi, setTestingApi] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(
    null,
  );

  // 2. 高危站点管理状态
  const [highRiskDomains, setHighRiskDomains] = useState<HighRiskSiteRule[]>(
    DEFAULT_USER_SETTINGS.highRiskDomains,
  );
  const [newDomainInput, setNewDomainInput] = useState('');
  const [newFeedPathsInput, setNewFeedPathsInput] = useState('/');
  const [domainError, setDomainError] = useState<string | null>(null);

  // 3. 隐私直通管理状态
  const [customPrivacyRules, setCustomPrivacyRules] = useState<string[]>(
    DEFAULT_USER_SETTINGS.customPrivacyRules,
  );
  const [newPrivacyInput, setNewPrivacyInput] = useState('');
  const [privacyError, setPrivacyError] = useState<string | null>(null);

  // 4. 行为偏好状态
  const [preferences, setPreferences] = useState<UserPreferences>(
    DEFAULT_PREFERENCES,
  );

  // 保存反馈状态
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    void getUserSettings().then((settings) => {
      if (!mounted) return;
      setApiForm(settings.api);
      setPresetId(detectPresetId(settings.api.baseUrl));
      setHighRiskDomains(settings.highRiskDomains);
      setCustomPrivacyRules(settings.customPrivacyRules);
      setPreferences(settings.preferences);
      setLoaded(true);
    });

    const unsubscribe = onUserSettingsChanged((next) => {
      setHighRiskDomains(next.highRiskDomains);
      setCustomPrivacyRules(next.customPrivacyRules);
    });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const flashSaveNotice = (text: string) => {
    const timeStr = new Date().toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    setSaveNotice(`${text}（${timeStr}）`);
  };

  const handlePresetChange = (nextId: ProviderPresetId) => {
    setPresetId(nextId);
    setTestResult(null);
    if (nextId === 'custom') {
      return;
    }
    const found = PROVIDER_PRESETS.find((item) => item.id === nextId);
    if (!found) return;
    setApiForm((prev) => ({
      ...prev,
      baseUrl: found.baseUrl,
      model: found.defaultModel,
    }));
  };

  const handleBaseUrlChange = (value: string) => {
    setApiForm((prev) => ({ ...prev, baseUrl: value }));
    setPresetId(detectPresetId(value));
    setTestResult(null);
  };

  const handleTestConnection = async () => {
    setTestingApi(true);
    setTestResult(null);

    const response = await sendBackgroundMessage({
      type: 'TEST_API_CONNECTION',
      payload: {
        api: {
          mode: 'byok',
          baseUrl: apiForm.baseUrl.trim(),
          apiKey: apiForm.apiKey.trim(),
          model: apiForm.model.trim(),
        },
      },
    });

    setTestingApi(false);

    if (response.ok) {
      setTestResult(response.data);
    } else {
      setTestResult({
        connected: false,
        error: response.error,
      });
    }
  };

  const handleSaveAll = async (event?: FormEvent) => {
    event?.preventDefault();
    setSaving(true);

    const normalizedPrefs: UserPreferences = {
      gracePeriodSec: clampPositiveSeconds(
        preferences.gracePeriodSec,
        DEFAULT_PREFERENCES.gracePeriodSec,
      ),
      feedRecheckSec: clampPositiveSeconds(
        preferences.feedRecheckSec,
        DEFAULT_PREFERENCES.feedRecheckSec,
      ),
      softNudgeSec: clampPositiveSeconds(
        preferences.softNudgeSec,
        DEFAULT_PREFERENCES.softNudgeSec,
      ),
      snoozeSec: clampPositiveSeconds(
        preferences.snoozeSec,
        DEFAULT_PREFERENCES.snoozeSec,
      ),
      enableWrapUp: preferences.enableWrapUp,
    };

    const nextSettings = await updateUserSettings({
      api: {
        mode: 'byok',
        baseUrl: apiForm.baseUrl.trim(),
        apiKey: apiForm.apiKey.trim(),
        model: apiForm.model.trim(),
      },
      highRiskDomains,
      customPrivacyRules,
      preferences: normalizedPrefs,
    });

    setApiForm(nextSettings.api);
    setPreferences(nextSettings.preferences);
    setSaving(false);
    flashSaveNotice('全部设置已保存');
  };

  const handleAddHighRiskDomain = async () => {
    const cleaned = normalizeDomainRule(newDomainInput);
    if (!cleaned || !cleaned.includes('.') || cleaned.includes(' ')) {
      setDomainError('请输入有效的域名（如 reddit.com 或 v2ex.com）');
      return;
    }

    if (
      highRiskDomains.some(
        (rule) => normalizeDomainRule(rule.domain) === cleaned,
      )
    ) {
      setDomainError(`域名 ${cleaned} 已存在于列表中`);
      return;
    }

    const feedPaths = parseFeedPathsInput(newFeedPathsInput);
    const nextList: HighRiskSiteRule[] = [
      ...highRiskDomains,
      { domain: cleaned, feedPaths },
    ];

    setDomainError(null);
    setNewDomainInput('');
    setNewFeedPathsInput('/');
    setHighRiskDomains(nextList);
    await updateUserSettings({ highRiskDomains: nextList });
    flashSaveNotice(`已新增高危站点 ${cleaned}`);
  };

  const handleRemoveHighRiskDomain = async (domainToRemove: string) => {
    const nextList = highRiskDomains.filter(
      (rule) => rule.domain !== domainToRemove,
    );
    setHighRiskDomains(nextList);
    await updateUserSettings({ highRiskDomains: nextList });
    flashSaveNotice(`已移除高危站点 ${domainToRemove}`);
  };

  const handleRestoreDefaultDomains = async () => {
    const restored = DEFAULT_HIGH_RISK_DOMAINS.map((item) => ({
      domain: item.domain,
      feedPaths: [...item.feedPaths],
    }));
    setHighRiskDomains(restored);
    setDomainError(null);
    await updateUserSettings({ highRiskDomains: restored });
    flashSaveNotice('高危站点列表已恢复默认');
  };

  const handleAddPrivacyRule = async () => {
    const trimmed = newPrivacyInput.trim();
    if (!trimmed) {
      setPrivacyError('请输入域名或路径关键词（如 internal.corp 或 /admin）');
      return;
    }
    if (customPrivacyRules.includes(trimmed)) {
      setPrivacyError(`规则 "${trimmed}" 已存在`);
      return;
    }
    const nextRules = [...customPrivacyRules, trimmed];
    setPrivacyError(null);
    setNewPrivacyInput('');
    setCustomPrivacyRules(nextRules);
    await updateUserSettings({ customPrivacyRules: nextRules });
    flashSaveNotice(`已新增隐私直通规则 ${trimmed}`);
  };

  const handleRemovePrivacyRule = async (ruleToRemove: string) => {
    const nextRules = customPrivacyRules.filter((r) => r !== ruleToRemove);
    setCustomPrivacyRules(nextRules);
    await updateUserSettings({ customPrivacyRules: nextRules });
    flashSaveNotice(`已删除隐私直通规则 ${ruleToRemove}`);
  };

  if (!loaded) {
    return (
      <main className="mx-auto max-w-3xl px-6 py-12">
        <p className="text-sm text-slate-400">正在读取本地配置...</p>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400" />
            <span className="text-lg font-semibold tracking-tight text-slate-50">
              lock-in-pls
            </span>
            <span className="text-sm text-slate-400">扩展设置</span>
          </div>

          <div className="flex items-center gap-4">
            {saveNotice && (
              <span
                role="status"
                className="text-sm font-medium text-emerald-400 tabular-nums"
              >
                {saveNotice}
              </span>
            )}
            <button
              type="button"
              onClick={() => void handleSaveAll()}
              disabled={saving}
              className="cursor-pointer rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? '保存中...' : '保存配置'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl divide-y divide-slate-800/80 px-6 pb-20">
        {/* 1. BYOK 模型配置区 */}
        <section className="py-10">
          <h1 className="text-xl font-semibold tracking-tight text-slate-50">
            AI 模型接入（BYOK）
          </h1>
          <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-slate-400">
            使用你自己的 OpenAI 兼容接口驱动页面语义判断。密钥仅保存在本机浏览器存储中，只发往你填写的接口地址。
          </p>

          <form onSubmit={(e) => void handleSaveAll(e)} className="mt-6 space-y-5">
            <div className="grid gap-5 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="provider-preset"
                  className="block text-sm font-medium text-slate-200"
                >
                  服务商快捷预设
                </label>
                <select
                  id="provider-preset"
                  value={presetId}
                  onChange={(e) =>
                    handlePresetChange(e.target.value as ProviderPresetId)
                  }
                  className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
                >
                  {PROVIDER_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="api-model"
                  className="block text-sm font-medium text-slate-200"
                >
                  Model Name
                </label>
                <input
                  id="api-model"
                  type="text"
                  value={apiForm.model}
                  onChange={(e) => {
                    setApiForm((prev) => ({ ...prev, model: e.target.value }));
                    setTestResult(null);
                  }}
                  placeholder="例如 gpt-4o-mini / gemini-2.5-flash / deepseek-chat"
                  className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="api-base-url"
                className="block text-sm font-medium text-slate-200"
              >
                Base URL
              </label>
              <input
                id="api-base-url"
                type="url"
                value={apiForm.baseUrl}
                onChange={(e) => handleBaseUrlChange(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="api-key"
                className="block text-sm font-medium text-slate-200"
              >
                API Key
              </label>
              <div className="relative mt-1.5 flex items-center">
                <input
                  id="api-key"
                  type={showApiKey ? 'text' : 'password'}
                  value={apiForm.apiKey}
                  onChange={(e) => {
                    setApiForm((prev) => ({ ...prev, apiKey: e.target.value }));
                    setTestResult(null);
                  }}
                  placeholder="sk-..."
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg border border-slate-800 bg-slate-900 py-2.5 pr-20 pl-3.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey((prev) => !prev)}
                  className="absolute right-2 cursor-pointer rounded-md px-2.5 py-1 text-sm text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
                >
                  {showApiKey ? '隐藏' : '显示'}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testingApi}
                className="cursor-pointer rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-100 transition-colors duration-150 hover:border-slate-600 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {testingApi ? '测试连接中...' : '测试连接'}
              </button>

              {testResult && (
                <p
                  role="status"
                  className={`text-sm font-medium tabular-nums ${
                    testResult.connected ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {testResult.connected
                    ? `连接成功 · ${testResult.latencyMs}ms（${testResult.model}）`
                    : `${testResult.error}${
                        testResult.latencyMs !== undefined
                          ? ` · ${testResult.latencyMs}ms`
                          : ''
                      }`}
                </p>
              )}
            </div>
          </form>
        </section>

        {/* 2. 高危站点管理区 */}
        <section className="py-10">
          <div className="flex flex-wrap items-baseline justify-between gap-4">
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-slate-50">
                高危站点管理
              </h2>
              <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-slate-400">
                空闲状态下打开以下域名（含子域名）时自动弹出意图声明卡片；右侧路径标记为无限滚动信息流。
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleRestoreDefaultDomains()}
              className="cursor-pointer rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2 text-sm text-slate-300 transition-colors duration-150 hover:border-slate-700 hover:text-slate-100"
            >
              恢复默认
            </button>
          </div>

          <div className="mt-6 grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
            <input
              type="text"
              value={newDomainInput}
              onChange={(e) => {
                setNewDomainInput(e.target.value);
                if (domainError) setDomainError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleAddHighRiskDomain();
                }
              }}
              placeholder="新增主域名，例如 reddit.com"
              aria-label="新增高危域名"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
            <input
              type="text"
              value={newFeedPathsInput}
              onChange={(e) => setNewFeedPathsInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleAddHighRiskDomain();
                }
              }}
              placeholder="信息流路径（逗号分隔），默认 /"
              aria-label="信息流路径"
              className="rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void handleAddHighRiskDomain()}
              className="cursor-pointer rounded-lg bg-slate-800 px-4 py-2.5 text-sm font-medium text-slate-100 transition-colors duration-150 hover:bg-slate-700"
            >
              新增域名
            </button>
          </div>

          {domainError && (
            <p className="mt-2 text-sm text-rose-400">{domainError}</p>
          )}

          <ul className="mt-5 divide-y divide-slate-800/80 rounded-xl border border-slate-800/90 bg-slate-900/50">
            {highRiskDomains.length === 0 ? (
              <li className="px-4 py-6 text-center text-sm text-slate-400">
                暂无高危站点配置，可新增自定义域名或点击右上角「恢复默认」。
              </li>
            ) : (
              highRiskDomains.map((rule) => (
                <li
                  key={rule.domain}
                  className="flex items-center justify-between gap-4 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <span className="text-sm font-medium text-slate-100">
                      {rule.domain}
                    </span>
                    <span className="ml-3 text-sm text-slate-400">
                      信息流路径：{rule.feedPaths.join(' , ') || '/'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRemoveHighRiskDomain(rule.domain)}
                    className="cursor-pointer rounded-md px-2.5 py-1 text-sm text-slate-400 transition-colors duration-150 hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    删除
                  </button>
                </li>
              ))
            )}
          </ul>
        </section>

        {/* 3. 隐私直通管理区 */}
        <section className="py-10">
          <h2 className="text-xl font-semibold tracking-tight text-slate-50">
            隐私直通保护
          </h2>
          <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-slate-400">
            命中隐私直通层的页面始终执行「零正文读取、零模型上传、零拦截打扰」。
          </p>

          <div className="mt-5 rounded-xl border border-slate-800/90 bg-slate-900/40 px-4 py-4 text-sm leading-relaxed text-slate-300">
            <p className="font-medium text-slate-200">已内置核心敏感保护（默认永久生效）：</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-400">
              <li>浏览器内部协议与本地文件（chrome://、edge://、about:、file://）</li>
              <li>本地开发与局域网地址（localhost、127.0.0.1、*.local、192.168.*、10.*）</li>
              <li>主流邮箱、网银与支付平台（Gmail、Outlook、QQ/163 邮箱、支付宝、微信支付、Stripe、PayPal 及商业银行）</li>
              <li>统一身份登录与支付结算路径（login.*、auth.*、sso.* 及路径含 /login、/oauth、/checkout、/payment）</li>
            </ul>
          </div>

          <div className="mt-6 flex gap-3">
            <input
              type="text"
              value={newPrivacyInput}
              onChange={(e) => {
                setNewPrivacyInput(e.target.value);
                if (privacyError) setPrivacyError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleAddPrivacyRule();
                }
              }}
              placeholder="新增自定义跳过域名或路径关键词（如 internal.corp.com 或 /admin）"
              aria-label="新增自定义隐私规则"
              className="flex-1 rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void handleAddPrivacyRule()}
              className="cursor-pointer rounded-lg bg-slate-800 px-4 py-2.5 text-sm font-medium text-slate-100 transition-colors duration-150 hover:bg-slate-700"
            >
              新增规则
            </button>
          </div>

          {privacyError && (
            <p className="mt-2 text-sm text-rose-400">{privacyError}</p>
          )}

          {customPrivacyRules.length > 0 ? (
            <ul className="mt-4 divide-y divide-slate-800/80 rounded-xl border border-slate-800/90 bg-slate-900/50">
              {customPrivacyRules.map((rule) => (
                <li
                  key={rule}
                  className="flex items-center justify-between gap-4 px-4 py-2.5"
                >
                  <span className="text-sm text-slate-200">{rule}</span>
                  <button
                    type="button"
                    onClick={() => void handleRemovePrivacyRule(rule)}
                    className="cursor-pointer rounded-md px-2.5 py-1 text-sm text-slate-400 transition-colors duration-150 hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    删除
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-4 text-sm text-slate-500">
              当前未添加额外的自定义隐私跳过规则。
            </p>
          )}
        </section>

        {/* 4. 行为偏好区 */}
        <section className="py-10">
          <h2 className="text-xl font-semibold tracking-tight text-slate-50">
            检测与提醒偏好
          </h2>
          <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-slate-400">
            调节宽限期、信息流重检与提醒节奏，修改后点击保存立即生效。
          </p>

          <div className="mt-6 grid gap-5 sm:grid-cols-2">
            <div>
              <label
                htmlFor="pref-grace"
                className="block text-sm font-medium text-slate-200"
              >
                首页 / 搜索过渡宽限期（秒）
              </label>
              <input
                id="pref-grace"
                type="number"
                min={5}
                max={600}
                value={preferences.gracePeriodSec}
                onChange={(e) =>
                  setPreferences((prev) => ({
                    ...prev,
                    gracePeriodSec: Number(e.target.value),
                  }))
                }
                className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="pref-recheck"
                className="block text-sm font-medium text-slate-200"
              >
                信息流滚动重检周期（秒）
              </label>
              <input
                id="pref-recheck"
                type="number"
                min={10}
                max={600}
                value={preferences.feedRecheckSec}
                onChange={(e) =>
                  setPreferences((prev) => ({
                    ...prev,
                    feedRecheckSec: Number(e.target.value),
                  }))
                }
                className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="pref-nudge"
                className="block text-sm font-medium text-slate-200"
              >
                软提醒缓冲倒计时（秒）
              </label>
              <input
                id="pref-nudge"
                type="number"
                min={5}
                max={300}
                value={preferences.softNudgeSec}
                onChange={(e) =>
                  setPreferences((prev) => ({
                    ...prev,
                    softNudgeSec: Number(e.target.value),
                  }))
                }
                className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="pref-snooze"
                className="block text-sm font-medium text-slate-200"
              >
                「再看一会儿」Snooze 时长（秒）
              </label>
              <input
                id="pref-snooze"
                type="number"
                min={30}
                max={1800}
                value={preferences.snoozeSec}
                onChange={(e) =>
                  setPreferences((prev) => ({
                    ...prev,
                    snoozeSec: Number(e.target.value),
                  }))
                }
                className="mt-1.5 w-full rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-6 flex items-center justify-between rounded-xl border border-slate-800/90 bg-slate-900/50 px-4 py-3.5">
            <div>
              <p className="text-sm font-medium text-slate-100">
                完成任务时开启收尾沉淀弹窗
              </p>
              <p className="mt-0.5 text-sm text-slate-400">
                结束专注时记录一句话结论与正事参考链接（将在 Phase 4 启用导出）。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preferences.enableWrapUp}
              onClick={() =>
                setPreferences((prev) => ({
                  ...prev,
                  enableWrapUp: !prev.enableWrapUp,
                }))
              }
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-150 ${
                preferences.enableWrapUp ? 'bg-emerald-500' : 'bg-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white transition-transform duration-150 ${
                  preferences.enableWrapUp ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          <div className="mt-6 flex items-center gap-4">
            <button
              type="button"
              onClick={() => void handleSaveAll()}
              disabled={saving}
              className="cursor-pointer rounded-lg bg-emerald-500 px-5 py-2.5 text-sm font-medium text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? '保存中...' : '保存全部设置'}
            </button>
            {saveNotice && (
              <span className="text-sm font-medium text-emerald-400 tabular-nums">
                {saveNotice}
              </span>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
