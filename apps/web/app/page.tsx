"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { ChevronDown, LayoutGrid, Sparkles, Trash2 } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useState } from "react";
import clsx from "clsx";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { SearchBox, SearchResults, useLibrarySearch } from "@/components/home/LibrarySearch";
import { ModelStatus } from "@/components/home/ModelStatus";
import { Brand } from "@/components/Logo";
import { MobileQrButton } from "@/components/MobileQrButton";
import { SettingsButton } from "@/components/SettingsDialog";
import { UploadDropzone } from "@/components/UploadDropzone";
import { db, deletePaper } from "@/lib/db";

const StarChartBackground = dynamic(() => import("@/components/StarChartBackground").then((m) => m.StarChartBackground), {
  ssr: false,
});
const LibraryGalaxy = dynamic(() => import("@/components/home/LibraryGalaxy").then((m) => m.LibraryGalaxy), {
  ssr: false,
});

const CAPABILITIES = ["双语对照翻译", "论文脉络", "溯源问答", "术语表"];

export default function HomePage() {
  const papers = useLiveQuery(() => db.papers.orderBy("createdAt").reverse().toArray(), []);
  const search = useLibrarySearch();
  const [libraryView, setLibraryView] = useState<"cards" | "galaxy">("cards");

  return (
    <div className="min-h-dvh">
      <ErrorBoundary fallback={null} label="WebGL星图">
        <StarChartBackground />
      </ErrorBoundary>

      {/* 首屏：星图仪居中运转，标题居上，上传卡片在下 */}
      <section className="relative z-10 flex min-h-[100dvh] flex-col">
        <nav className="relative z-20 mx-auto flex w-full max-w-6xl items-center justify-between px-5 py-5 sm:px-8">
          <Brand />
          <div className="flex items-center gap-2">
            <MobileQrButton />
            <SettingsButton />
          </div>
        </nav>

        <header className="rise px-5 pt-4 text-center sm:pt-14">
          <h1 className="font-display text-[38px] font-semibold leading-[1.06] tracking-[-0.03em] drop-shadow-[0_4px_32px_rgba(0,0,0,0.6)] sm:text-7xl">
            <span className="text-gradient">用母语读懂论文</span>
          </h1>
          <ul className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-muted sm:mt-6 sm:gap-x-5 sm:text-sm">
            {CAPABILITIES.map((c) => (
              <li key={c} className="flex items-center gap-2">
                <span className="h-1 w-1 rounded-full bg-accent" />
                {c}
              </li>
            ))}
          </ul>
        </header>

        <div className="flex-1" />

        <div className="rise mx-auto w-full max-w-2xl px-5 pb-10" style={{ animationDelay: "120ms" }}>
          <ModelStatus />
          <UploadDropzone />
          {papers && papers.length > 0 && (
            <a
              href="#library"
              className="mx-auto mt-6 flex w-fit items-center gap-1 text-xs text-faint transition hover:text-muted"
            >
              论文库 <ChevronDown className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      </section>

      <main id="library" className="relative z-10 mx-auto max-w-6xl scroll-mt-6 px-5 pb-28 sm:px-8">
        {papers && papers.length > 0 && (
          <section className="pt-10">
            <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center justify-between gap-3 sm:justify-start">
                <h2 className="eyebrow">
                  论文库 <span className="ml-1 text-faint/70">{papers.length}</span>
                </h2>
                <div className="flex rounded-lg bg-white/[0.04] p-0.5 text-xs">
                  <button
                    onClick={() => setLibraryView("cards")}
                    className={clsx(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 transition",
                      libraryView === "cards" ? "bg-white/[0.1] text-fg shadow-sm" : "text-faint hover:text-muted",
                    )}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" /> 卡片
                  </button>
                  <button
                    onClick={() => setLibraryView("galaxy")}
                    className={clsx(
                      "flex items-center gap-1 rounded-md px-2.5 py-1 transition",
                      libraryView === "galaxy" ? "bg-white/[0.1] text-fg shadow-sm" : "text-faint hover:text-muted",
                    )}
                  >
                    <Sparkles className="h-3.5 w-3.5 text-accent" /> 星图
                  </button>
                </div>
              </div>
              <SearchBox search={search} />
            </div>

            {search.result || search.error ? (
              <SearchResults search={search} papers={papers} />
            ) : libraryView === "galaxy" ? (
              <LibraryGalaxy papers={papers} />
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {papers.map((p) => (
                  <li key={p.id} className="panel group relative rounded-xl transition duration-200 hover:-translate-y-0.5 hover:border-line-strong">
                    <Link href={`/paper/${p.id}`} className="flex h-full flex-col p-5">
                      <div className="line-clamp-2 pr-6 font-serif text-[17px] font-medium leading-snug text-fg">{p.title}</div>
                      {p.oneLiner && <p className="mt-2.5 line-clamp-3 text-[13px] leading-relaxed text-muted">{p.oneLiner}</p>}
                      <div className="mt-auto flex items-center gap-2 pt-5 text-xs text-faint">
                        <span>{p.pageCount} 页</span>
                        <span className="h-0.5 w-0.5 rounded-full bg-faint" />
                        <span>{new Date(p.createdAt).toLocaleDateString("zh-CN", { month: "long", day: "numeric" })}</span>
                      </div>
                    </Link>
                    <button
                      aria-label="删除论文"
                      onClick={() => confirm(`删除《${p.title}》？`) && deletePaper(p.id)}
                      className="touch-visible absolute right-3 top-3 rounded-md p-1.5 text-faint opacity-0 transition hover:bg-white/5 hover:text-red-300 focus:opacity-100 group-hover:opacity-100"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
