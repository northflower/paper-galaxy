"use client";

import clsx from "clsx";
import { Download, ExternalLink, Loader2, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { importPdf } from "@/lib/pdf/import";
import type { ScholarPaperNode } from "@/lib/types";

const REL_META: Record<ScholarPaperNode["relation"], { label: string; color: string; badge: string }> = {
  reference: { label: "前置工作", color: "#7dd3fc", badge: "bg-sky-400/15 text-sky-300" },
  citation: { label: "后续工作", color: "#f0abfc", badge: "bg-fuchsia-400/15 text-fuchsia-300" },
  related: { label: "相近研究", color: "#86efac", badge: "bg-emerald-400/15 text-emerald-300" },
};

interface Props {
  centerTitle: string;
  papers: ScholarPaperNode[];
}

/**
 * 单篇论文交互式引文星图：
 * 将学者 Agent 通过 MCP 发现的前置工作、后续工作与相近研究渲染为星轨拓扑；
 * 点击星点可查看详情，含 arXiv ID 的论文支持一键导入本地论文库直接阅读。
 */
export function CitationGalaxy({ centerTitle, papers }: Props) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState<string | null>(() => papers[0]?.id ?? null);
  const [importing, setImporting] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const nodes = useMemo(() => {
    const W = 340;
    const H = 220;
    const cx = W / 2;
    const cy = H / 2;
    const limited = papers.slice(0, 12);
    const refs = limited.filter((p) => p.relation === "reference");
    const cits = limited.filter((p) => p.relation === "citation");
    const rels = limited.filter((p) => p.relation === "related");

    type Positioned = ScholarPaperNode & { x: number; y: number; r: number };
    const placed: Positioned[] = [];

    const placeArc = (list: ScholarPaperNode[], rx: number, ry: number, startAngle: number, endAngle: number) => {
      list.forEach((p, idx) => {
        const t = list.length === 1 ? 0.5 : idx / (list.length - 1);
        const angle = startAngle + (endAngle - startAngle) * t;
        const r = Math.min(9.5, Math.max(4.5, 4.5 + Math.log10((p.citations ?? 10) + 1) * 1.4));
        placed.push({
          ...p,
          x: cx + Math.cos(angle) * rx,
          y: cy + Math.sin(angle) * ry,
          r,
        });
      });
    };

    if (refs.length && !cits.length && !rels.length) {
      placeArc(refs, 122, 78, -Math.PI * 0.85, Math.PI * 0.85);
    } else if (cits.length && !refs.length && !rels.length) {
      placeArc(cits, 122, 78, -Math.PI * 0.85, Math.PI * 0.85);
    } else if (rels.length && !refs.length && !cits.length) {
      placeArc(rels, 122, 78, -Math.PI * 0.9, Math.PI * 0.85);
    } else {
      // 混合关系：左侧前置、右侧后续、上下相近
      placeArc(refs, 124, 78, Math.PI * 0.65, Math.PI * 1.35);
      placeArc(cits, 124, 78, -Math.PI * 0.35, Math.PI * 0.35);
      placeArc(rels, 92, 82, -Math.PI * 0.62, -Math.PI * 0.38);
    }
    return { W, H, cx, cy, placed };
  }, [papers]);

  if (papers.length === 0) return null;

  const selected = nodes.placed.find((n) => n.id === selectedId) ?? nodes.placed[0];

  const handleImport = async (node: ScholarPaperNode) => {
    if (!node.arxivId || importing) return;
    setImporting(node.id);
    setImportError(null);
    try {
      const res = await fetch(`/api/arxiv-pdf?id=${encodeURIComponent(node.arxivId)}`);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `拉取失败（${res.status}）`);
      }
      const blob = await res.blob();
      const safeName = `${node.arxivId.replace(/\//g, "_")}.pdf`;
      const file = new File([blob], safeName, { type: "application/pdf" });
      const newId = await importPdf(file);
      router.push(`/paper/${newId}`);
    } catch (err) {
      setImportError((err as Error).message);
    } finally {
      setImporting(null);
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-[#080a11]/90">
      <div className="flex items-center justify-between border-b border-line px-3 py-2 text-[11px] text-muted">
        <span className="flex items-center gap-1.5 font-medium text-fg/90">
          <Sparkles className="h-3 w-3 text-accent" /> 论文星图 · {nodes.placed.length} 篇关联
        </span>
        <div className="flex items-center gap-2 text-[10px]">
          {(["reference", "citation", "related"] as const).map(
            (rel) =>
              nodes.placed.some((p) => p.relation === rel) && (
                <span key={rel} className="flex items-center gap-1">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: REL_META[rel].color }} />
                  {REL_META[rel].label}
                </span>
              ),
          )}
        </div>
      </div>

      <svg viewBox={`0 0 ${nodes.W} ${nodes.H}`} className="block h-[200px] w-full select-none">
        <defs>
          <radialGradient id="cg-center" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#a3b1ff" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#a3b1ff" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* 星轨 */}
        <ellipse cx={nodes.cx} cy={nodes.cy} rx="86" ry="54" fill="none" stroke="rgba(255,255,255,0.06)" strokeDasharray="3 4" />
        <ellipse cx={nodes.cx} cy={nodes.cy} rx="134" ry="84" fill="none" stroke="rgba(255,255,255,0.05)" strokeDasharray="2 5" />

        {/* 引文连线 */}
        {nodes.placed.map((n) => {
          const active = selected?.id === n.id;
          return (
            <line
              key={`line-${n.id}`}
              x1={nodes.cx}
              y1={nodes.cy}
              x2={n.x}
              y2={n.y}
              stroke={REL_META[n.relation].color}
              strokeOpacity={active ? 0.7 : 0.22}
              strokeWidth={active ? 1.5 : 0.9}
            />
          );
        })}

        {/* 中心本篇论文 */}
        <circle cx={nodes.cx} cy={nodes.cy} r="28" fill="url(#cg-center)" />
        <circle cx={nodes.cx} cy={nodes.cy} r="7.5" fill="#ecedf2" stroke="#a3b1ff" strokeWidth="2.5" />
        <text x={nodes.cx} y={nodes.cy + 20} textAnchor="middle" fill="#c7cbf0" fontSize="9.5" fontWeight="500">
          {centerTitle.length > 18 ? `${centerTitle.slice(0, 17)}…` : centerTitle}
        </text>

        {/* 关联星点 */}
        {nodes.placed.map((n) => {
          const active = selected?.id === n.id;
          const color = REL_META[n.relation].color;
          return (
            <g key={n.id} onClick={() => setSelectedId(n.id)} className="cursor-pointer">
              {active && <circle cx={n.x} cy={n.y} r={n.r + 6} fill={color} fillOpacity="0.22" />}
              <circle cx={n.x} cy={n.y} r={n.r} fill={color} stroke={active ? "#ffffff" : "#080a11"} strokeWidth={active ? 1.5 : 1} />
              <text
                x={n.x}
                y={n.y - n.r - 4}
                textAnchor="middle"
                fill={active ? "#ffffff" : "#9b9eae"}
                fontSize="8.5"
              >
                {n.year ?? ""}
              </text>
            </g>
          );
        })}
      </svg>

      {selected && (
        <div className="border-t border-line bg-white/[0.02] px-3 py-2.5 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="line-clamp-2 font-medium leading-snug text-fg/95">{selected.title}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-faint">
                <span className={clsx("rounded px-1.5 py-0.5 text-[10px]", REL_META[selected.relation].badge)}>
                  {REL_META[selected.relation].label}
                </span>
                {selected.year && <span>{selected.year}</span>}
                {typeof selected.citations === "number" && <span>被引 {selected.citations}</span>}
                {selected.authors && <span className="truncate">{selected.authors}</span>}
              </div>
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {selected.arxivId && (
              <button
                onClick={() => void handleImport(selected)}
                disabled={!!importing}
                className="flex items-center gap-1.5 rounded-lg bg-accent/20 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/30 disabled:opacity-50"
              >
                {importing === selected.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                {importing === selected.id ? "正在拉取并解析…" : "一键导入阅读"}
              </button>
            )}
            {selected.url && (
              <a
                href={selected.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[11px] text-muted transition hover:border-line-strong hover:text-fg"
              >
                <ExternalLink className="h-3 w-3" /> 查看原文
              </a>
            )}
          </div>
          {importError && <p className="mt-1.5 text-[11px] text-red-300">{importError}</p>}
        </div>
      )}
    </div>
  );
}
