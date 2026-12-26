import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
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
  HighRiskSitePolicy,
  HighRiskSiteRule,
  StartupPromptMode,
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

interface SavedFormBaseline {
  api: ApiConfig;
  preferences: UserPreferences;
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

const STARTUP_PROMPT_MODE_OPTIONS: ReadonlyArray<{
  mode: StartupPromptMode;
  label: string;
  description: string;
}> = [
  {
    mode: 'first_web_page',
    label: '首次访问网页弹出（默认）',
    description: '不打扰新标签页，冷启动后打开首个普通非隐私网页时弹出询问卡',
  },
  {
    mode: 'startup_page',
    label: '启动时打开一次询问页',
    description: '浏览器刚启动时打开一次独立毛玻璃询问页，绝不劫持平时 Cmd+T',
  },
  {
    mode: 'off',
    label: '关闭',
    description: '浏览器启动时不主动询问，仅按快捷键、工具栏或访问高危站触发',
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

function detectIsMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const navWithUAData = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const platformStr =
    navWithUAData.userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    '';
  return /Mac|iPhone|iPad|iPod/i.test(platformStr);
}

export function App() {
  const [loaded, setLoaded] = useState(false);

  // 1. BYOK 模型配置状态
  const [presetId, setPresetId] = useState<ProviderPresetId>('openai');
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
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
  const [newHomePolicy, setNewHomePolicy] =
    useState<HighRiskSitePolicy>('searchable_portal');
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

  // 已保存基线（用于准确计算未保存脏状态 isDirty）
  const [savedBaseline, setSavedBaseline] = useState<SavedFormBaseline>({
    api: DEFAULT_USER_SETTINGS.api,
    preferences: DEFAULT_PREFERENCES,
  });

  // 保存反馈状态
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [isMac] = useState(detectIsMacPlatform);
  const saveShortcutHint = isMac ? '按 ⌘S 也可保存' : '按 Ctrl+S 也可保存';

  useEffect(() => {
    let mounted = true;
    void getUserSettings().then((settings) => {
      if (!mounted) return;
      setApiForm(settings.api);
      setPresetId(detectPresetId(settings.api.baseUrl));
      setHighRiskDomains(settings.highRiskDomains);
      setCustomPrivacyRules(settings.customPrivacyRules);
      setPreferences(settings.preferences);
      setSavedBaseline({
        api: settings.api,
        preferences: settings.preferences,
      });
      setLoaded(true);
    });

    const unsubscribe = onUserSettingsChanged((next) => {
      setHighRiskDomains(next.highRiskDomains);
      setCustomPrivacyRules(next.customPrivacyRules);
      // 同步其他页面拖拽更新的 pillCorner，避免保存设置时回滚用户最新停靠角落或误判脏状态
      const nextCorner = next.preferences.pillCorner ?? 'bottom-right';
      setPreferences((prev) =>
        prev.pillCorner === nextCorner
          ? prev
          : { ...prev, pillCorner: nextCorner },
      );
      setSavedBaseline((prev) =>
        prev.preferences.pillCorner === nextCorner
          ? prev
          : {
              ...prev,
              preferences: { ...prev.preferences, pillCorner: nextCorner },
            },
      );
    });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const isApiDirty = useMemo(() => {
    if (!loaded) return false;
    return (
      apiForm.baseUrl.trim() !== savedBaseline.api.baseUrl.trim() ||
      apiForm.apiKey.trim() !== savedBaseline.api.apiKey.trim() ||
      apiForm.model.trim() !== savedBaseline.api.model.trim()
    );
  }, [apiForm, loaded, savedBaseline.api]);

  const isPrefsDirty = useMemo(() => {
    if (!loaded) return false;
    return (
      preferences.gracePeriodSec !== savedBaseline.preferences.gracePeriodSec ||
      preferences.feedRecheckSec !== savedBaseline.preferences.feedRecheckSec ||
      preferences.softNudgeSec !== savedBaseline.preferences.softNudgeSec ||
      preferences.snoozeSec !== savedBaseline.preferences.snoozeSec ||
      preferences.enableWrapUp !== savedBaseline.preferences.enableWrapUp ||
      (preferences.startupPromptMode ?? 'first_web_page') !==
        (savedBaseline.preferences.startupPromptMode ?? 'first_web_page')
    );
  }, [loaded, preferences, savedBaseline.preferences]);

  const isDirty = isApiDirty || isPrefsDirty;

  // 有未保存修改时关闭/刷新标签页进行浏览器原生提醒
  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isDirty]);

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
    setSaveNotice(null);

    if (nextId === 'custom') {
      setPresetNotice(
        '已切换至自定义兼容接口，请填写完整的 Base URL 与模型名称。',
      );
      return;
    }

    const found = PROVIDER_PRESETS.find((item) => item.id === nextId);
    if (!found) return;
    setApiForm((prev) => ({
      ...prev,
      baseUrl: found.baseUrl,
      model: found.defaultModel,
    }));
    setPresetNotice(
      `已填入 ${found.label} 默认接口与推荐模型（${found.defaultModel}），填入 API Key 后点击「保存配置」即可生效。`,
    );
  };

  const handleBaseUrlChange = (value: string) => {
    setApiForm((prev) => ({ ...prev, baseUrl: value }));
    setPresetId(detectPresetId(value));
    setTestResult(null);
    setSaveNotice(null);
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

  const handleSaveAll = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      if (saving) return;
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
        pillCorner: preferences.pillCorner ?? 'bottom-right',
        startupPromptMode:
          preferences.startupPromptMode ??
          DEFAULT_PREFERENCES.startupPromptMode,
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
      setSavedBaseline({
        api: nextSettings.api,
        preferences: nextSettings.preferences,
      });
      setPresetNotice(null);
      setSaving(false);
      flashSaveNotice('全部配置已保存');
    },
    [apiForm, customPrivacyRules, highRiskDomains, preferences, saving],
  );

