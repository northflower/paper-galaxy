"use client";

import { ArrowUpRight, Sparkles } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { db } from "@/lib/db";
import { cosine } from "@/lib/rag/embedder";
import type { Paper } from "@/lib/types";

interface Edge {
  a: string;
  b: string;
  sim: number;
}

/**
 * 跨论文语义星图：
 * 直接复用浏览器 IndexedDB 中各论文已计算的端侧向量（multilingual-e5-small），
 * 求每篇论文的平均归一化文档向量，计算两两余弦相似度并渲染成可交互的学术星图。
 */
export function LibraryGalaxy({ papers }: { papers: Paper[] }) {
  const [edges, setEdges] = useState<Edge[]>([]);
  const [indexedIds, setIndexedIds] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(() => papers[0]?.id ?? null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const chunks = await db.chunks.filter((c) => c.kind === "paragraph" && !!c.embedding).toArray();
      if (!alive) return;
      const sums = new Map<string, { vec: Float64Array; count: number }>();
      for (const c of chunks) {
        if (!c.embedding?.length) continue;
        let entry = sums.get(c.paperId);
        if (!entry) {
          entry = { vec: new Float64Array(c.embedding.length), count: 0 };
          sums.set(c.paperId, entry);
        }
        for (let i = 0; i < c.embedding.length; i++) entry.vec[i] += c.embedding[i];
        entry.count += 1;
      }

      const centroids = new Map<string, number[]>();
      for (const [pid, { vec, count }] of sums) {
        let norm = 0;
        for (let i = 0; i < vec.length; i++) {
          vec[i] /= count;
          norm += vec[i] * vec[i];
        }
        norm = Math.sqrt(norm) || 1;
        centroids.set(
          pid,
          Array.from(vec, (v) => v / norm),
        );
      }

      const list = papers.filter((p) => centroids.has(p.id));
      const found: Edge[] = [];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const sim = cosine(centroids.get(list[i].id)!, centroids.get(list[j].id)!);
          if (sim >= 0.68) found.push({ a: list[i].id, b: list[j].id, sim });
        }
      }
      found.sort((x, y) => y.sim - x.sim);
      if (!alive) return;
      setIndexedIds(new Set(centroids.keys()));
      setEdges(found.slice(0, 24));
    })();
    return () => {
      alive = false;
    };
  }, [papers]);

  const layout = useMemo(() => {
    const W = 720;
    const H = 360;
    const cx = W / 2;
    const cy = H / 2;
    const n = papers.length;
    const nodes = papers.map((p, i) => {
      if (n === 1) return { paper: p, x: cx, y: cy, r: 12 };
      const ring = i < 7 ? 0 : 1;
      const inRing = ring === 0 ? Math.min(n, 7) : n - 7;
      const idx = ring === 0 ? i : i - 7;
      const rx = ring === 0 ? 205 : 295;
      const ry = ring === 0 ? 112 : 148;
      const angle = (idx / inRing) * Math.PI * 2 - Math.PI / 2 + (ring === 1 ? 0.35 : 0);
      const r = Math.min(13, Math.max(7.5, 6.5 + Math.log2(p.pageCount + 1) * 1.3));
      return {
        paper: p,
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
        r,
      };
    });
    const byId = new Map(nodes.map((node) => [node.paper.id, node]));
    return { W, H, cx, cy, nodes, byId };
  }, [papers]);

  const selected = layout.nodes.find((n) => n.paper.id === selectedId) ?? layout.nodes[0];
  const relatedForSelected = useMemo(() => {
    if (!selected) return [];
    return edges
      .filter((e) => e.a === selected.paper.id || e.b === selected.paper.id)
      .map((e) => {
        const otherId = e.a === selected.paper.id ? e.b : e.a;
        return { paper: layout.byId.get(otherId)?.paper, sim: e.sim };
      })
      .filter((x): x is { paper: Paper; sim: number } => !!x.paper)
      .slice(0, 3);
  }, [edges, selected, layout.byId]);

  return (
    <div className="panel overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
        <span className="flex items-center gap-2 text-fg/90">
          <Sparkles className="h-3.5 w-3.5 text-accent" />
          跨论文语义星图（端侧向量实时聚合 · {indexedIds.size}/{papers.length} 篇已索引）
        </span>
        <span className="text-[11px] text-faint">点击任意星点查看概要与关联论文</span>
      </div>

      <div className="grid lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="relative bg-[#080a11]/70">
          <svg viewBox={`0 0 ${layout.W} ${layout.H}`} className="block h-[260px] w-full select-none sm:h-[340px]">
            <defs>
              <radialGradient id="lg-glow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#a3b1ff" stopOpacity="0.4" />
                <stop offset="100%" stopColor="#a3b1ff" stopOpacity="0" />
              </radialGradient>
            </defs>

            <ellipse cx={layout.cx} cy={layout.cy} rx="205" ry="112" fill="none" stroke="rgba(255,255,255,0.05)" strokeDasharray="3 6" />
            <ellipse cx={layout.cx} cy={layout.cy} rx="295" ry="148" fill="none" stroke="rgba(255,255,255,0.035)" strokeDasharray="2 7" />

            {/* 跨论文语义连线 */}
            {edges.map((e) => {
              const na = layout.byId.get(e.a);
              const nb = layout.byId.get(e.b);
              if (!na || !nb) return null;
              const hi = selected && (e.a === selected.paper.id || e.b === selected.paper.id);
              const mx = (na.x + nb.x) / 2;
              const my = (na.y + nb.y) / 2;
              return (
                <g key={`${e.a}-${e.b}`}>
                  <line
                    x1={na.x}
                    y1={na.y}
                    x2={nb.x}
                    y2={nb.y}
                    stroke="#a3b1ff"
                    strokeOpacity={hi ? 0.65 : 0.2}
                    strokeWidth={hi ? 1.8 : 1}
                  />
                  {hi && (
                    <text x={mx} y={my - 4} textAnchor="middle" fill="#c9b8ff" fontSize="10">
                      {Math.round(e.sim * 100)}%
                    </text>
                  )}
                </g>
              );
            })}

            {/* 论文星点 */}
            {layout.nodes.map((node) => {
              const active = selected?.paper.id === node.paper.id;
              const indexed = indexedIds.has(node.paper.id);
              const label = node.paper.title.length > 22 ? `${node.paper.title.slice(0, 21)}…` : node.paper.title;
              return (
                <g key={node.paper.id} onClick={() => setSelectedId(node.paper.id)} className="cursor-pointer">
                  {active && <circle cx={node.x} cy={node.y} r={node.r + 16} fill="url(#lg-glow)" />}
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={node.r}
                    fill={indexed ? "#a3b1ff" : "#62657a"}
                    stroke={active ? "#ffffff" : "#080a11"}
                    strokeWidth={active ? 2 : 1.5}
                  />
                  <text
                    x={node.x}
                    y={node.y + node.r + 15}
                    textAnchor="middle"
                    fill={active ? "#ffffff" : "#b4b7c9"}
                    fontSize="11"
                    fontWeight={active ? "600" : "400"}
                  >
                    {label}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {selected && (
          <div className="flex flex-col border-t border-line p-4 lg:border-l lg:border-t-0">
            <div className="text-[11px] text-faint">
              {selected.paper.pageCount} 页 · {indexedIds.has(selected.paper.id) ? "已建立语义向量" : "打开后自动建索引"}
            </div>
            <h3 className="mt-1.5 font-serif text-[15px] font-medium leading-snug text-fg">{selected.paper.title}</h3>
            {selected.paper.oneLiner && <p className="mt-2 text-xs leading-relaxed text-muted">{selected.paper.oneLiner}</p>}

            {relatedForSelected.length > 0 && (
              <div className="mt-4 border-t border-line pt-3">
                <div className="mb-2 text-[11px] text-faint">星图中最相近的论文</div>
                <ul className="space-y-1.5">
                  {relatedForSelected.map(({ paper, sim }) => (
                    <li key={paper.id}>
                      <button
                        onClick={() => setSelectedId(paper.id)}
                        className="flex w-full items-center justify-between gap-2 rounded-lg bg-white/[0.03] px-2.5 py-1.5 text-left text-xs text-fg/85 transition hover:bg-white/[0.07]"
                      >
                        <span className="truncate">{paper.title}</span>
                        <span className="shrink-0 font-mono text-[10px] text-accent">{Math.round(sim * 100)}%</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="mt-auto pt-4">
              <Link
                href={`/paper/${selected.paper.id}`}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-accent/20 px-3 py-2 text-xs font-medium text-accent transition hover:bg-accent/30"
              >
                进入沉浸阅读 <ArrowUpRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
