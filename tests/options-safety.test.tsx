// @vitest-environment happy-dom
import React, { act } from 'react';
import ReactDOM, { type Root } from 'react-dom/client';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  App as OptionsApp,
  PREFERENCE_SECONDS_BOUNDS,
} from '../entrypoints/options/App';
import {
  DEFAULT_USER_SETTINGS,
  STORAGE_KEYS,
} from '../src/constants/defaults';
import { getUserSettings } from '../src/core/storage';
import type { BackgroundRequestMessage } from '../src/types/messages';

(
  globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
    defineBackground?: (fn: () => void) => () => void;
  }
).IS_REACT_ACT_ENVIRONMENT = true;
(
  globalThis as typeof globalThis & {
    defineBackground?: (fn: () => void) => () => void;
  }
).defineBackground = (fn) => fn;

let dispatchBackgroundRequestFn: (
  message: BackgroundRequestMessage,
  sender: chrome.runtime.MessageSender,
) => Promise<unknown>;

beforeAll(async () => {
  const bgMod = await import('../entrypoints/background');
  dispatchBackgroundRequestFn = bgMod.dispatchBackgroundRequest;
});

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

function installSharedChromeStorage(options?: {
  beforeUpdateSettings?: (
    msg: Extract<BackgroundRequestMessage, { type: 'UPDATE_USER_SETTINGS' }>,
  ) => Promise<void>;
}) {
  const store: Record<string, unknown> = {
    [STORAGE_KEYS.USER_SETTINGS]: structuredClone(DEFAULT_USER_SETTINGS),
  };
  const listeners = new Set<StorageChangeListener>();
  let nextWriteError: Error | null = null;
  let nextMessageError: string | null = null;
  let getDelayMs = 0;
  const sentMessages: BackgroundRequestMessage[] = [];

  const local = {
    get: vi.fn(async (keys?: string | string[] | null) => {
      if (getDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, getDelayMs));
      }
      if (!keys) return structuredClone(store);
      if (typeof keys === 'string') {
        return keys in store ? { [keys]: structuredClone(store[keys]) } : {};
      }
      const picked: Record<string, unknown> = {};
      for (const k of keys) {
        if (k in store) picked[k] = structuredClone(store[k]);
      }
      return picked;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      if (nextWriteError) {
        const err = nextWriteError;
        nextWriteError = null;
        throw err;
      }
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = {
          oldValue: k in store ? structuredClone(store[k]) : undefined,
          newValue: structuredClone(v),
        };
        store[k] = structuredClone(v);
      }
      for (const listener of listeners) {
        listener(changes, 'local');
      }
    }),
  };

  const sendMessage = vi.fn(async (msg: BackgroundRequestMessage) => {
    sentMessages.push(structuredClone(msg));

    if (nextMessageError) {
      const errText = nextMessageError;
      nextMessageError = null;
      return { ok: false, error: errText };
    }

    if (msg.type === 'UPDATE_USER_SETTINGS') {
      if (options?.beforeUpdateSettings) {
        await options.beforeUpdateSettings(msg);
      }
      try {
        const data = await dispatchBackgroundRequestFn(
          msg,
          {} as chrome.runtime.MessageSender,
        );
        return { ok: true, data };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return {
      ok: true,
      data: { connected: true, latencyMs: 120, model: 'gpt-4o-mini' },
    };
  });

  vi.stubGlobal('chrome', {
    storage: {
      local,
      onChanged: {
        addListener: vi.fn((fn: StorageChangeListener) => {
          listeners.add(fn);
        }),
        removeListener: vi.fn((fn: StorageChangeListener) => {
          listeners.delete(fn);
        }),
      },
    },
    runtime: {
      id: 'test-ext-id',
      getURL: vi.fn((path: string) => `chrome-extension://test-ext-id/${path}`),
      sendMessage,
    },
    tabs: {
      create: vi.fn(async () => ({ id: 88 })),
    },
  });

  return {
    local,
    sendMessage,
    sentMessages,
    setGetDelayMs(ms: number) {
      getDelayMs = ms;
    },
    failNextSet(error: Error) {
      nextWriteError = error;
    },
    failNextBackgroundMessage(errorText: string) {
      nextMessageError = errorText;
    },
  };
}

function setInputValue(input: HTMLInputElement, nextValue: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(input, nextValue);
  } else {
    input.value = nextValue;
  }
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

function findSaveButton(container: HTMLElement): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('保存'),
  );
  if (!btn) {
    throw new Error('Save button not found');
  }
  return btn;
}

