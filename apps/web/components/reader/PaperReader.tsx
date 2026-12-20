"use client";

import { useLiveQuery } from "dexie-react-hooks";
import {
  AlignLeft,
  ArrowLeft,
  Download,
  FileText,
  ListTree,
  Loader2,
  MessagesSquare,
  Minus,
  Moon,
  MoreHorizontal,
  PanelRight,
  Plus,
  ScanSearch,
  Settings2,
  Sun,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { MobileQrButton } from "@/components/MobileQrButton";
import { SettingsButton } from "@/components/SettingsDialog";

const ScholarPanel = dynamic(() => import("@/components/scholar/ScholarPanel").then((m) => m.ScholarPanel), {
  ssr: false,
});
import { chunkLabel, db, getChunks } from "@/lib/db";
import { usePaperAnalysis } from "@/lib/hooks/usePaperAnalysis";
import { useReparse } from "@/lib/hooks/useReparse";
import { useTranslator } from "@/lib/hooks/useTranslator";
import { buildIndex } from "@/lib/rag/search";
import { exportPdf } from "@/lib/export";
import { useReader, type LayoutMode, type ViewMode } from "@/stores/reader";
import { useSettings } from "@/stores/settings";
import { buildTermMatcher, ChunkRow } from "./ChunkRow";
import { GlossaryPanel } from "./GlossaryPanel";
import { PaperOutline } from "./PaperOutline";
import { PdfView } from "./PdfView";
import { SelectionToolbar } from "./SelectionToolbar";

const MODES: { value: ViewMode; label: string }[] = [
  { value: "original", label: "原文" },
  { value: "bilingual", label: "对照" },
  { value: "translation", label: "译文" },
];

export function PaperReader({ id, focusRef }: { id: string; focusRef?: string }) {
  // 未找到时返回 null，与“加载中”的 undefined 区分
  const paper = useLiveQuery(() => db.papers.get(id).then((p) => p ?? null), [id]);
  const chunks = useLiveQuery(() => getChunks(id), [id]);
  // 解析规则升级时先重新解析，完成后再启动 AI 预处理
  const reparse = useReparse(paper ?? undefined);
  const analysis = usePaperAnalysis(reparse.ready ? paper! : undefined, reparse.ready ? chunks : undefined);
  const glossaryReady = analysis.glossary.status === "done" || analysis.glossary.status === "error";
  const translator = useTranslator(paper?.glossary, glossaryReady);
  const {
    viewMode,
    setViewMode,
    layoutMode,
    setLayoutMode,
    sideTab,
    setSideTab,
    activeRefs,
    reset,
    regionMode,
    setRegionMode,
    mobilePanelOpen: panelOpen,
    setMobilePanelOpen: setPanelOpen,
  } = useReader();
  const openSettings = useSettings((s) => s.setOpen);
  // 小屏为抽屉；桌面端 AI 面板可收起
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [panelHidden, setPanelHidden] = useState(false);

  // 移动端默认切入沉浸流式排版（375px 屏双栏 PDF 字号过小），桌面端保持原版 PDF；支持一键切换并记住偏好
  useEffect(() => {
    const mobile = window.innerWidth < 768;
    try {
      const saved = localStorage.getItem(mobile ? "pg-layout-mobile" : "pg-layout-desktop") as LayoutMode | null;
      setLayoutMode(saved === "pdf" || saved === "reflow" ? saved : mobile ? "reflow" : "pdf");
    } catch {
      setLayoutMode(mobile ? "reflow" : "pdf");
    }
  }, [setLayoutMode]);

  const switchLayout = (next: LayoutMode) => {
    setLayoutMode(next);
    try {
      const mobile = window.innerWidth < 768;
      localStorage.setItem(mobile ? "pg-layout-mobile" : "pg-layout-desktop", next);
    } catch {}
  };
  // 左栏默认收起，把宽度留给 PDF；需要时从顶栏打开
  const [railHidden, setRailHidden] = useState(true);
  const articleRef = useRef<HTMLElement>(null);
  // 缩放：1 = 页面铺满阅读区宽度；可用按钮或 Ctrl + 滚轮调整，以鼠标所指位置为中心
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  // 缩放前记下锚点在页面内容中的相对位置，缩放后滚动回同一位置
  const anchorRef = useRef<{ fx: number; fy: number; x: number; y: number } | null>(null);
  const zoomTo = (next: number, clientX?: number, clientY?: number) => {
    const target = Math.round(Math.min(2.5, Math.max(0.5, next)) * 100) / 100;
    if (target === zoomRef.current) return;
    const pages = document.getElementById("pdf-pages");
    const article = articleRef.current;
    if (pages && article) {
      const box = article.getBoundingClientRect();
      const x = clientX ?? box.left + box.width / 2;
      const y = clientY ?? window.innerHeight / 2;
      const r = pages.getBoundingClientRect();
      anchorRef.current = { fx: (x - r.left) / r.width, fy: (y - r.top) / r.height, x, y };
    }
    setZoom(target);
  };
  const zoomBy = (delta: number) => zoomTo(Math.round((zoomRef.current + delta) * 10) / 10);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const pages = document.getElementById("pdf-pages");
    const article = articleRef.current;
    anchorRef.current = null;
    if (!anchor || !pages || !article) return;
    const r = pages.getBoundingClientRect();
    article.scrollLeft += r.left + anchor.fx * r.width - anchor.x;
    window.scrollBy(0, r.top + anchor.fy * r.height - anchor.y);
  }, [zoom]);
  useEffect(() => {
    const el = articleRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      // 指数缩放：鼠标滚轮与触控板双指捏合都平滑
      zoomTo(zoomRef.current * Math.exp(-e.deltaY * 0.0022), e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });
  // 夜间纸张：把 PDF 页面反色成深色，记在本机
  const [night, setNight] = useState(true);
  const [exportingPdf, setExportingPdf] = useState(false);
  useEffect(() => {
    try {
      // 默认深色纸张，与整体界面一致
      setNight(localStorage.getItem("pg-night") !== "0");
    } catch {}
  }, []);
  const toggleNight = () => {
    setNight((v) => {
      try {
        localStorage.setItem("pg-night", v ? "0" : "1");
      } catch {}
      return !v;
    });
  };

  useEffect(() => reset, [id, reset]);

  // 从论文库检索结果跳转过来时，定位并高亮对应段落
  const loaded = !!paper && !!chunks;
  const focus = useReader((s) => s.focus);
  useEffect(() => {
    if (!loaded || !focusRef) return;
    const timer = setTimeout(() => focus([focusRef]), 300);
    return () => clearTimeout(timer);
  }, [loaded, focusRef, focus]);

  // 记住阅读位置：滚动时按比例存下，再次打开时恢复（从检索结果跳转时以目标段落为准）
  useEffect(() => {
    if (!loaded) return;
    const key = `pg-pos-${id}`;
    let restoring = !focusRef;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ratio = () => window.scrollY / Math.max(1, document.documentElement.scrollHeight);
    const onScroll = () => {
      if (restoring) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          localStorage.setItem(key, ratio().toFixed(4));
        } catch {}
      }, 400);
    };
    const stop = () => (restoring = false);
    let saved = 0;
    try {
      saved = Number(localStorage.getItem(key)) || 0;
    } catch {}
    // PDF 页面占位尺寸异步就绪，等文档高度稳定后再滚动；用户一操作就停止恢复
    let last = 0;
    let tries = 0;
    const restore = () => {
      if (!restoring) return;
      const h = document.documentElement.scrollHeight;
      if (saved > 0.01) window.scrollTo({ top: saved * h });
      if ((h === last && h > window.innerHeight * 2) || ++tries > 12) return stop();
      last = h;
      setTimeout(restore, 250);
    };
    if (restoring) setTimeout(restore, 300);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [loaded, id, focusRef]);

  const matcher = useMemo(() => buildTermMatcher(paper?.glossary), [paper?.glossary]);
  // 索引只依赖段落文本，翻译、向量写回时不重建
  const chunkCount = chunks?.length ?? 0;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const index = useMemo(() => (chunks ? buildIndex(chunks) : null), [id, chunkCount]);
  const refMap = useMemo(() => new Map((chunks ?? []).map((c) => [c.ref, c])), [chunks]);
  const activeSet = useMemo(() => new Set(activeRefs), [activeRefs]);

  // Esc 取消段落选中
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && focus([], { scroll: false });
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focus]);

  // 框选模式下按 Esc 退出
  useEffect(() => {
    if (!regionMode) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setRegionMode(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [regionMode, setRegionMode]);

  // 框选讲解发起后，同样需要问答面板可见
  const pendingVision = useReader((s) => s.pendingVision);
  useEffect(() => {
    if (!pendingVision) return;
    setPanelOpen(true);
    setPanelHidden(false);
  }, [pendingVision, setPanelOpen]);

  // 从脉络、术语、划词等入口发起提问时，确保问答面板可见
  const pendingQuestion = useReader((s) => s.pendingQuestion);
  useEffect(() => {
    if (!pendingQuestion) return;
    setPanelOpen(true);
    setPanelHidden(false);
    setOutlineOpen(false);
  }, [pendingQuestion, setPanelOpen]);

  if (paper === undefined || chunks === undefined) {
    return <div className="flex min-h-dvh items-center justify-center text-sm text-faint">正在载入…</div>;
  }
  if (paper === null) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 text-sm text-muted">
        没有找到这篇论文
        <Link href="/" className="text-accent hover:underline">
          返回论文库
        </Link>
      </div>
    );
  }

  const body = chunks.filter((c) => c.kind !== "reference");
  const references = chunks.filter((c) => c.kind === "reference");
  const headings = body.filter((c) => c.kind === "heading");
  const translated = body.filter((c) => c.kind === "paragraph" && c.translation).length;
  const progress = analysis.paragraphCount ? Math.round((translated / analysis.paragraphCount) * 100) : 0;
  const labelOf = (ref: string) => {
    const c = refMap.get(ref);
    return c ? chunkLabel(c) : ref;
  };
  const embed = analysis.embedding;
  const backendTag = embed.backend ? ` · ${embed.backend === "webgpu" ? "WebGPU" : "WASM"}` : "";
  const embedLabel =
    embed.status === "running"
      ? `正在建立语义索引 ${Math.round(embed.progress)}%${backendTag}`
      : embed.status === "done"
        ? `语义检索就绪${backendTag}`
        : embed.status === "error"
          ? "语义检索不可用，问答使用关键词检索"
          : "准备建立语义索引";

  return (
    <div className="min-h-dvh">
      <header className="glass sticky top-0 z-30 border-x-0 border-t-0 lg:z-40">
        <div className="flex h-14 items-center gap-1.5 px-3 sm:gap-2 sm:px-5">
          <Link href="/" aria-label="返回论文库" className="rounded-lg p-2 text-muted transition hover:bg-white/5 hover:text-fg">
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <button
            aria-label="论文脉络与目录"
            onClick={() => (window.innerWidth >= 1280 ? setRailHidden((v) => !v) : setOutlineOpen(true))}
            className={clsx("rounded-lg p-2 transition hover:bg-white/5 hover:text-fg", railHidden ? "text-faint" : "text-muted")}
          >
            <ListTree className="h-4 w-4" />
          </button>
          <div className="min-w-0 flex-1 px-1 text-sm font-medium text-fg/90">
            <div className="truncate">{paper.title}</div>
          </div>

          <div className="hidden items-center gap-3 pr-2 text-xs text-faint md:flex">
            <span title={`已翻译 ${translated}/${analysis.paragraphCount} 段`} className="flex items-center gap-2">
              <span className="relative h-1 w-16 overflow-hidden rounded-full bg-white/[0.06]">
                <span className="absolute inset-y-0 left-0 rounded-full bg-accent/70 transition-all" style={{ width: `${progress}%` }} />
              </span>
              <span className="tabular-nums">译 {progress}%</span>
            </span>
            <span
              title={embed.error ?? embedLabel}
              className={clsx(
                "h-1.5 w-1.5 rounded-full",
                embed.status === "done" ? "bg-emerald-400/80" : embed.status === "error" ? "bg-amber-400/80" : "animate-pulse bg-white/30",
              )}
            />
          </div>

          {paper.file && (
            <button
              aria-label={layoutMode === "pdf" ? "切换到沉浸流式排版" : "切换到原版 PDF 排版"}
              title={layoutMode === "pdf" ? "沉浸流式排版（适合小屏/单栏精读）" : "原版 PDF 保留排版"}
              onClick={() => switchLayout(layoutMode === "pdf" ? "reflow" : "pdf")}
              className="hidden items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-muted transition hover:bg-white/5 hover:text-fg sm:flex"
            >
              {layoutMode === "pdf" ? <AlignLeft className="h-4 w-4" /> : <FileText className="h-4 w-4 text-accent" />}
              <span className="hidden xl:inline">{layoutMode === "pdf" ? "流式" : "原版"}</span>
            </button>
          )}
          {paper.file && layoutMode === "pdf" && (
            <button
              onClick={() => setRegionMode(!regionMode)}
              className={clsx(
                "hidden items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition sm:flex",
                regionMode ? "bg-accent/20 text-fg ring-1 ring-accent/50" : "text-muted hover:bg-white/5 hover:text-fg",
              )}
            >
              <ScanSearch className="h-4 w-4" />
              <span className="hidden md:inline">框选讲解</span>
            </button>
          )}
          {paper.file && layoutMode === "pdf" && (
            <div className="hidden items-center rounded-lg bg-white/[0.04] p-0.5 text-xs sm:flex">
              <button aria-label="缩小" onClick={() => zoomBy(-0.1)} className="rounded-md p-1.5 text-muted transition hover:bg-white/[0.08] hover:text-fg">
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                title="适应宽度"
                onClick={() => zoomTo(1)}
                className="min-w-[3.25rem] rounded-md px-1 py-1 text-center tabular-nums text-muted transition hover:bg-white/[0.08] hover:text-fg"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button aria-label="放大" onClick={() => zoomBy(0.1)} className="rounded-md p-1.5 text-muted transition hover:bg-white/[0.08] hover:text-fg">
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <div role="radiogroup" aria-label="阅读模式" className="flex shrink-0 rounded-lg bg-white/[0.04] p-0.5 text-xs">
            {MODES.map((m) => (
              <button
                key={m.value}
                role="radio"
                aria-checked={viewMode === m.value}
                onClick={() => setViewMode(m.value)}
                className={clsx(
                  "rounded-md px-2 py-1 transition sm:px-3",
                  viewMode === m.value ? "bg-white/[0.1] text-fg shadow-sm" : "text-faint hover:text-muted",
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
          <button
            aria-label="下载译文版 PDF"
            title="直接下载保留原版排版的译文 PDF"
            disabled={exportingPdf}
            onClick={async () => {
              if (exportingPdf) return;
              setExportingPdf(true);
              try {
                await exportPdf(paper, chunks);
              } finally {
                setExportingPdf(false);
              }
            }}
            className="hidden rounded-lg p-2 text-muted transition hover:bg-white/5 hover:text-fg disabled:opacity-50 sm:block"
          >
            {exportingPdf ? <Loader2 className="h-4 w-4 animate-spin text-accent" /> : <Download className="h-4 w-4" />}
          </button>
          {paper.file && layoutMode === "pdf" && (
            <button
              aria-label={night ? "原色纸张" : "夜间纸张"}
              title={night ? "原色纸张" : "夜间纸张"}
              onClick={toggleNight}
              className="hidden rounded-lg p-2 text-muted transition hover:bg-white/5 hover:text-fg sm:block"
            >
              {night ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          )}
          <MobileQrButton compact />
          <SettingsButton className="hidden sm:block" />
          <button
            aria-label="更多操作"
            onClick={() => setMoreOpen(true)}
            className="rounded-lg p-2 text-muted transition hover:bg-white/5 hover:text-fg sm:hidden"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
          <button
            aria-label={panelHidden ? "展开 AI 面板" : "收起 AI 面板"}
            onClick={() => setPanelHidden((v) => !v)}
            className={clsx(
              "hidden rounded-lg p-2 transition hover:bg-white/5 hover:text-fg lg:block",
              panelHidden ? "text-faint" : "text-muted",
            )}
          >
            <PanelRight className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div
        className={clsx(
          "grid gap-4 px-3 pb-24 pt-4 sm:px-4",
          !panelHidden && "lg:grid-cols-[minmax(0,1fr)_380px]",
          // 桌面端左右两栏都可收起，把空间让给 PDF 页面
          railHidden
            ? panelHidden
              ? "xl:grid-cols-[minmax(0,1fr)]"
              : "xl:grid-cols-[minmax(0,1fr)_380px]"
            : panelHidden
              ? "xl:grid-cols-[248px_minmax(0,1fr)]"
              : "xl:grid-cols-[248px_minmax(0,1fr)_380px]",
        )}
      >
        {/* 左栏：脉络 / 目录。xl 常驻，小屏为抽屉 */}
        {outlineOpen && <div className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm xl:hidden" onClick={() => setOutlineOpen(false)} />}
        <aside
          className={clsx(
            "xl:sticky xl:top-[76px] xl:h-[calc(100dvh-96px)] xl:pt-1",
            railHidden ? "xl:hidden" : "xl:block",
            outlineOpen ? "panel fixed inset-y-0 left-0 z-50 w-[300px] p-4 pt-5 xl:static xl:w-auto xl:border-0 xl:bg-none xl:p-0 xl:shadow-none" : "hidden",
          )}
        >
          <PaperOutline
            nodes={paper.trajectory}
            oneLiner={paper.oneLiner}
            status={analysis.trajectory.status}
            error={analysis.trajectory.error}
            headings={headings}
            labelOf={labelOf}
            onRetry={analysis.retryTrajectory}
            onNavigate={() => setOutlineOpen(false)}
          />
        </aside>

        {paper.file && layoutMode === "pdf" ? (
          <article ref={articleRef} className="scrollbar-thin min-w-0 overflow-x-auto">
            <PdfView
              zoom={zoom}
              onZoomChange={zoomTo}
              paperId={paper.id}
              file={paper.file}
              chunks={body}
              mode={viewMode}
              activeSet={activeSet}
              night={night}
              translator={translator}
            />
          </article>
        ) : (
          <article ref={articleRef} className="panel min-w-0 rounded-2xl px-3 py-6 sm:px-10 sm:py-12">
            {paper.file && (
              <div className="mx-auto mb-5 flex max-w-[720px] items-center justify-between gap-2 rounded-xl border border-line bg-white/[0.02] px-3.5 py-2 text-xs text-muted">
                <span>当前为沉浸流式排版，单手阅读更清晰</span>
                <button
                  onClick={() => switchLayout("pdf")}
                  className="shrink-0 font-medium text-accent transition hover:underline"
                >
                  切回原版 PDF
                </button>
              </div>
            )}
            <div className="mx-auto max-w-[720px]">
              {body.map((c) => (
                <ChunkRow
                  key={c.id}
                  chunk={c}
                  mode={viewMode}
                  active={activeSet.has(c.ref)}
                  streamingText={translator.streaming[c.id]}
                  error={translator.failed[c.id]}
                  matcher={matcher}
                  onVisible={translator.request}
                />
              ))}
              {references.length > 0 && (
                <details className="mt-14 border-t border-line pt-6 text-sm text-muted">
                  <summary className="cursor-pointer select-none text-faint transition hover:text-fg">参考文献 · {references.length}</summary>
                  <ol className="mt-4 space-y-2 font-serif text-[13px] leading-relaxed">
                    {references.map((r) => (
                      <li key={r.id}>{r.text}</li>
                    ))}
                  </ol>
                </details>
              )}
            </div>
          </article>
        )}

        <aside
          className={clsx(
            "panel flex flex-col overflow-hidden max-lg:z-40 lg:z-20",
            "max-lg:fixed max-lg:inset-0 max-lg:rounded-none",
            "lg:sticky lg:top-[76px] lg:h-[calc(100dvh-96px)] lg:rounded-2xl",
            !panelOpen && "max-lg:hidden",
            panelHidden && "lg:hidden",
          )}
        >
          <div className="flex items-center gap-2 p-3">
            <div className="flex flex-1 gap-1 rounded-lg bg-white/[0.03] p-0.5 text-xs">
              {(
                [
                  ["chat", "问答"],
                  ["scholar", "相关研究"],
                  ["glossary", "术语"],
                ] as const
              ).map(([tab, label]) => (
                <button
                  key={tab}
                  onClick={() => setSideTab(tab)}
                  className={clsx(
                    "flex-1 rounded-md py-1.5 transition",
                    sideTab === tab ? "bg-white/[0.08] text-fg shadow-sm" : "text-faint hover:text-muted",
                  )}
                >
                  {label}
                  {tab === "glossary" && paper.glossary && <span className="ml-1 text-faint">{paper.glossary.length}</span>}
                </button>
              ))}
            </div>
            <button aria-label="关闭面板" onClick={() => setPanelOpen(false)} className="p-1.5 text-muted lg:hidden">
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="min-h-0 flex-1 border-t border-line">
            {/* 用 hidden 而非条件渲染，切换标签时保留对话记录 */}
            <div className={clsx("h-full", sideTab !== "chat" && "hidden")}>
              <ErrorBoundary label="溯源问答面板">
                {index && <ChatPanel paperId={paper.id} saved={paper.chat} title={paper.title} chunks={chunks} index={index} glossary={paper.glossary ?? []} />}
              </ErrorBoundary>
            </div>
            <div className={clsx("h-full", sideTab !== "scholar" && "hidden")}>
              <ErrorBoundary label="学者 Agent 面板">
                <ScholarPanel paperId={paper.id} saved={paper.scholarRuns} title={paper.title} summary={paper.oneLiner} />
              </ErrorBoundary>
            </div>
            <div className={clsx("h-full", sideTab !== "glossary" && "hidden")}>
              <GlossaryPanel
                terms={paper.glossary}
                status={analysis.glossary.status}
                error={analysis.glossary.error}
                onRetry={analysis.retryGlossary}
              />
            </div>
          </div>
        </aside>
      </div>

      <button
        onClick={() => setPanelOpen(true)}
        className="mb-safe fixed bottom-5 right-5 z-30 flex items-center gap-2 rounded-full border border-white/10 bg-[#171a26]/90 px-4 py-3 text-sm font-medium text-fg shadow-[0_12px_40px_-8px_rgba(0,0,0,0.8)] backdrop-blur lg:hidden"
      >
        <MessagesSquare className="h-4 w-4 text-accent" /> 问 AI
      </button>

      {/* 移动端“更多”底部操作抽屉：补齐小屏顶栏收起的所有能力 */}
      {moreOpen && (
        <div className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-sm sm:hidden" onClick={() => setMoreOpen(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="阅读器更多操作"
            onClick={(e) => e.stopPropagation()}
            className="panel pb-safe w-full rounded-t-2xl border-b-0 p-4 pt-3"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/15" />
            <div className="mb-3 flex items-center justify-between text-xs text-muted">
              <span className="flex items-center gap-2">
                <span className="relative h-1.5 w-16 overflow-hidden rounded-full bg-white/[0.08]">
                  <span className="absolute inset-y-0 left-0 rounded-full bg-accent/80 transition-all" style={{ width: `${progress}%` }} />
                </span>
                <span className="tabular-nums">翻译 {progress}%</span>
              </span>
              <span className="flex items-center gap-1.5 text-[11px] text-faint">
                <span
                  className={clsx(
                    "h-1.5 w-1.5 rounded-full",
                    embed.status === "done" ? "bg-emerald-400/80" : embed.status === "error" ? "bg-amber-400/80" : "animate-pulse bg-white/30",
                  )}
                />
                {embedLabel}
              </span>
            </div>

            {paper.file && (
              <div className="mb-3 flex items-center gap-2 rounded-xl bg-white/[0.03] p-1 text-xs">
                <button
                  onClick={() => {
                    switchLayout("reflow");
                    setMoreOpen(false);
                  }}
                  className={clsx(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 transition",
                    layoutMode === "reflow" ? "bg-white/[0.1] text-fg shadow-sm" : "text-muted",
                  )}
                >
                  <AlignLeft className="h-3.5 w-3.5" /> 沉浸流式排版
                </button>
                <button
                  onClick={() => {
                    switchLayout("pdf");
                    setMoreOpen(false);
                  }}
                  className={clsx(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 transition",
                    layoutMode === "pdf" ? "bg-white/[0.1] text-fg shadow-sm" : "text-muted",
                  )}
                >
                  <FileText className="h-3.5 w-3.5" /> 原版 PDF
                </button>
              </div>
            )}

            {paper.file && layoutMode === "pdf" && (
              <div className="mb-3 flex items-center justify-between rounded-xl border border-line bg-white/[0.02] px-3 py-2 text-xs text-muted">
                <span>PDF 缩放</span>
                <div className="flex items-center gap-1">
                  <button aria-label="缩小" onClick={() => zoomBy(-0.15)} className="rounded-lg bg-white/[0.06] p-1.5 text-fg">
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <button onClick={() => zoomTo(1)} className="min-w-[3.2rem] text-center tabular-nums text-fg">
                    {Math.round(zoom * 100)}%
                  </button>
                  <button aria-label="放大" onClick={() => zoomBy(0.15)} className="rounded-lg bg-white/[0.06] p-1.5 text-fg">
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 text-xs">
              {paper.file && (
                <button
                  onClick={() => {
                    if (layoutMode !== "pdf") switchLayout("pdf");
                    setRegionMode(true);
                    setMoreOpen(false);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-fg/90 active:bg-white/[0.06]"
                >
                  <ScanSearch className="h-4 w-4 text-accent" /> 框选图表讲解
                </button>
              )}
              {paper.file && (
                <button
                  onClick={() => {
                    toggleNight();
                    setMoreOpen(false);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-fg/90 active:bg-white/[0.06]"
                >
                  {night ? <Sun className="h-4 w-4 text-amber-300" /> : <Moon className="h-4 w-4 text-accent" />}
                  {night ? "原色纸张" : "夜间纸张"}
                </button>
              )}
              <button
                disabled={exportingPdf}
                onClick={async () => {
                  if (exportingPdf) return;
                  setMoreOpen(false);
                  setExportingPdf(true);
                  try {
                    await exportPdf(paper, chunks);
                  } finally {
                    setExportingPdf(false);
                  }
                }}
                className="flex items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-fg/90 active:bg-white/[0.06] disabled:opacity-50"
              >
                {exportingPdf ? <Loader2 className="h-4 w-4 animate-spin text-accent" /> : <Download className="h-4 w-4 text-accent" />}
                {exportingPdf ? "正在生成 PDF…" : "下载译文 PDF"}
              </button>
              <button
                onClick={() => {
                  setMoreOpen(false);
                  openSettings(true);
                }}
                className="flex items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-fg/90 active:bg-white/[0.06]"
              >
                <Settings2 className="h-4 w-4 text-accent" /> 模型设置
              </button>
            </div>
          </div>
        </div>
      )}
      {regionMode && (
        <div className="glass rise fixed left-1/2 top-[68px] z-40 flex -translate-x-1/2 items-center gap-3 rounded-full px-4 py-2 text-[13px] shadow-xl">
          <ScanSearch className="h-4 w-4 text-accent" />
          拖动框选
          <button onClick={() => setRegionMode(false)} className="text-faint hover:text-fg">
            取消 <span className="font-mono text-[11px]">Esc</span>
          </button>
        </div>
      )}
      <SelectionToolbar containerRef={articleRef} glossary={paper.glossary ?? []} />
    </div>
  );
}
