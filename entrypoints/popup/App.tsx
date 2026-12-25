export function App() {
  return (
    <main className="w-[360px] bg-slate-950 p-4 text-slate-100">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400" />
          <h1 className="text-base font-semibold tracking-tight">lock-in-pls</h1>
        </div>
        <span className="rounded-full border border-slate-800 bg-slate-900 px-2 py-0.5 text-xs text-slate-400">
          v0.1.0 · Phase 0
        </span>
      </div>
      <p className="mt-2.5 text-xs leading-relaxed text-slate-400">
        基于意图与页面语义的 AI 专注扩展脚手架已就绪。
      </p>
    </main>
  );
}