describe('Phase 7.0-B & 7.0-D Options Incremental Save, Background Queue Serialization & Versioned Draft Retention', () => {
  const mountedInstances: Array<{ root: Root; container: HTMLElement }> = [];

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(async () => {
    while (mountedInstances.length > 0) {
      const inst = mountedInstances.pop()!;
      await act(async () => {
        inst.root.unmount();
      });
      inst.container.remove();
    }
    vi.unstubAllGlobals();
  });

  async function renderOptionsTab() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    mountedInstances.push({ root, container });
    await act(async () => {
      root.render(<OptionsApp />);
    });
    return { container, root };
  }

  it('[QA-10] prevents dual-open Options pages from overwriting each other via field-granular dirty patches and live non-dirty syncing', async () => {
    installSharedChromeStorage();

    // Open two independent Options instances simultaneously (Tab A and Tab B)
    const tabA = await renderOptionsTab();
    const tabB = await renderOptionsTab();

    const apiKeyInputA = tabA.container.querySelector(
      '#api-key',
    ) as HTMLInputElement;
    const modelInputA = tabA.container.querySelector(
      '#api-model',
    ) as HTMLInputElement;
    const recheckInputA = tabA.container.querySelector(
      '#pref-recheck',
    ) as HTMLInputElement;

    const modelInputB = tabB.container.querySelector(
      '#api-model',
    ) as HTMLInputElement;
    const recheckInputB = tabB.container.querySelector(
      '#pref-recheck',
    ) as HTMLInputElement;

    // 1. Tab A edits ONLY apiKey (does NOT save yet)
    await act(async () => {
      setInputValue(apiKeyInputA, 'sk-live-from-tab-A');
    });

    // 2. Tab B edits model and feedRecheckSec, then saves
    await act(async () => {
      setInputValue(modelInputB, 'deepseek-chat');
      setInputValue(recheckInputB, '120');
    });
    await act(async () => {
      findSaveButton(tabB.container).click();
    });

    // 3. Tab A automatically syncs non-dirty fields (model & feedRecheckSec) while preserving its dirty apiKey draft!
    expect(modelInputA.value).toBe('deepseek-chat');
    expect(recheckInputA.value).toBe('120');
    expect(apiKeyInputA.value).toBe('sk-live-from-tab-A');

    // 4. Now Tab A saves — MUST only patch api.apiKey and NEVER roll back Tab B's model or feedRecheckSec!
    await act(async () => {
      findSaveButton(tabA.container).click();
    });

    const finalSettings = await getUserSettings();
    expect(finalSettings.api.apiKey).toBe('sk-live-from-tab-A');
    expect(finalSettings.api.model).toBe('deepseek-chat');
    expect(finalSettings.preferences.feedRecheckSec).toBe(120);
    expect(finalSettings.preferences.gracePeriodSec).toBe(45);
  });

  it('[N-02] serializes concurrent UPDATE_USER_SETTINGS patches from dual Options tabs through Background single-process lock and surfaces background errors without silent loss', async () => {
    const storageEnv = installSharedChromeStorage();

    const tabA = await renderOptionsTab();
    const tabB = await renderOptionsTab();

    const apiKeyInputA = tabA.container.querySelector(
      '#api-key',
    ) as HTMLInputElement;
    const graceInputA = tabA.container.querySelector(
      '#pref-grace',
    ) as HTMLInputElement;

    const modelInputB = tabB.container.querySelector(
      '#api-model',
    ) as HTMLInputElement;
    const privacyInputB = tabB.container.querySelector(
      'input[aria-label="新增自定义隐私规则"]',
    ) as HTMLInputElement;
    const addPrivacyBtnB = Array.from(
      tabB.container.querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === '新增规则')!;

    await act(async () => {
      setInputValue(apiKeyInputA, 'sk-concurrent-tab-A');
      setInputValue(graceInputA, '75');
      setInputValue(modelInputB, 'gemini-2.5-flash');
      setInputValue(privacyInputB, 'corp.internal.local');
    });

    // Inject 15ms storage.local.get latency before concurrent writes so unserialized multi-process read-modify-write would overwrite sibling patches
    storageEnv.setGetDelayMs(15);

    // Fire Save on Tab A, Save on Tab B, and Add Privacy Rule on Tab B CONCURRENTLY at the exact same tick!
    await act(async () => {
      findSaveButton(tabA.container).click();
      findSaveButton(tabB.container).click();
      addPrivacyBtnB.click();
      await new Promise((resolve) => setTimeout(resolve, 90));
    });
    storageEnv.setGetDelayMs(0);

    // Verify all writes went through Background UPDATE_USER_SETTINGS messages
    const updateMsgs = storageEnv.sentMessages.filter(
      (m) => m.type === 'UPDATE_USER_SETTINGS',
    );
    expect(updateMsgs).toHaveLength(3);

    // Every single field from all 3 concurrent patches MUST be preserved!
    const persisted = await getUserSettings();
    expect(persisted.api.apiKey).toBe('sk-concurrent-tab-A');
    expect(persisted.api.model).toBe('gemini-2.5-flash');
    expect(persisted.preferences.gracePeriodSec).toBe(75);
    expect(persisted.customPrivacyRules).toEqual(['corp.internal.local']);

    // Also verify high-risk domain add routes via UPDATE_USER_SETTINGS and cleanly surfaces background transport failure
    const domainInputA = tabA.container.querySelector(
      'input[aria-label="新增高危域名"]',
    ) as HTMLInputElement;
    const addDomainBtnA = Array.from(
      tabA.container.querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === '新增域名')!;

    await act(async () => {
      setInputValue(domainInputA, 'reddit.com');
    });

    storageEnv.failNextBackgroundMessage('无法连接到扩展后台服务');
    await act(async () => {
      addDomainBtnA.click();
    });

    expect(tabA.container.querySelector('[role="alert"]')?.textContent).toContain(
      '无法连接到扩展后台服务',
    );
    expect(domainInputA.value).toBe('reddit.com');

    // Immediate retry succeeds via Background UPDATE_USER_SETTINGS
    await act(async () => {
      addDomainBtnA.click();
    });
    expect(tabA.container.querySelector('[role="alert"]')).toBeNull();
    expect(
      (await getUserSettings()).highRiskDomains.some(
        (r) => r.domain === 'reddit.com',
      ),
    ).toBe(true);
  });

  it('[N-06] preserves user latest draft and dirty status when fields are edited back to their original baseline values while an async save is in flight', async () => {
    let releaseInFlightSave: (() => void) | null = null;
    let blockFirstSave = true;

    installSharedChromeStorage({
      beforeUpdateSettings: async () => {
        if (!blockFirstSave) return;
        blockFirstSave = false;
        await new Promise<void>((resolve) => {
          releaseInFlightSave = resolve;
        });
      },
    });

    const { container } = await renderOptionsTab();

    const modelInput = container.querySelector(
      '#api-model',
    ) as HTMLInputElement;
    const graceInput = container.querySelector(
      '#pref-grace',
    ) as HTMLInputElement;
    const wrapUpSwitch = container.querySelector(
      'button[role="switch"]',
    ) as HTMLButtonElement;

    // Initial baselines: model = 'gpt-4o-mini', gracePeriodSec = '45', enableWrapUp = true
    expect(modelInput.value).toBe('gpt-4o-mini');
    expect(graceInput.value).toBe('45');
    expect(wrapUpSwitch.getAttribute('aria-checked')).toBe('true');

    // 1. User modifies all 3 fields away from baseline
    await act(async () => {
      setInputValue(modelInput, 'deepseek-chat');
      setInputValue(graceInput, '90');
      wrapUpSwitch.click();
    });
    expect(wrapUpSwitch.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('有未保存更改');

    // 2. Click Save -> save #1 ('deepseek-chat', 90, false) is now in-flight!
    const saveBtn = findSaveButton(container);
    await act(async () => {
      saveBtn.click();
    });
    expect(releaseInFlightSave).not.toBeNull();
    expect(saveBtn.textContent).toBe('保存中...');

    // 3. WHILE save #1 is in-flight, user reverts all 3 fields BACK to their original baseline values!
    await act(async () => {
      setInputValue(modelInput, 'gpt-4o-mini');
      setInputValue(graceInput, '45');
      wrapUpSwitch.click();
    });
    expect(modelInput.value).toBe('gpt-4o-mini');
    expect(graceInput.value).toBe('45');
    expect(wrapUpSwitch.getAttribute('aria-checked')).toBe('true');

    // 4. In-flight save #1 resolves with ('deepseek-chat', 90, false) and triggers storage.onChanged
    await act(async () => {
      releaseInFlightSave!();
    });

    // Storage currently holds save #1's payload ('deepseek-chat', 90, false),
    // BUT the UI MUST NOT overwrite user's mid-save reverted drafts and MUST remain dirty!
    const midStorage = await getUserSettings();
    expect(midStorage.api.model).toBe('deepseek-chat');
    expect(midStorage.preferences.gracePeriodSec).toBe(90);
    expect(midStorage.preferences.enableWrapUp).toBe(false);

    expect(modelInput.value).toBe('gpt-4o-mini');
    expect(graceInput.value).toBe('45');
    expect(wrapUpSwitch.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('有未保存更改');

    // 5. User clicks Save a 2nd time -> persists the reverted drafts ('gpt-4o-mini', 45, true) and clears dirty badge
    await act(async () => {
      findSaveButton(container).click();
    });

    const finalStorage = await getUserSettings();
    expect(finalStorage.api.model).toBe('gpt-4o-mini');
    expect(finalStorage.preferences.gracePeriodSec).toBe(45);
    expect(finalStorage.preferences.enableWrapUp).toBe(true);
    expect(container.textContent).not.toContain('有未保存更改');
    expect(container.textContent).toContain('全部配置已保存');
  });

  it('[QA-11] unlocks the Save button via try/catch/finally on QUOTA_BYTES failure, preserves user drafts, displays red alert, and succeeds on immediate retry', async () => {
    const storageEnv = installSharedChromeStorage();
    const { container } = await renderOptionsTab();

    const apiKeyInput = container.querySelector('#api-key') as HTMLInputElement;
    const graceInput = container.querySelector(
      '#pref-grace',
    ) as HTMLInputElement;

    await act(async () => {
      setInputValue(apiKeyInput, 'sk-draft-survives-quota-error');
      setInputValue(graceInput, '90');
    });

    // Simulate QUOTA_BYTES write failure on first save attempt
    storageEnv.failNextSet(new Error('QUOTA_BYTES quota exceeded'));

    const saveBtn = findSaveButton(container);
    await act(async () => {
      saveBtn.click();
    });

    // 1. Button MUST NOT remain stuck in disabled "保存中..." state
    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.textContent).toBe('保存配置');

    // 2. User drafts remain intact and top red alert clearly reports the failure
    expect(apiKeyInput.value).toBe('sk-draft-survives-quota-error');
    expect(graceInput.value).toBe('90');
    const alertBox = container.querySelector('[role="alert"]');
    expect(alertBox).not.toBeNull();
    expect(alertBox?.textContent).toContain('QUOTA_BYTES');

    // 3. Immediate retry succeeds and clears the red error alert
    await act(async () => {
      saveBtn.click();
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('全部配置已保存');

    const persisted = await getUserSettings();
    expect(persisted.api.apiKey).toBe('sk-draft-survives-quota-error');
    expect(persisted.preferences.gracePeriodSec).toBe(90);
  });

  it('[QA-16] shares unified min/max bounds across inputs, Save button, and Cmd/Ctrl+S shortcut, rejecting out-of-range values with clear Chinese error prompts', async () => {
    const storageEnv = installSharedChromeStorage();
    const { container } = await renderOptionsTab();

    const graceInput = container.querySelector(
      '#pref-grace',
    ) as HTMLInputElement;
    const recheckInput = container.querySelector(
      '#pref-recheck',
    ) as HTMLInputElement;
    const nudgeInput = container.querySelector(
      '#pref-nudge',
    ) as HTMLInputElement;
    const snoozeInput = container.querySelector(
      '#pref-snooze',
    ) as HTMLInputElement;

    // 1. Input min/max attributes match unified PREFERENCE_SECONDS_BOUNDS constants
    expect(Number(graceInput.min)).toBe(
      PREFERENCE_SECONDS_BOUNDS.gracePeriodSec.min,
    );
    expect(Number(graceInput.max)).toBe(
      PREFERENCE_SECONDS_BOUNDS.gracePeriodSec.max,
    );
    expect(Number(recheckInput.min)).toBe(
      PREFERENCE_SECONDS_BOUNDS.feedRecheckSec.min,
    );
    expect(Number(recheckInput.max)).toBe(
      PREFERENCE_SECONDS_BOUNDS.feedRecheckSec.max,
    );
    expect(Number(nudgeInput.min)).toBe(
      PREFERENCE_SECONDS_BOUNDS.softNudgeSec.min,
    );
    expect(Number(nudgeInput.max)).toBe(
      PREFERENCE_SECONDS_BOUNDS.softNudgeSec.max,
    );
    expect(Number(snoozeInput.min)).toBe(
      PREFERENCE_SECONDS_BOUNDS.snoozeSec.min,
    );
    expect(Number(snoozeInput.max)).toBe(
      PREFERENCE_SECONDS_BOUNDS.snoozeSec.max,
    );

    storageEnv.local.set.mockClear();

    // 2. Enter out-of-range feedRecheckSec = 6 (< 10) and click Save button -> rejected!
    await act(async () => {
      setInputValue(recheckInput, '6');
    });
    await act(async () => {
      findSaveButton(container).click();
    });

    expect(storageEnv.local.set).not.toHaveBeenCalled();
    const alertAfterClick = container.querySelector('[role="alert"]');
    expect(alertAfterClick?.textContent).toContain('信息流滚动重检周期');
    expect(alertAfterClick?.textContent).toContain('10–600');

    // 3. Pressing Cmd+S / Ctrl+S with out-of-range value ALSO hits the exact same validation and refuses to save!
    await act(async () => {
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 's',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(storageEnv.local.set).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '10–600',
    );

    // 4. Correcting feedRecheckSec to 45 and pressing Cmd+S saves cleanly
    await act(async () => {
      setInputValue(recheckInput, '45');
    });
    await act(async () => {
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 's',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(storageEnv.local.set).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect((await getUserSettings()).preferences.feedRecheckSec).toBe(45);
  });

  it('[Phase 8] integrates pillVisibilityMode ("始终常驻（推荐）" / "仅专注时显示") into field-granular dirty patches and mid-save versioned draft retention', async () => {
    installSharedChromeStorage();

    const tabA = await renderOptionsTab();
    const tabB = await renderOptionsTab();

    const pillRadioGroupA = tabA.container.querySelector(
      '[role="radiogroup"][aria-label="悬浮胶囊显示模式"]',
    ) as HTMLElement;
    expect(pillRadioGroupA).not.toBeNull();

    const radiosA = Array.from(
      pillRadioGroupA.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
    );
    expect(radiosA).toHaveLength(2);
    expect(radiosA[0]?.textContent).toContain('始终常驻（推荐）');
    expect(radiosA[0]?.getAttribute('aria-checked')).toBe('true');
    expect(radiosA[1]?.textContent).toContain('仅专注时显示');
    expect(radiosA[1]?.getAttribute('aria-checked')).toBe('false');

    // Tab A switches pillVisibilityMode -> 'focus_only'; Tab B edits apiKey and saves first
    const apiKeyInputB = tabB.container.querySelector(
      '#api-key',
    ) as HTMLInputElement;
    await act(async () => {
      radiosA[1]!.click();
      setInputValue(apiKeyInputB, 'sk-phase8-tab-b');
    });
    expect(tabA.container.textContent).toContain('有未保存更改');

    await act(async () => {
      findSaveButton(tabB.container).click();
    });

    // Tab A keeps its unsaved 'focus_only' selection while syncing Tab B's apiKey
    expect(radiosA[1]?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      findSaveButton(tabA.container).click();
    });

    const persisted = await getUserSettings();
    expect(persisted.preferences.pillVisibilityMode).toBe('focus_only');
    expect(persisted.api.apiKey).toBe('sk-phase8-tab-b');

    // Tab B live-syncs the updated pillVisibilityMode from Tab A
    const radiosB = Array.from(
      tabB.container
        .querySelector('[role="radiogroup"][aria-label="悬浮胶囊显示模式"]')!
        .querySelectorAll('button[role="radio"]'),
    );
    expect(radiosB[1]?.getAttribute('aria-checked')).toBe('true');
  });
});