  // 支持 Cmd+S / Ctrl+S 快捷保存配置
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 's'
      ) {
        event.preventDefault();
        void handleSaveAll();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleSaveAll]);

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
      { domain: cleaned, feedPaths, homePolicy: newHomePolicy },
    ];

    setDomainError(null);
    setNewDomainInput('');
    setNewFeedPathsInput('/');
    setNewHomePolicy('searchable_portal');
    setHighRiskDomains(nextList);
    await updateUserSettings({ highRiskDomains: nextList });
    flashSaveNotice(
      `已新增高危站点 ${cleaned}（${
        newHomePolicy === 'immersive_feed' ? '纯刷屏强拦截' : '可搜索门户'
      }）`,
    );
  };

  const handleChangeDomainPolicy = async (
    targetDomain: string,
    nextPolicy: HighRiskSitePolicy,
  ) => {
    const currentRule = highRiskDomains.find(
      (rule) => rule.domain === targetDomain,
    );
    const currentPolicy = currentRule?.homePolicy ?? 'searchable_portal';
    if (currentPolicy === nextPolicy) {
      return;
    }

    const nextList = highRiskDomains.map((rule) =>
      rule.domain === targetDomain
        ? { ...rule, homePolicy: nextPolicy }
        : rule,
    );
    setHighRiskDomains(nextList);
    await updateUserSettings({ highRiskDomains: nextList });
    flashSaveNotice(
      `已将 ${targetDomain} 首页策略切换为「${
        nextPolicy === 'immersive_feed' ? '纯刷屏强拦截' : '可搜索门户'
      }」`,
    );
  };

  const handlePreviewStartupPrompt = async () => {
    const url =
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.getURL === 'function'
        ? chrome.runtime.getURL('startup-prompt.html')
        : '/startup-prompt.html';

    if (
      typeof chrome !== 'undefined' &&
      typeof chrome.tabs?.create === 'function'
    ) {
      try {
        await chrome.tabs.create({ url, active: true });
        return;
      } catch {
        // Fallback to window.open below
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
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
      homePolicy: item.homePolicy ?? 'searchable_portal',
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
      <header className="sticky top-0 z-20 border-b border-white/10 bg-slate-950/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <img
              src="/icon/32.png"
              alt=""
              width={24}
              height={24}
              className="h-6 w-6 shrink-0 rounded-md"
            />
            <span className="text-lg font-semibold tracking-tight text-slate-50">
              lock-in-pls
            </span>
            <span className="text-sm text-slate-400">扩展设置</span>
          </div>

          <div className="flex items-center gap-3">
            {isDirty ? (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/35 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300"
              >
                <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
                <span>有未保存更改</span>
                <span className="text-amber-300/80">· {saveShortcutHint}</span>
              </span>
            ) : (
              saveNotice && (
                <span
                  role="status"
                  className="text-xs font-medium text-emerald-400 tabular-nums sm:text-sm"
                >
                  {saveNotice}
                </span>
              )
            )}

            <button
              type="button"
              onClick={() => void handleSaveAll()}
              disabled={saving}
              className={`cursor-pointer rounded-xl px-4 py-2 text-sm transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-60 ${
                isDirty
                  ? 'bg-emerald-500 font-semibold text-slate-950 shadow-[0_0_22px_-4px_rgba(16,185,129,0.65)] ring-2 ring-emerald-400/45 hover:bg-emerald-400'
                  : 'border border-white/12 bg-slate-900 font-medium text-slate-200 hover:border-white/20 hover:bg-slate-800 hover:text-slate-50'
              }`}
            >
              {saving ? '保存中...' : '保存配置'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl divide-y divide-white/10 px-6 pb-20">
        {/* 1. BYOK 模型配置区 */}
        <section className="py-10">
          <h1 className="text-xl font-semibold tracking-tight text-slate-50">
            AI 模型接入（BYOK）
          </h1>
          <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-slate-400">
            使用你自己的 OpenAI 兼容接口驱动页面语义判断。密钥仅保存在本机浏览器存储中，只发往你填写的接口地址。
          </p>

          <form
            onSubmit={(e) => void handleSaveAll(e)}
            className="mt-6 space-y-5"
          >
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
                  className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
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
                    setSaveNotice(null);
                  }}
                  placeholder="例如 gpt-4o-mini / gemini-2.5-flash / deepseek-chat"
                  className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            {presetNotice && (
              <p
                role="status"
                className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-emerald-200"
              >
                {presetNotice}
              </p>
            )}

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
                className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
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
                    setSaveNotice(null);
                  }}
                  placeholder="sk-..."
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-xl border border-white/12 bg-slate-900 py-2.5 pr-20 pl-3.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey((prev) => !prev)}
                  className="absolute right-2 cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
                >
                  {showApiKey ? '隐藏' : '显示'}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3.5 pt-1">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testingApi}
                className="cursor-pointer rounded-xl border border-white/12 bg-slate-900 px-4 py-2 text-sm font-medium text-slate-100 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {testingApi ? '正在测试连接...' : '测试连接'}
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
                  {testResult.connected && isApiDirty && (
                    <span className="ml-2 text-xs font-normal text-amber-300">
                      · 请点击「保存配置」使修改生效
                    </span>
                  )}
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
                空闲态打开以下域名时弹出意图卡片；专注态按站点首页策略分流：「可搜索门户」享搜索宽限与首次原地刷新重搜，「纯刷屏强拦截」零宽限直接撤离。
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleRestoreDefaultDomains()}
              className="cursor-pointer rounded-xl border border-white/10 bg-slate-900 px-3.5 py-2 text-sm text-slate-300 transition-colors duration-150 hover:border-white/20 hover:text-slate-100"
            >
              恢复默认
            </button>
          </div>

          <div className="mt-6 grid gap-3 sm:grid-cols-[1fr_1fr_auto_auto]">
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
              className="rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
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
              className="rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
            <select
              value={newHomePolicy}
              onChange={(e) =>
                setNewHomePolicy(e.target.value as HighRiskSitePolicy)
              }
              aria-label="初始首页策略"
              className="rounded-xl border border-white/12 bg-slate-900 px-3 py-2.5 text-sm text-slate-100 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            >
              <option value="searchable_portal">可搜索门户</option>
              <option value="immersive_feed">纯刷屏强拦截</option>
            </select>
            <button
              type="button"
              onClick={() => void handleAddHighRiskDomain()}
              className="cursor-pointer rounded-xl border border-white/10 bg-slate-800 px-4 py-2.5 text-sm font-medium text-slate-100 transition-colors duration-150 hover:border-white/20 hover:bg-slate-700"
            >
              新增域名
            </button>
          </div>

          {domainError && (
            <p className="mt-2 text-sm text-rose-400">{domainError}</p>
          )}

          <ul className="mt-5 divide-y divide-white/10 rounded-2xl border border-white/10 bg-slate-900/50">
            {highRiskDomains.length === 0 ? (
              <li className="px-4 py-6 text-center text-sm text-slate-400">
                暂无高危站点配置，可新增自定义域名或点击右上角「恢复默认」。
              </li>
            ) : (
              highRiskDomains.map((rule) => {
                const activePolicy: HighRiskSitePolicy =
                  rule.homePolicy ?? 'searchable_portal';
                const isImmersive = activePolicy === 'immersive_feed';

                return (
                  <li
                    key={rule.domain}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="text-sm font-medium text-slate-100">
                        {rule.domain}
                      </span>
                      <span className="ml-3 text-xs text-slate-400 sm:text-sm">
                        信息流路径：{rule.feedPaths.join(' , ') || '/'}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <div
                        role="group"
                        aria-label={`${rule.domain} 首页分流策略`}
                        className="inline-flex rounded-xl border border-white/10 bg-slate-950/80 p-0.5"
                      >
                        <button
                          type="button"
                          aria-pressed={!isImmersive}
                          title="享 45 秒搜索宽限期，首次首页拦截支持原地刷新重搜 1 次"
                          onClick={() =>
                            void handleChangeDomainPolicy(
                              rule.domain,
                              'searchable_portal',
                            )
                          }
                          className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                            !isImmersive
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          可搜索门户
                        </button>
                        <button
                          type="button"
                          aria-pressed={isImmersive}
                          title="零首页搜索宽限期、零刷新豁免，偏离即严格撤离"
                          onClick={() =>
                            void handleChangeDomainPolicy(
                              rule.domain,
                              'immersive_feed',
                            )
                          }
                          className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                            isImmersive
                              ? 'bg-amber-500/15 text-amber-300'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          纯刷屏强拦截
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          void handleRemoveHighRiskDomain(rule.domain)
                        }
                        className="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        移除
                      </button>
                    </div>
                  </li>
                );
              })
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

          <div className="mt-5 rounded-2xl border border-white/10 bg-slate-900/45 px-4 py-4 text-sm leading-relaxed text-slate-300">
            <p className="font-medium text-slate-200">
              已内置核心敏感保护（默认永久生效）：
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-400">
              <li>
                浏览器内部协议与本地文件（chrome://、edge://、about:、file://）
              </li>
              <li>
                本地开发与局域网地址（localhost、127.0.0.1、*.local、192.168.*、10.*）
              </li>
              <li>
                主流邮箱、网银与支付平台（Gmail、Outlook、QQ/163 邮箱、支付宝、微信支付、Stripe、PayPal 及商业银行）
              </li>
              <li>
                统一身份登录与支付结算路径（login.*、auth.*、sso.* 及路径含 /login、/oauth、/checkout、/payment）
              </li>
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
              className="flex-1 rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void handleAddPrivacyRule()}
              className="cursor-pointer rounded-xl border border-white/10 bg-slate-800 px-4 py-2.5 text-sm font-medium text-slate-100 transition-colors duration-150 hover:border-white/20 hover:bg-slate-700"
            >
              新增规则
            </button>
          </div>

          {privacyError && (
            <p className="mt-2 text-sm text-rose-400">{privacyError}</p>
          )}

          {customPrivacyRules.length > 0 ? (
            <ul className="mt-4 divide-y divide-white/10 rounded-2xl border border-white/10 bg-slate-900/50">
              {customPrivacyRules.map((rule) => (
                <li
                  key={rule}
                  className="flex items-center justify-between gap-4 px-4 py-2.5"
                >
                  <span className="text-sm text-slate-200">{rule}</span>
                  <button
                    type="button"
                    onClick={() => void handleRemovePrivacyRule(rule)}
                    className="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    移除
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-4 rounded-2xl border border-white/8 bg-slate-900/30 px-4 py-3 text-sm text-slate-500">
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
            调节开机引导、宽限期、信息流重检与提醒节奏，修改后点击保存配置即可生效。
          </p>

          {/* 浏览器启动时主动询问意图（三选一 + 预览询问页） */}
          <div className="mt-6 rounded-2xl border border-white/10 bg-slate-900/50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-slate-100">
                  浏览器启动时询问意图
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-400">
                  防止刚打开浏览器顺手闲逛忘记开启专注，表态或点「这次先跳过」后本次启动不再重复打扰。
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handlePreviewStartupPrompt()}
                className="shrink-0 cursor-pointer rounded-xl border border-white/12 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors duration-150 hover:border-emerald-500/40 hover:bg-slate-800 hover:text-emerald-300"
              >
                预览询问页 ↗
              </button>
            </div>

            <div
              role="radiogroup"
              aria-label="浏览器启动时询问意图"
              className="mt-3.5 grid gap-2.5 sm:grid-cols-3"
            >
              {STARTUP_PROMPT_MODE_OPTIONS.map((option) => {
                const selected =
                  (preferences.startupPromptMode ?? 'first_web_page') ===
                  option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setPreferences((prev) => ({
                        ...prev,
                        startupPromptMode: option.mode,
                      }));
                      setSaveNotice(null);
                    }}
                    className={`flex cursor-pointer flex-col items-start rounded-xl border p-3 text-left transition-colors duration-150 ${
                      selected
                        ? 'border-emerald-500/60 bg-emerald-500/12 text-slate-50'
                        : 'border-white/10 bg-slate-950/65 text-slate-300 hover:border-white/20 hover:text-slate-100'
                    }`}
                  >
                    <span
                      className={`text-xs font-semibold ${
                        selected ? 'text-emerald-300' : 'text-slate-200'
                      }`}
                    >
                      {option.label}
                    </span>
                    <span className="mt-1 text-xs leading-relaxed text-slate-400">
                      {option.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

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
                onChange={(e) => {
                  setPreferences((prev) => ({
                    ...prev,
                    gracePeriodSec: Number(e.target.value),
                  }));
                  setSaveNotice(null);
                }}
                className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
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
                onChange={(e) => {
                  setPreferences((prev) => ({
                    ...prev,
                    feedRecheckSec: Number(e.target.value),
                  }));
                  setSaveNotice(null);
                }}
                className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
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
                onChange={(e) => {
                  setPreferences((prev) => ({
                    ...prev,
                    softNudgeSec: Number(e.target.value),
                  }));
                  setSaveNotice(null);
                }}
                className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="pref-snooze"
                className="block text-sm font-medium text-slate-200"
              >
                「再看一会儿」暂停提醒时长（秒）
              </label>
              <input
                id="pref-snooze"
                type="number"
                min={30}
                max={1800}
                value={preferences.snoozeSec}
                onChange={(e) => {
                  setPreferences((prev) => ({
                    ...prev,
                    snoozeSec: Number(e.target.value),
                  }));
                  setSaveNotice(null);
                }}
                className="mt-1.5 w-full rounded-xl border border-white/12 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-6 flex items-center justify-between gap-4 rounded-2xl border border-white/10 bg-slate-900/50 px-4 py-3.5">
            <div>
              <p className="text-sm font-medium text-slate-100">
                完成任务时开启收尾沉淀弹窗
              </p>
              <p className="mt-0.5 text-sm text-slate-400">
                结束专注时记录一句话小结与正事参考链接，支持一键复制 Markdown 或导出 .md 文件。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={preferences.enableWrapUp}
              onClick={() => {
                setPreferences((prev) => ({
                  ...prev,
                  enableWrapUp: !prev.enableWrapUp,
                }));
                setSaveNotice(null);
              }}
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
        </section>
      </main>
    </div>
  );
}
