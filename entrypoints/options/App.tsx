import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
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
  type UserSettingsPatch,
} from '../../src/core/storage';
import type { TestConnectionResult } from '../../src/types/messages';
import type {
  ApiConfig,
  HighRiskSitePolicy,
  HighRiskSiteRule,
  PillVisibilityMode,
  StartupPromptMode,
  UserPreferences,
  UserSettings,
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

export type EditableApiField = 'baseUrl' | 'apiKey' | 'model';

export type NumericPreferenceKey =
  | 'gracePeriodSec'
  | 'feedRecheckSec'
  | 'softNudgeSec'
  | 'snoozeSec';

export type EditablePrefField =
  | NumericPreferenceKey
  | 'enableWrapUp'
  | 'startupPromptMode'
  | 'pillVisibilityMode';

type VersionedFieldKey =
  | `api.${EditableApiField}`
  | `pref.${EditablePrefField}`;

function createInitialFieldEditVersions(): Record<VersionedFieldKey, number> {
  return {
    'api.baseUrl': 0,
    'api.apiKey': 0,
    'api.model': 0,
    'pref.gracePeriodSec': 0,
    'pref.feedRecheckSec': 0,
    'pref.softNudgeSec': 0,
    'pref.snoozeSec': 0,
    'pref.enableWrapUp': 0,
    'pref.startupPromptMode': 0,
    'pref.pillVisibilityMode': 0,
  };
}

async function saveSettingsViaBackground(
  patch: UserSettingsPatch,
): Promise<UserSettings> {
  const response = await sendBackgroundMessage({
    type: 'UPDATE_USER_SETTINGS',
    payload: { patch },
  });
  if (!response.ok) {
    throw new Error(response.error || '无法连接到扩展后台服务');
  }
  if (!response.data?.settings) {
    throw new Error('后台服务未返回更新后的配置，请重试');
  }
  return response.data.settings;
}

export interface PreferenceRangeSpec {
  readonly min: number;
  readonly max: number;
  readonly label: string;
}

export const NUMERIC_PREFERENCE_KEYS: readonly NumericPreferenceKey[] = [
  'gracePeriodSec',
  'feedRecheckSec',
  'softNudgeSec',
  'snoozeSec',
];

export const PREFERENCE_SECONDS_BOUNDS: Record<
  NumericPreferenceKey,
  PreferenceRangeSpec
> = {
  gracePeriodSec: {
    min: 5,
    max: 600,
    label: '首页 / 搜索过渡宽限期',
  },
  feedRecheckSec: {
    min: 10,
    max: 600,
    label: '信息流滚动重检周期',
  },
  softNudgeSec: {
    min: 5,
    max: 300,
    label: '软提醒缓冲倒计时',
  },
  snoozeSec: {
    min: 30,
    max: 1800,
    label: '「再看一会儿」暂停提醒时长',
  },
};

export type NumericPreferenceDrafts = Record<NumericPreferenceKey, string>;
export type NumericPreferenceErrors = Partial<
  Record<NumericPreferenceKey, string>
>;

export function toNumericPreferenceDrafts(
  prefs: Pick<UserPreferences, NumericPreferenceKey>,
): NumericPreferenceDrafts {
  return {
    gracePeriodSec: String(prefs.gracePeriodSec),
    feedRecheckSec: String(prefs.feedRecheckSec),
    softNudgeSec: String(prefs.softNudgeSec),
    snoozeSec: String(prefs.snoozeSec),
  };
}

export function validatePreferenceSecondsDrafts(
  drafts: NumericPreferenceDrafts,
): {
  valid: boolean;
  values: Record<NumericPreferenceKey, number>;
  errors: NumericPreferenceErrors;
  firstError: string | null;
} {
  const values = {
    gracePeriodSec: DEFAULT_PREFERENCES.gracePeriodSec,
    feedRecheckSec: DEFAULT_PREFERENCES.feedRecheckSec,
    softNudgeSec: DEFAULT_PREFERENCES.softNudgeSec,
    snoozeSec: DEFAULT_PREFERENCES.snoozeSec,
  };
  const errors: NumericPreferenceErrors = {};
  let firstError: string | null = null;

  for (const key of NUMERIC_PREFERENCE_KEYS) {
    const { min, max, label } = PREFERENCE_SECONDS_BOUNDS[key];
    const raw = drafts[key].trim();
    const parsed = raw === '' ? Number.NaN : Number(raw);

    if (
      !Number.isFinite(parsed) ||
      !Number.isInteger(parsed) ||
      parsed < min ||
      parsed > max
    ) {
      const detail = raw === '' ? '未填写' : `当前输入：${raw}`;
      const message = `「${label}」需填写 ${min}–${max} 秒之间的整数（${detail}）`;
      errors[key] = message;
      if (!firstError) {
        firstError = message;
      }
    } else {
      values[key] = parsed;
    }
  }

  return {
    valid: firstError === null,
    values,
    errors,
    firstError,
  };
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

const PILL_VISIBILITY_MODE_OPTIONS: ReadonlyArray<{
  mode: PillVisibilityMode;
  label: string;
  description: string;
}> = [
  {
    mode: 'always_on',
    label: '始终常驻（推荐）',
    description:
      '在普通网页角落常驻三态温和胶囊（空闲 / 专注 / 休闲），点击 0.5 秒快速锁定当前页意图；隐私页与全屏时自动隐藏',
  },
  {
    mode: 'focus_only',
    label: '仅专注时显示',
    description:
      '空闲与纯休闲模式下不显示页面胶囊，仅在开启专注会话期间展示',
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

  // 4. 行为偏好状态与秒数输入草稿
  const [preferences, setPreferences] = useState<UserPreferences>(
    DEFAULT_PREFERENCES,
  );
  const [prefDrafts, setPrefDrafts] = useState<NumericPreferenceDrafts>(() =>
    toNumericPreferenceDrafts(DEFAULT_PREFERENCES),
  );
  const [prefErrors, setPrefErrors] = useState<NumericPreferenceErrors>({});

  // 按字段粒度维护脏字段集合（防双开设置页互相覆盖）
  const [dirtyApiFields, setDirtyApiFields] = useState<Set<EditableApiField>>(
    () => new Set(),
  );
  const [dirtyPrefFields, setDirtyPrefFields] = useState<
    Set<EditablePrefField>
  >(() => new Set());

  // 同步 Ref，确保 storage.onChanged 回调与快捷键保存始终读取最新草稿和脏字段集合
  const apiFormRef = useRef<ApiConfig>(DEFAULT_USER_SETTINGS.api);
  const preferencesRef = useRef<UserPreferences>(DEFAULT_PREFERENCES);
  const prefDraftsRef = useRef<NumericPreferenceDrafts>(
    toNumericPreferenceDrafts(DEFAULT_PREFERENCES),
  );
  const savedBaselineRef = useRef<SavedFormBaseline>({
    api: DEFAULT_USER_SETTINGS.api,
    preferences: DEFAULT_PREFERENCES,
  });
  const dirtyApiFieldsRef = useRef<Set<EditableApiField>>(new Set());
  const dirtyPrefFieldsRef = useRef<Set<EditablePrefField>>(new Set());
  const fieldEditVersionRef = useRef<Record<VersionedFieldKey, number>>(
    createInitialFieldEditVersions(),
  );
  const inFlightFieldVersionsRef = useRef<
    Partial<Record<VersionedFieldKey, number>>
  >({});
  const savingRef = useRef(false);

  // 保存反馈与错误恢复状态
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isMac] = useState(detectIsMacPlatform);
  const saveShortcutHint = isMac ? '按 ⌘S 也可保存' : '按 Ctrl+S 也可保存';

  const bumpFieldEditVersion = useCallback((key: VersionedFieldKey): number => {
    const nextVersion = fieldEditVersionRef.current[key] + 1;
    fieldEditVersionRef.current[key] = nextVersion;
    return nextVersion;
  }, []);

  const commitDirtyApiFields = useCallback(
    (updater: (prev: Set<EditableApiField>) => Set<EditableApiField>) => {
      const next = updater(dirtyApiFieldsRef.current);
      dirtyApiFieldsRef.current = next;
      setDirtyApiFields(next);
    },
    [],
  );

  const commitDirtyPrefFields = useCallback(
    (updater: (prev: Set<EditablePrefField>) => Set<EditablePrefField>) => {
      const next = updater(dirtyPrefFieldsRef.current);
      dirtyPrefFieldsRef.current = next;
      setDirtyPrefFields(next);
    },
    [],
  );

  const syncApiFieldDirtyWithBaseline = useCallback(
    (field: EditableApiField, rawValue: string) => {
      const versionKey: VersionedFieldKey = `api.${field}`;
      bumpFieldEditVersion(versionKey);
      const isSavingThisField = versionKey in inFlightFieldVersionsRef.current;
      const matchesBaseline =
        !isSavingThisField &&
        rawValue.trim() === savedBaselineRef.current.api[field].trim();
      commitDirtyApiFields((prev) => {
        const has = prev.has(field);
        if (matchesBaseline && !has) return prev;
        if (!matchesBaseline && has) return prev;
        const next = new Set(prev);
        if (matchesBaseline) {
          next.delete(field);
        } else {
          next.add(field);
        }
        return next;
      });
    },
    [bumpFieldEditVersion, commitDirtyApiFields],
  );

  useEffect(() => {
    let mounted = true;
    void getUserSettings().then((settings) => {
      if (!mounted) return;
      apiFormRef.current = settings.api;
      preferencesRef.current = settings.preferences;
      const initialDrafts = toNumericPreferenceDrafts(settings.preferences);
      prefDraftsRef.current = initialDrafts;
      savedBaselineRef.current = {
        api: settings.api,
        preferences: settings.preferences,
      };
      dirtyApiFieldsRef.current = new Set();
      dirtyPrefFieldsRef.current = new Set();

      setApiForm(settings.api);
      setPresetId(detectPresetId(settings.api.baseUrl));
      setHighRiskDomains(settings.highRiskDomains);
      setCustomPrivacyRules(settings.customPrivacyRules);
      setPreferences(settings.preferences);
      setPrefDrafts(initialDrafts);
      setDirtyApiFields(new Set());
      setDirtyPrefFields(new Set());
      setLoaded(true);
    });

    const unsubscribe = onUserSettingsChanged((next) => {
      savedBaselineRef.current = {
        api: next.api,
        preferences: next.preferences,
      };

      setHighRiskDomains(next.highRiskDomains);
      setCustomPrivacyRules(next.customPrivacyRules);

      // 1. 仅同步当前未处于脏状态的 API 字段；若外部新值恰好与本地脏草稿一致则自动解除该字段脏标记
      const dirtyApi = dirtyApiFieldsRef.current;
      const nextDirtyApi = new Set(dirtyApi);
      let dirtyApiChanged = false;
      const mergedApi: ApiConfig = { ...apiFormRef.current };

      for (const field of ['baseUrl', 'apiKey', 'model'] as const) {
        if (`api.${field}` in inFlightFieldVersionsRef.current) {
          continue;
        }
        if (!dirtyApi.has(field)) {
          mergedApi[field] = next.api[field];
        } else if (mergedApi[field].trim() === next.api[field].trim()) {
          mergedApi[field] = next.api[field];
          nextDirtyApi.delete(field);
          dirtyApiChanged = true;
        }
      }

      apiFormRef.current = mergedApi;
      setApiForm(mergedApi);
      if (!dirtyApi.has('baseUrl')) {
        setPresetId(detectPresetId(mergedApi.baseUrl));
      }
      if (dirtyApiChanged) {
        dirtyApiFieldsRef.current = nextDirtyApi;
        setDirtyApiFields(nextDirtyApi);
      }

      // 2. 仅同步当前未处于脏状态的偏好字段（含其他页面拖拽更新的 pillCorner）
      const dirtyPref = dirtyPrefFieldsRef.current;
      const nextDirtyPref = new Set(dirtyPref);
      let dirtyPrefChanged = false;

      const mergedPrefs: UserPreferences = {
        ...preferencesRef.current,
        pillCorner: next.preferences.pillCorner ?? 'bottom-right',
        pillCollapsed: next.preferences.pillCollapsed ?? false,
      };
      const mergedDrafts: NumericPreferenceDrafts = {
        ...prefDraftsRef.current,
      };
      const clearedErrorKeys: NumericPreferenceKey[] = [];

      for (const key of NUMERIC_PREFERENCE_KEYS) {
        if (`pref.${key}` in inFlightFieldVersionsRef.current) {
          continue;
        }
        if (!dirtyPref.has(key)) {
          mergedPrefs[key] = next.preferences[key];
          mergedDrafts[key] = String(next.preferences[key]);
          clearedErrorKeys.push(key);
        } else {
          const rawDraft = mergedDrafts[key].trim();
          const parsedDraft = rawDraft === '' ? Number.NaN : Number(rawDraft);
          if (
            Number.isInteger(parsedDraft) &&
            parsedDraft === next.preferences[key]
          ) {
            mergedPrefs[key] = next.preferences[key];
            mergedDrafts[key] = String(next.preferences[key]);
            nextDirtyPref.delete(key);
            dirtyPrefChanged = true;
            clearedErrorKeys.push(key);
          }
        }
      }

      if (!('pref.enableWrapUp' in inFlightFieldVersionsRef.current)) {
        if (!dirtyPref.has('enableWrapUp')) {
          mergedPrefs.enableWrapUp = next.preferences.enableWrapUp;
        } else if (mergedPrefs.enableWrapUp === next.preferences.enableWrapUp) {
          nextDirtyPref.delete('enableWrapUp');
          dirtyPrefChanged = true;
        }
      }

      const incomingStartupMode =
        next.preferences.startupPromptMode ?? 'first_web_page';
      if (!('pref.startupPromptMode' in inFlightFieldVersionsRef.current)) {
        if (!dirtyPref.has('startupPromptMode')) {
          mergedPrefs.startupPromptMode = incomingStartupMode;
        } else if (
          (mergedPrefs.startupPromptMode ?? 'first_web_page') ===
          incomingStartupMode
        ) {
          nextDirtyPref.delete('startupPromptMode');
          dirtyPrefChanged = true;
        }
      }

      const incomingPillVisibilityMode: PillVisibilityMode =
        next.preferences.pillVisibilityMode ?? 'always_on';
      if (!('pref.pillVisibilityMode' in inFlightFieldVersionsRef.current)) {
        if (!dirtyPref.has('pillVisibilityMode')) {
          mergedPrefs.pillVisibilityMode = incomingPillVisibilityMode;
        } else if (
          (mergedPrefs.pillVisibilityMode ?? 'always_on') ===
          incomingPillVisibilityMode
        ) {
          nextDirtyPref.delete('pillVisibilityMode');
          dirtyPrefChanged = true;
        }
      }

      preferencesRef.current = mergedPrefs;
      prefDraftsRef.current = mergedDrafts;
      setPreferences(mergedPrefs);
      setPrefDrafts(mergedDrafts);

      if (clearedErrorKeys.length > 0) {
        setPrefErrors((prev) => {
          let changed = false;
          const copy: NumericPreferenceErrors = { ...prev };
          for (const key of clearedErrorKeys) {
            if (key in copy) {
              delete copy[key];
              changed = true;
            }
          }
          return changed ? copy : prev;
        });
      }

      if (dirtyPrefChanged) {
        dirtyPrefFieldsRef.current = nextDirtyPref;
        setDirtyPrefFields(nextDirtyPref);
      }
    });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const isApiDirty = loaded && dirtyApiFields.size > 0;
  const isPrefsDirty = loaded && dirtyPrefFields.size > 0;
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
    setSaveError(null);

    if (nextId === 'custom') {
      setPresetNotice(
        '已切换至自定义兼容接口，请填写完整的 Base URL 与模型名称。',
      );
      return;
    }

    const found = PROVIDER_PRESETS.find((item) => item.id === nextId);
    if (!found) return;
    const nextApi: ApiConfig = {
      ...apiFormRef.current,
      baseUrl: found.baseUrl,
      model: found.defaultModel,
    };
    apiFormRef.current = nextApi;
    setApiForm(nextApi);
    syncApiFieldDirtyWithBaseline('baseUrl', found.baseUrl);
    syncApiFieldDirtyWithBaseline('model', found.defaultModel);
    setPresetNotice(
      `已填入 ${found.label} 默认接口与推荐模型（${found.defaultModel}），填入 API Key 后点击「保存配置」即可生效。`,
    );
  };

  const handleBaseUrlChange = (value: string) => {
    const nextApi: ApiConfig = { ...apiFormRef.current, baseUrl: value };
    apiFormRef.current = nextApi;
    setApiForm(nextApi);
    syncApiFieldDirtyWithBaseline('baseUrl', value);
    setPresetId(detectPresetId(value));
    setTestResult(null);
    setSaveNotice(null);
    setSaveError(null);
  };

  const handleModelChange = (value: string) => {
    const nextApi: ApiConfig = { ...apiFormRef.current, model: value };
    apiFormRef.current = nextApi;
    setApiForm(nextApi);
    syncApiFieldDirtyWithBaseline('model', value);
    setTestResult(null);
    setSaveNotice(null);
    setSaveError(null);
  };

  const handleApiKeyChange = (value: string) => {
    const nextApi: ApiConfig = { ...apiFormRef.current, apiKey: value };
    apiFormRef.current = nextApi;
    setApiForm(nextApi);
    syncApiFieldDirtyWithBaseline('apiKey', value);
    setTestResult(null);
    setSaveNotice(null);
    setSaveError(null);
  };

  const handleNumericPrefChange = (
    key: NumericPreferenceKey,
    rawValue: string,
  ) => {
    const nextDrafts: NumericPreferenceDrafts = {
      ...prefDraftsRef.current,
      [key]: rawValue,
    };
    prefDraftsRef.current = nextDrafts;
    setPrefDrafts(nextDrafts);

    const trimmed = rawValue.trim();
    const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
    if (Number.isFinite(parsed)) {
      const nextPrefs: UserPreferences = {
        ...preferencesRef.current,
        [key]: parsed,
      };
      preferencesRef.current = nextPrefs;
      setPreferences(nextPrefs);
    }

    const versionKey: VersionedFieldKey = `pref.${key}`;
    bumpFieldEditVersion(versionKey);
    const isSavingThisField = versionKey in inFlightFieldVersionsRef.current;

    const matchesBaseline =
      !isSavingThisField &&
      trimmed !== '' &&
      Number.isInteger(parsed) &&
      parsed === savedBaselineRef.current.preferences[key];

    commitDirtyPrefFields((prev) => {
      const next = new Set(prev);
      if (matchesBaseline) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });

    setPrefErrors((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setSaveNotice(null);
    setSaveError(null);
  };

  const handlePillVisibilityModeChange = (nextMode: PillVisibilityMode) => {
    const nextPrefs: UserPreferences = {
      ...preferencesRef.current,
      pillVisibilityMode: nextMode,
    };
    preferencesRef.current = nextPrefs;
    setPreferences(nextPrefs);

    const versionKey: VersionedFieldKey = 'pref.pillVisibilityMode';
    bumpFieldEditVersion(versionKey);
    const isSavingThisField = versionKey in inFlightFieldVersionsRef.current;

    const baselineMode =
      savedBaselineRef.current.preferences.pillVisibilityMode ?? 'always_on';
    const matchesBaseline = !isSavingThisField && nextMode === baselineMode;
    commitDirtyPrefFields((prev) => {
      const next = new Set(prev);
      if (matchesBaseline) {
        next.delete('pillVisibilityMode');
      } else {
        next.add('pillVisibilityMode');
      }
      return next;
    });
    setSaveNotice(null);
    setSaveError(null);
  };

  const handleStartupPromptModeChange = (nextMode: StartupPromptMode) => {
    const nextPrefs: UserPreferences = {
      ...preferencesRef.current,
      startupPromptMode: nextMode,
    };
    preferencesRef.current = nextPrefs;
    setPreferences(nextPrefs);

    const versionKey: VersionedFieldKey = 'pref.startupPromptMode';
    bumpFieldEditVersion(versionKey);
    const isSavingThisField = versionKey in inFlightFieldVersionsRef.current;

    const baselineMode =
      savedBaselineRef.current.preferences.startupPromptMode ??
      'first_web_page';
    const matchesBaseline = !isSavingThisField && nextMode === baselineMode;
    commitDirtyPrefFields((prev) => {
      const next = new Set(prev);
      if (matchesBaseline) {
        next.delete('startupPromptMode');
      } else {
        next.add('startupPromptMode');
      }
      return next;
    });
    setSaveNotice(null);
    setSaveError(null);
  };

  const handleToggleEnableWrapUp = () => {
    const nextVal = !preferencesRef.current.enableWrapUp;
    const nextPrefs: UserPreferences = {
      ...preferencesRef.current,
      enableWrapUp: nextVal,
    };
    preferencesRef.current = nextPrefs;
    setPreferences(nextPrefs);

    const versionKey: VersionedFieldKey = 'pref.enableWrapUp';
    bumpFieldEditVersion(versionKey);
    const isSavingThisField = versionKey in inFlightFieldVersionsRef.current;
    const matchesBaseline =
      !isSavingThisField &&
      nextVal === savedBaselineRef.current.preferences.enableWrapUp;

    commitDirtyPrefFields((prev) => {
      const next = new Set(prev);
      if (matchesBaseline) {
        next.delete('enableWrapUp');
      } else {
        next.add('enableWrapUp');
      }
      return next;
    });
    setSaveNotice(null);
    setSaveError(null);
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
      if (savingRef.current || saving || !loaded) return;

      // QA-16：按钮点击与 ⌘S / Ctrl+S 共享同一前置数值范围校验
      const validation = validatePreferenceSecondsDrafts(prefDraftsRef.current);
      if (!validation.valid) {
        setPrefErrors(validation.errors);
        setSaveNotice(null);
        setSaveError(validation.firstError);
        return;
      }

      setPrefErrors({});
      setSaveError(null);

      // QA-10 & N-06：仅提取当前用户修改过的脏字段构造局部增量 patch，并快照本次提交各字段的编辑版本号
      const dirtyApiSnapshot = new Set(dirtyApiFieldsRef.current);
      const dirtyPrefSnapshot = new Set(dirtyPrefFieldsRef.current);
      const submittedApiSnapshot: ApiConfig = { ...apiFormRef.current };
      const submittedPrefsSnapshot: UserPreferences = {
        ...preferencesRef.current,
        ...validation.values,
      };

      const inFlightVersions: Partial<Record<VersionedFieldKey, number>> = {};
      for (const field of dirtyApiSnapshot) {
        const versionKey: VersionedFieldKey = `api.${field}`;
        inFlightVersions[versionKey] = fieldEditVersionRef.current[versionKey];
      }
      for (const field of dirtyPrefSnapshot) {
        const versionKey: VersionedFieldKey = `pref.${field}`;
        inFlightVersions[versionKey] = fieldEditVersionRef.current[versionKey];
      }

      const apiPatch: Partial<ApiConfig> = {};
      if (dirtyApiSnapshot.has('baseUrl')) {
        apiPatch.baseUrl = submittedApiSnapshot.baseUrl.trim();
      }
      if (dirtyApiSnapshot.has('apiKey')) {
        apiPatch.apiKey = submittedApiSnapshot.apiKey.trim();
      }
      if (dirtyApiSnapshot.has('model')) {
        apiPatch.model = submittedApiSnapshot.model.trim();
      }

      const prefPatch: Partial<UserPreferences> = {};
      for (const key of NUMERIC_PREFERENCE_KEYS) {
        if (dirtyPrefSnapshot.has(key)) {
          prefPatch[key] = validation.values[key];
        }
      }
      if (dirtyPrefSnapshot.has('enableWrapUp')) {
        prefPatch.enableWrapUp = submittedPrefsSnapshot.enableWrapUp;
      }
      if (dirtyPrefSnapshot.has('startupPromptMode')) {
        prefPatch.startupPromptMode =
          submittedPrefsSnapshot.startupPromptMode ??
          DEFAULT_PREFERENCES.startupPromptMode;
      }
      if (dirtyPrefSnapshot.has('pillVisibilityMode')) {
        prefPatch.pillVisibilityMode =
          submittedPrefsSnapshot.pillVisibilityMode ??
          DEFAULT_PREFERENCES.pillVisibilityMode;
      }

      const patch: UserSettingsPatch = {
        ...(Object.keys(apiPatch).length > 0 ? { api: apiPatch } : {}),
        ...(Object.keys(prefPatch).length > 0 ? { preferences: prefPatch } : {}),
      };

      savingRef.current = true;
      inFlightFieldVersionsRef.current = inFlightVersions;
      setSaving(true);
      try {
        if (Object.keys(patch).length > 0) {
          const nextSettings = await saveSettingsViaBackground(patch);
          savedBaselineRef.current = {
            api: nextSettings.api,
            preferences: nextSettings.preferences,
          };

          // N-06：仅对版本号未发生变化（保存期间未被用户再次修改）的字段清除脏标记并回填保存值；
          // 保存期间被修改过的字段（含改回旧基线值）完整保留用户最新输入并继续标记为待保存。
          const remainingDirtyApi = new Set(dirtyApiFieldsRef.current);
          const mergedApi: ApiConfig = { ...apiFormRef.current };
          for (const field of ['baseUrl', 'apiKey', 'model'] as const) {
            const versionKey: VersionedFieldKey = `api.${field}`;
            if (dirtyApiSnapshot.has(field)) {
              if (
                fieldEditVersionRef.current[versionKey] ===
                inFlightVersions[versionKey]
              ) {
                remainingDirtyApi.delete(field);
                mergedApi[field] = nextSettings.api[field];
              } else {
                remainingDirtyApi.add(field);
              }
            } else if (!remainingDirtyApi.has(field)) {
              mergedApi[field] = nextSettings.api[field];
            }
          }
          dirtyApiFieldsRef.current = remainingDirtyApi;
          setDirtyApiFields(remainingDirtyApi);
          apiFormRef.current = mergedApi;
          setApiForm(mergedApi);
          if (!remainingDirtyApi.has('baseUrl')) {
            setPresetId(detectPresetId(mergedApi.baseUrl));
          }

          const remainingDirtyPref = new Set(dirtyPrefFieldsRef.current);
          const mergedPrefs: UserPreferences = {
            ...preferencesRef.current,
            pillCorner: nextSettings.preferences.pillCorner ?? 'bottom-right',
            pillCollapsed: nextSettings.preferences.pillCollapsed ?? false,
          };
          const mergedDrafts: NumericPreferenceDrafts = {
            ...prefDraftsRef.current,
          };

          for (const key of NUMERIC_PREFERENCE_KEYS) {
            const versionKey: VersionedFieldKey = `pref.${key}`;
            if (dirtyPrefSnapshot.has(key)) {
              if (
                fieldEditVersionRef.current[versionKey] ===
                inFlightVersions[versionKey]
              ) {
                remainingDirtyPref.delete(key);
                mergedPrefs[key] = nextSettings.preferences[key];
                mergedDrafts[key] = String(nextSettings.preferences[key]);
              } else {
                remainingDirtyPref.add(key);
              }
            } else if (!remainingDirtyPref.has(key)) {
              mergedPrefs[key] = nextSettings.preferences[key];
              mergedDrafts[key] = String(nextSettings.preferences[key]);
            }
          }

          if (dirtyPrefSnapshot.has('enableWrapUp')) {
            if (
              fieldEditVersionRef.current['pref.enableWrapUp'] ===
              inFlightVersions['pref.enableWrapUp']
            ) {
              remainingDirtyPref.delete('enableWrapUp');
              mergedPrefs.enableWrapUp = nextSettings.preferences.enableWrapUp;
            } else {
              remainingDirtyPref.add('enableWrapUp');
            }
          } else if (!remainingDirtyPref.has('enableWrapUp')) {
            mergedPrefs.enableWrapUp = nextSettings.preferences.enableWrapUp;
          }

          if (dirtyPrefSnapshot.has('startupPromptMode')) {
            if (
              fieldEditVersionRef.current['pref.startupPromptMode'] ===
              inFlightVersions['pref.startupPromptMode']
            ) {
              remainingDirtyPref.delete('startupPromptMode');
              mergedPrefs.startupPromptMode =
                nextSettings.preferences.startupPromptMode ?? 'first_web_page';
            } else {
              remainingDirtyPref.add('startupPromptMode');
            }
          } else if (!remainingDirtyPref.has('startupPromptMode')) {
            mergedPrefs.startupPromptMode =
              nextSettings.preferences.startupPromptMode ?? 'first_web_page';
          }

          if (dirtyPrefSnapshot.has('pillVisibilityMode')) {
            if (
              fieldEditVersionRef.current['pref.pillVisibilityMode'] ===
              inFlightVersions['pref.pillVisibilityMode']
            ) {
              remainingDirtyPref.delete('pillVisibilityMode');
              mergedPrefs.pillVisibilityMode =
                nextSettings.preferences.pillVisibilityMode ?? 'always_on';
            } else {
              remainingDirtyPref.add('pillVisibilityMode');
            }
          } else if (!remainingDirtyPref.has('pillVisibilityMode')) {
            mergedPrefs.pillVisibilityMode =
              nextSettings.preferences.pillVisibilityMode ?? 'always_on';
          }

          dirtyPrefFieldsRef.current = remainingDirtyPref;
          setDirtyPrefFields(remainingDirtyPref);
          preferencesRef.current = mergedPrefs;
          prefDraftsRef.current = mergedDrafts;
          setPreferences(mergedPrefs);
          setPrefDrafts(mergedDrafts);
        }

        setPresetNotice(null);
        setSaveError(null);
        flashSaveNotice('全部配置已保存');
      } catch (err) {
        const reason =
          err instanceof Error && err.message
            ? err.message
            : '浏览器本地存储写入失败';
        setSaveNotice(null);
        setSaveError(
          `保存配置失败：${reason}。当前输入草稿已保留，可立即重试。`,
        );
      } finally {
        inFlightFieldVersionsRef.current = {};
        savingRef.current = false;
        setSaving(false);
      }
    },
    [loaded, saving],
  );

  // 支持 Cmd+S / Ctrl+S 快捷保存配置（与顶部按钮共享同一校验与增量保存）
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

    try {
      const nextSettings = await saveSettingsViaBackground({
        highRiskDomains: nextList,
      });
      setDomainError(null);
      setSaveError(null);
      setNewDomainInput('');
      setNewFeedPathsInput('/');
      setNewHomePolicy('searchable_portal');
      setHighRiskDomains(nextSettings.highRiskDomains);
      flashSaveNotice(
        `已新增高危站点 ${cleaned}（${
          newHomePolicy === 'immersive_feed' ? '纯刷屏强拦截' : '可搜索门户'
        }）`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : '存储写入失败';
      setSaveError(`新增高危站点失败：${reason}`);
    }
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
    try {
      const nextSettings = await saveSettingsViaBackground({
        highRiskDomains: nextList,
      });
      setSaveError(null);
      setHighRiskDomains(nextSettings.highRiskDomains);
      flashSaveNotice(
        `已将 ${targetDomain} 首页策略切换为「${
          nextPolicy === 'immersive_feed' ? '纯刷屏强拦截' : '可搜索门户'
        }」`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : '存储写入失败';
      setSaveError(`切换站点策略失败：${reason}`);
    }
  };

  const handlePreviewStartupPrompt = async () => {
    const url =
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.getURL === 'function'
        ? chrome.runtime.getURL('startup-prompt.html?preview=1')
        : '/startup-prompt.html?preview=1';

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
    try {
      const nextSettings = await saveSettingsViaBackground({
        highRiskDomains: nextList,
      });
      setSaveError(null);
      setHighRiskDomains(nextSettings.highRiskDomains);
      flashSaveNotice(`已移除高危站点 ${domainToRemove}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : '存储写入失败';
      setSaveError(`移除高危站点失败：${reason}`);
    }
  };

  const handleRestoreDefaultDomains = async () => {
    const restored = DEFAULT_HIGH_RISK_DOMAINS.map((item) => ({
      domain: item.domain,
      feedPaths: [...item.feedPaths],
      homePolicy: item.homePolicy ?? 'searchable_portal',
    }));
    try {
      const nextSettings = await saveSettingsViaBackground({
        highRiskDomains: restored,
      });
      setHighRiskDomains(nextSettings.highRiskDomains);
      setDomainError(null);
      setSaveError(null);
      flashSaveNotice('高危站点列表已恢复默认');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '存储写入失败';
      setSaveError(`恢复默认高危站点失败：${reason}`);
    }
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
    try {
      const nextSettings = await saveSettingsViaBackground({
        customPrivacyRules: nextRules,
      });
      setPrivacyError(null);
      setSaveError(null);
      setNewPrivacyInput('');
      setCustomPrivacyRules(nextSettings.customPrivacyRules);
      flashSaveNotice(`已新增隐私直通规则 ${trimmed}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : '存储写入失败';
      setSaveError(`新增隐私规则失败：${reason}`);
    }
  };

  const handleRemovePrivacyRule = async (ruleToRemove: string) => {
    const nextRules = customPrivacyRules.filter((r) => r !== ruleToRemove);
    try {
      const nextSettings = await saveSettingsViaBackground({
        customPrivacyRules: nextRules,
      });
      setSaveError(null);
      setCustomPrivacyRules(nextSettings.customPrivacyRules);
      flashSaveNotice(`已删除隐私直通规则 ${ruleToRemove}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : '存储写入失败';
      setSaveError(`删除隐私规则失败：${reason}`);
    }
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
        <div className="mx-auto max-w-3xl px-6 py-4">
          <div className="flex items-center justify-between gap-4">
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
                  <span className="text-amber-300/80">
                    · {saveShortcutHint}
                  </span>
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

          {saveError && (
            <div
              role="alert"
              className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/12 px-3.5 py-2.5 text-xs font-medium leading-relaxed text-rose-300"
            >
              {saveError}
            </div>
          )}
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
            noValidate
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
                  onChange={(e) => handleModelChange(e.target.value)}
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
                  onChange={(e) => handleApiKeyChange(e.target.value)}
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

          {/* 悬浮胶囊显示模式（二选一：始终常驻 / 仅专注时显示） */}
          <div className="mt-6 rounded-2xl border border-white/10 bg-slate-900/50 p-4">
            <div>
              <p className="text-sm font-medium text-slate-100">
                悬浮胶囊显示模式
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-400">
                控制页面角落极简状态胶囊的可见范围。无论何种模式，网银、邮箱、登录页与本地地址均强制零注入，全屏播放时自动隐藏。
              </p>
            </div>

            <div
              role="radiogroup"
              aria-label="悬浮胶囊显示模式"
              className="mt-3.5 grid gap-2.5 sm:grid-cols-2"
            >
              {PILL_VISIBILITY_MODE_OPTIONS.map((option) => {
                const selected =
                  (preferences.pillVisibilityMode ?? 'always_on') ===
                  option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handlePillVisibilityModeChange(option.mode)}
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
                    onClick={() => handleStartupPromptModeChange(option.mode)}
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
                {PREFERENCE_SECONDS_BOUNDS.gracePeriodSec.label}（秒）
              </label>
              <input
                id="pref-grace"
                type="number"
                min={PREFERENCE_SECONDS_BOUNDS.gracePeriodSec.min}
                max={PREFERENCE_SECONDS_BOUNDS.gracePeriodSec.max}
                aria-invalid={Boolean(prefErrors.gracePeriodSec)}
                value={prefDrafts.gracePeriodSec}
                onChange={(e) =>
                  handleNumericPrefChange('gracePeriodSec', e.target.value)
                }
                className={`mt-1.5 w-full rounded-xl border bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
                  prefErrors.gracePeriodSec
                    ? 'border-rose-500/70 focus:border-rose-400'
                    : 'border-white/12 focus:border-emerald-500'
                }`}
              />
              {prefErrors.gracePeriodSec && (
                <p className="mt-1.5 text-xs text-rose-400">
                  {prefErrors.gracePeriodSec}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="pref-recheck"
                className="block text-sm font-medium text-slate-200"
              >
                {PREFERENCE_SECONDS_BOUNDS.feedRecheckSec.label}（秒）
              </label>
              <input
                id="pref-recheck"
                type="number"
                min={PREFERENCE_SECONDS_BOUNDS.feedRecheckSec.min}
                max={PREFERENCE_SECONDS_BOUNDS.feedRecheckSec.max}
                aria-invalid={Boolean(prefErrors.feedRecheckSec)}
                value={prefDrafts.feedRecheckSec}
                onChange={(e) =>
                  handleNumericPrefChange('feedRecheckSec', e.target.value)
                }
                className={`mt-1.5 w-full rounded-xl border bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
                  prefErrors.feedRecheckSec
                    ? 'border-rose-500/70 focus:border-rose-400'
                    : 'border-white/12 focus:border-emerald-500'
                }`}
              />
              {prefErrors.feedRecheckSec && (
                <p className="mt-1.5 text-xs text-rose-400">
                  {prefErrors.feedRecheckSec}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="pref-nudge"
                className="block text-sm font-medium text-slate-200"
              >
                {PREFERENCE_SECONDS_BOUNDS.softNudgeSec.label}（秒）
              </label>
              <input
                id="pref-nudge"
                type="number"
                min={PREFERENCE_SECONDS_BOUNDS.softNudgeSec.min}
                max={PREFERENCE_SECONDS_BOUNDS.softNudgeSec.max}
                aria-invalid={Boolean(prefErrors.softNudgeSec)}
                value={prefDrafts.softNudgeSec}
                onChange={(e) =>
                  handleNumericPrefChange('softNudgeSec', e.target.value)
                }
                className={`mt-1.5 w-full rounded-xl border bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
                  prefErrors.softNudgeSec
                    ? 'border-rose-500/70 focus:border-rose-400'
                    : 'border-white/12 focus:border-emerald-500'
                }`}
              />
              {prefErrors.softNudgeSec && (
                <p className="mt-1.5 text-xs text-rose-400">
                  {prefErrors.softNudgeSec}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="pref-snooze"
                className="block text-sm font-medium text-slate-200"
              >
                {PREFERENCE_SECONDS_BOUNDS.snoozeSec.label}（秒）
              </label>
              <input
                id="pref-snooze"
                type="number"
                min={PREFERENCE_SECONDS_BOUNDS.snoozeSec.min}
                max={PREFERENCE_SECONDS_BOUNDS.snoozeSec.max}
                aria-invalid={Boolean(prefErrors.snoozeSec)}
                value={prefDrafts.snoozeSec}
                onChange={(e) =>
                  handleNumericPrefChange('snoozeSec', e.target.value)
                }
                className={`mt-1.5 w-full rounded-xl border bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
                  prefErrors.snoozeSec
                    ? 'border-rose-500/70 focus:border-rose-400'
                    : 'border-white/12 focus:border-emerald-500'
                }`}
              />
              {prefErrors.snoozeSec && (
                <p className="mt-1.5 text-xs text-rose-400">
                  {prefErrors.snoozeSec}
                </p>
              )}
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
              onClick={handleToggleEnableWrapUp}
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
