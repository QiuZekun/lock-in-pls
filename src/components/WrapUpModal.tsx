import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  buildMarkdownFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatSessionLogMarkdown,
} from '../core/markdown';
import type { SessionLog, SessionLogRef, SessionState } from '../types/state';
import { computeSessionDurationMin } from '../utils/time';

export interface WrapUpSaveInput {
  takeaway: string;
  refs: SessionLogRef[];
  sessionSnapshot: SessionState;
}

export interface WrapUpModalProps {
  session: SessionState;
  /** modal: 页面 Shadow DOM 居中浮层；embedded: Popup 内嵌紧凑面板 */
  variant?: 'modal' | 'embedded';
  onSave: (input: WrapUpSaveInput) => Promise<SessionLog>;
  onSkip: (sessionSnapshot: SessionState) => Promise<void>;
  onClose: () => void;
}

const RECOMMENDED_CHAR_COUNT = 20;

export function WrapUpModal({
  session,
  variant = 'modal',
  onSave,
  onSkip,
  onClose,
}: WrapUpModalProps) {
  const isEmbedded = variant === 'embedded';

  const refs = useMemo(() => {
    const seen = new Set<string>();
    return session.onTrackRefs.filter((item) => {
      if (!item.url || seen.has(item.url)) {
        return false;
      }
      seen.add(item.url);
      return true;
    });
  }, [session.onTrackRefs]);

  const [phase, setPhase] = useState<'edit' | 'export'>('edit');
  const [takeaway, setTakeaway] = useState('');
  const [selectedUrls, setSelectedUrls] = useState<Set<string>>(
    () => new Set(refs.map((ref) => ref.url)),
  );
  const [busyAction, setBusyAction] = useState<'save' | 'skip' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [savedLog, setSavedLog] = useState<SessionLog | null>(null);
  const [copied, setCopied] = useState(false);
  const [downloaded, setDownloaded] = useState(false);

  const [initialDurationMin] = useState(() =>
    computeSessionDurationMin(session),
  );

  const modalBackdropRef = useRef<HTMLDivElement>(null);
  const modalCardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const downloadBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const downloadTimerRef = useRef<number | null>(null);

  const charCount = useMemo(
    () => Array.from(takeaway.trim()).length,
    [takeaway],
  );
  const markdownPreview = useMemo(
    () => (savedLog ? formatSessionLogMarkdown(savedLog) : ''),
    [savedLog],
  );

  // 清理反馈定时器
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (downloadTimerRef.current !== null) {
        window.clearTimeout(downloadTimerRef.current);
      }
    };
  }, []);

  // 阶段 A：自动聚焦输入框并拦截原生 keypress 冒泡，防止 B 站 / YouTube 单键快捷键误触
  useEffect(() => {
    if (phase !== 'edit') return;
    const el = inputRef.current;
    if (!el) return;

    const focusTimer = window.setTimeout(() => {
      el.focus();
    }, 15);

    const stopKeypress = (event: globalThis.KeyboardEvent) => {
      event.stopPropagation();
    };
    el.addEventListener('keypress', stopKeypress);

    return () => {
      window.clearTimeout(focusTimer);
      el.removeEventListener('keypress', stopKeypress);
    };
  }, [phase]);

  // 阶段 B：切换至导出预览后聚焦「完成关闭」，支持直接按 Enter / Esc 关闭
  useEffect(() => {
    if (phase !== 'export') return;
    const focusTimer = window.setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 15);
    return () => {
      window.clearTimeout(focusTimer);
    };
  }, [phase]);

  // 模态框外层冒泡阶段阻断原生 keypress 事件泄漏至宿主页
  useEffect(() => {
    if (isEmbedded) return;
    const container = modalBackdropRef.current ?? modalCardRef.current;
    if (!container) return;

    const stopNativeKeypress = (event: globalThis.KeyboardEvent) => {
      event.stopPropagation();
    };
    container.addEventListener('keypress', stopNativeKeypress);
    return () => {
      container.removeEventListener('keypress', stopNativeKeypress);
    };
  }, [isEmbedded]);

  // 全局键盘快捷键与宿主页隔离（阶段 B 支持 Esc / Enter 关闭；浮层模式下阻断宿主页快捷键）
  useEffect(() => {
    const isEventInsideModal = (event: Event): boolean => {
      const path =
        typeof event.composedPath === 'function' ? event.composedPath() : [];
      const cardEl = modalCardRef.current;
      if (
        cardEl &&
        (path.includes(cardEl) ||
          (event.target instanceof Node && cardEl.contains(event.target)))
      ) {
        return true;
      }
      const backdropEl = modalBackdropRef.current;
      if (
        backdropEl &&
        (path.includes(backdropEl) ||
          (event.target instanceof Node && backdropEl.contains(event.target)))
      ) {
        return true;
      }
      return false;
    };

    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      const hasModifier = event.metaKey || event.ctrlKey || event.altKey;

      if (phase === 'export') {
        if (event.key === 'Escape' && !hasModifier) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }

        if (event.key === 'Enter' && !event.isComposing && !hasModifier) {
          const path =
            typeof event.composedPath === 'function'
              ? event.composedPath()
              : [];
          const onActionBtn =
            (copyBtnRef.current !== null &&
              path.includes(copyBtnRef.current)) ||
            (downloadBtnRef.current !== null &&
              path.includes(downloadBtnRef.current));

          if (!onActionBtn) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
        }
      }

      if (!isEmbedded) {
        if (event.key === 'Escape' && !hasModifier && phase === 'edit') {
          event.preventDefault();
          event.stopPropagation();
          inputRef.current?.focus();
          return;
        }

        // 来自模态框内部（如 inputRef）的按键不在 window 捕获阶段截断，使 Shadow DOM 内 React onKeyDown 正常响应 Enter 保存；
        // 模态框内部元素按键统一在容器冒泡阶段阻断，避免触发宿主页快捷键。
        if (!isEventInsideModal(event)) {
          event.stopPropagation();
        }
      }
    };

    const handleWindowKeyUpOrPress = (event: globalThis.KeyboardEvent) => {
      if (!isEmbedded && !isEventInsideModal(event)) {
        event.stopPropagation();
      }
    };

    window.addEventListener('keydown', handleWindowKeyDown, true);
    window.addEventListener('keyup', handleWindowKeyUpOrPress, true);
    window.addEventListener('keypress', handleWindowKeyUpOrPress, true);

    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      window.removeEventListener('keyup', handleWindowKeyUpOrPress, true);
      window.removeEventListener('keypress', handleWindowKeyUpOrPress, true);
    };
  }, [isEmbedded, onClose, phase]);

  const toggleRefSelection = (url: string) => {
    setSelectedUrls((prev) => {
      const next = new Set(prev);
      if (next.has(url)) {
        next.delete(url);
      } else {
        next.add(url);
      }
      return next;
    });
  };

  const handleSelectAll = () => {
    setSelectedUrls(new Set(refs.map((item) => item.url)));
  };

  const handleInvertSelection = () => {
    setSelectedUrls((prev) => {
      const next = new Set<string>();
      for (const item of refs) {
        if (!prev.has(item.url)) {
          next.add(item.url);
        }
      }
      return next;
    });
  };

  const handleSave = useCallback(async () => {
    if (busyAction !== null) return;
    setBusyAction('save');
    setErrorMsg(null);

    const chosenRefs: SessionLogRef[] = refs
      .filter((item) => selectedUrls.has(item.url))
      .map(({ title, url }) => ({ title, url }));

    try {
      const log = await onSave({
        takeaway: takeaway.trim(),
        refs: chosenRefs,
        sessionSnapshot: session,
      });
      setSavedLog(log);
      setPhase('export');
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : '保存收尾笔记失败，请重试',
      );
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, onSave, refs, selectedUrls, session, takeaway]);

  const handleSkip = async () => {
    if (busyAction !== null) return;
    setBusyAction('skip');
    setErrorMsg(null);
    try {
      await onSkip(session);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '结束专注失败，请重试');
      setBusyAction(null);
    }
  };

  const handleCopyMarkdown = async () => {
    if (!markdownPreview) return;
    setErrorMsg(null);
    const ok = await copyMarkdownToClipboard(markdownPreview);
    if (!ok) {
      setErrorMsg('复制失败，请手动选中下方预览文本复制');
      return;
    }
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  const handleDownloadMarkdown = () => {
    if (!savedLog || !markdownPreview) return;
    const filename = buildMarkdownFilename(savedLog);
    downloadMarkdownFile(markdownPreview, filename);
    setDownloaded(true);
    if (downloadTimerRef.current !== null) {
      window.clearTimeout(downloadTimerRef.current);
    }
    downloadTimerRef.current = window.setTimeout(() => {
      setDownloaded(false);
    }, 2000);
  };

  const stopKeyBubble = (e: ReactKeyboardEvent<HTMLElement>) => {
    e.stopPropagation();
  };

  const handleCardKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    e.stopPropagation();
    if (
      phase === 'edit' &&
      e.key === 'Enter' &&
      !e.nativeEvent.isComposing &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !(e.target instanceof HTMLButtonElement)
    ) {
      e.preventDefault();
      void handleSave();
    }
  };

  const cardBody = (
    <div
      ref={modalCardRef}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={handleCardKeyDown}
      onKeyUp={stopKeyBubble}
      className={
        isEmbedded
          ? 'mt-3 space-y-3.5 text-slate-100'
          : 'lip-surface-card lip-modal-in w-full max-w-[468px] rounded-2xl p-5 text-slate-100'
      }
    >
      {phase === 'edit' ? (
        /* ======================== 阶段 A：填写与勾选 ======================== */
        <>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  收尾沉淀
                </span>
                <span className="text-xs font-medium text-slate-400 tabular-nums">
                  专注 {initialDurationMin} 分钟
                </span>
              </div>
              <h2
                className={`mt-2 font-semibold tracking-tight break-words text-slate-50 select-text ${
                  isEmbedded ? 'text-sm' : 'text-base'
                }`}
              >
                {session.intent}
              </h2>
            </div>
          </div>

          {errorMsg && (
            <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {errorMsg}
            </p>
          )}

          {/* 20 字一句话结论输入 */}
          <div className={isEmbedded ? 'space-y-1.5' : 'mt-4 space-y-1.5'}>
            <div className="flex items-baseline justify-between gap-2">
              <label
                htmlFor="lock-in-pls-wrapup-input"
                className="text-xs font-medium text-slate-300"
              >
                用 20 字写下刚才查到了什么 / 结论是什么
              </label>
              <span
                className={`shrink-0 text-xs tabular-nums ${
                  charCount > RECOMMENDED_CHAR_COUNT
                    ? 'text-amber-300'
                    : 'text-slate-500'
                }`}
              >
                {charCount} / {RECOMMENDED_CHAR_COUNT} 字
              </span>
            </div>

            <input
              id="lock-in-pls-wrapup-input"
              ref={inputRef}
              type="search"
              name="lock-in-pls-wrapup-takeaway"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-autocomplete="none"
              data-1p-ignore="true"
              data-lpignore="true"
              data-bwignore="true"
              data-form-type="other"
              autoFocus
              value={takeaway}
              onChange={(e) => setTakeaway(e.target.value)}
              onKeyUp={stopKeyBubble}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSave();
                }
              }}
              placeholder="可留空；例如：补 GND 参考点后仿真收敛正常"
              className="w-full appearance-none rounded-xl border border-white/12 bg-slate-900/95 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          {/* 正事参考链接勾选列表 */}
          <div className={isEmbedded ? 'space-y-1.5' : 'mt-4 space-y-2'}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-300">
                正事参考链接
                {refs.length > 0 && (
                  <span className="ml-1.5 text-slate-500 tabular-nums">
                    （已选 {selectedUrls.size} / {refs.length}）
                  </span>
                )}
              </span>

              {refs.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleSelectAll}
                    disabled={selectedUrls.size === refs.length}
                    className="cursor-pointer rounded-md px-2 py-0.5 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200 disabled:cursor-default disabled:opacity-40"
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={handleInvertSelection}
                    className="cursor-pointer rounded-md px-2 py-0.5 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
                  >
                    反选
                  </button>
                </div>
              )}
            </div>

            {refs.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-slate-900/55 px-3.5 py-3 text-xs leading-relaxed text-slate-400">
                本次专注暂无记录到的正事网页链接，可直接保存文字小结。
              </div>
            ) : (
              <ul
                className={`space-y-1.5 overflow-y-auto rounded-xl border border-white/10 bg-slate-900/55 p-2 ${
                  isEmbedded ? 'max-h-36' : 'max-h-44'
                }`}
              >
                {refs.map((ref) => {
                  const checked = selectedUrls.has(ref.url);
                  return (
                    <li key={ref.url}>
                      <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 transition-colors duration-150 hover:bg-slate-800/70">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleRefSelection(ref.url)}
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-emerald-500"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium text-slate-200">
                            {ref.title || ref.url}
                          </span>
                          <span className="block truncate text-xs text-slate-500">
                            {ref.url}
                          </span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* 阶段 A 底部操作按钮 */}
          <div className={isEmbedded ? 'space-y-2 pt-1' : 'mt-5 space-y-2'}>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={busyAction !== null}
              className="w-full cursor-pointer rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === 'save'
                ? '正在保存...'
                : '保存并生成笔记（Enter）'}
            </button>
            <button
              type="button"
              onClick={() => void handleSkip()}
              disabled={busyAction !== null}
              className="w-full cursor-pointer rounded-xl border border-white/10 bg-slate-900/90 py-2 text-xs font-medium text-slate-400 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 hover:text-slate-200 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === 'skip' ? '正在结束...' : '跳过直接结束'}
            </button>
          </div>
        </>
      ) : (
        /* ======================== 阶段 B：保存后即时导出 ======================== */
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
              笔记已保存至最近记录
            </span>
            {savedLog && (
              <span className="text-xs text-slate-400 tabular-nums">
                {savedLog.durationMin} 分钟 · {savedLog.refs.length} 条链接
              </span>
            )}
          </div>

          {errorMsg && (
            <p className="mt-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {errorMsg}
            </p>
          )}

          {/* Markdown 预览框 */}
          <div className={isEmbedded ? '' : 'mt-3.5'}>
            <pre
              className={`overflow-y-auto rounded-xl border border-white/10 bg-slate-900/80 p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-slate-200 select-text ${
                isEmbedded ? 'max-h-44' : 'max-h-56'
              }`}
            >
              {markdownPreview}
            </pre>
          </div>

          {/* 阶段 B 导出与关闭动作 */}
          <div className={isEmbedded ? 'space-y-2 pt-1' : 'mt-4 space-y-2'}>
            <div className="grid grid-cols-2 gap-2">
              <button
                ref={copyBtnRef}
                type="button"
                onClick={() => void handleCopyMarkdown()}
                className={`cursor-pointer rounded-xl px-3 py-2.5 text-xs font-semibold transition-colors duration-150 ${
                  copied
                    ? 'border border-emerald-400/50 bg-emerald-500/20 text-emerald-300'
                    : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                }`}
              >
                {copied ? '已复制 ✓' : '一键复制 Markdown'}
              </button>
              <button
                ref={downloadBtnRef}
                type="button"
                onClick={handleDownloadMarkdown}
                className={`cursor-pointer rounded-xl border px-3 py-2.5 text-xs font-medium transition-colors duration-150 ${
                  downloaded
                    ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                    : 'border-white/12 bg-slate-900 text-slate-100 hover:border-white/20 hover:bg-slate-800'
                }`}
              >
                {downloaded ? '已触发下载 ✓' : '下载 .md 文件'}
              </button>
            </div>

            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              className="w-full cursor-pointer rounded-xl border border-white/10 bg-slate-900/75 py-2 text-xs font-medium text-slate-300 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 hover:text-slate-100"
            >
              完成关闭（Enter / Esc）
            </button>
          </div>
        </>
      )}
    </div>
  );

  if (isEmbedded) {
    return cardBody;
  }

  return (
    <div
      ref={modalBackdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="专注收尾沉淀与 Markdown 导出"
      onKeyDown={stopKeyBubble}
      onKeyUp={stopKeyBubble}
      onClick={(e) => {
        e.stopPropagation();
        if (phase === 'export') {
          onClose();
        } else {
          inputRef.current?.focus();
        }
      }}
      className="lip-backdrop-in pointer-events-auto fixed inset-0 z-[2147483646] flex items-center justify-center bg-slate-950/72 p-4 backdrop-blur-sm select-none"
    >
      {cardBody}
    </div>
  );
}
