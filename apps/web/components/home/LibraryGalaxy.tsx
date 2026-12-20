"use client";

import { ArrowUpRight, Maximize2, Minus, Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { db } from "@/lib/db";
import { cosine } from "@/lib/rag/embedder";
import type { Paper } from "@/lib/types";

interface Edge {
  a: string;
  b: string;
  sim: number;
}

interface LayoutNode {
  paper: Paper;
  x: number;
  y: number;
  r: number;
  degree: number;
  color: string;
  cluster: number;
}

const CLUSTER_COLORS = [
  "#818cf8", // Nebula Indigo
  "#38bdf8", // Celestial Cyan
  "#c084fc", // Aurora Violet
  "#f472b6", // Rose Nova
  "#34d399", // Emerald Pulsar
  "#fbbf24", // Solar Gold
];

const UNINDEXED_COLOR = "#64748b";
const CANVAS_W = 860;
const CANVAS_H = 440;

/** 确定性伪随机背景微星，避免每次渲染闪烁 */
const AMBIENT_STARS = Array.from({ length: 72 }, (_, i) => {
  const s1 = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  const s2 = Math.sin(i * 269.5 + 183.3) * 43758.5453;
  const s3 = Math.sin(i * 419.2 + 91.7) * 43758.5453;
  const rx = s1 - Math.floor(s1);
  const ry = s2 - Math.floor(s2);
  const rz = s3 - Math.floor(s3);
  return {
    x: rx * CANVAS_W,
    y: ry * CANVAS_H,
    r: 0.6 + rz * 1.15,
    o: 0.14 + rz * 0.32,
  };
});

function shortTitle(title: string, max = 18): string {
  const clean = title.trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * 跨论文语义星图：
 * - 复用浏览器 IndexedDB 端侧向量（multilingual-e5-small），计算跨论文语义连线与连通星团；
 * - 采用黄金角螺旋初始化 + 确定性力导向语义聚类布局，节点再多也不堆叠成死板圆环；
 * - 智能防碰撞标签（仅显示焦点、悬停、关联邻居与核心枢纽），支持滚轮缩放与拖拽平移。
 */
export function LibraryGalaxy({ papers }: { papers: Paper[] }) {
  const [edges, setEdges] = useState<Edge[]>([]);
  const [indexedIds, setIndexedIds] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(() => papers[0]?.id ?? null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const dragRef = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);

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
      // 每篇论文最多保留前 3 条最强语义边，防止论文多时连线变成蜘蛛网
      const perNode = new Map<string, Array<{ other: string; sim: number }>>();
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const sim = cosine(centroids.get(list[i].id)!, centroids.get(list[j].id)!);
          if (sim < 0.72) continue;
          const a = list[i].id;
          const b = list[j].id;
          if (!perNode.has(a)) perNode.set(a, []);
          if (!perNode.has(b)) perNode.set(b, []);
          perNode.get(a)!.push({ other: b, sim });
          perNode.get(b)!.push({ other: a, sim });
        }
      }

      const pairMap = new Map<string, Edge>();
      for (const [id, rels] of perNode) {
        rels.sort((x, y) => y.sim - x.sim);
        for (const r of rels.slice(0, 3)) {
          const [a, b] = id < r.other ? [id, r.other] : [r.other, id];
          const key = `${a}|${b}`;
          if (!pairMap.has(key)) pairMap.set(key, { a, b, sim: r.sim });
        }
      }

      const found = Array.from(pairMap.values())
        .sort((x, y) => y.sim - x.sim)
        .slice(0, Math.min(48, Math.max(16, list.length * 2)));

      if (!alive) return;
      setIndexedIds(new Set(centroids.keys()));
      setEdges(found);
    })();
    return () => {
      alive = false;
    };
  }, [papers]);

  const layout = useMemo(() => {
    const cx = CANVAS_W / 2;
    const cy = CANVAS_H / 2;
    const n = papers.length;
    if (n === 0) return { nodes: [] as LayoutNode[], byId: new Map<string, LayoutNode>() };

    // 1. 计算节点度与语义连通分量（自动分星团配色）
    const adj = new Map<string, string[]>();
    const degree = new Map<string, number>();
    for (const p of papers) {
      adj.set(p.id, []);
      degree.set(p.id, 0);
    }
    for (const e of edges) {
      adj.get(e.a)?.push(e.b);
      adj.get(e.b)?.push(e.a);
      degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
      degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
    }

    const clusterOf = new Map<string, number>();
    let clusterIdx = 0;
    for (const p of papers) {
      if (clusterOf.has(p.id)) continue;
      if (!indexedIds.has(p.id)) {
        clusterOf.set(p.id, -1);
        continue;
      }
      const q = [p.id];
      clusterOf.set(p.id, clusterIdx);
      while (q.length) {
        const cur = q.shift()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!clusterOf.has(nxt) && indexedIds.has(nxt)) {
            clusterOf.set(nxt, clusterIdx);
            q.push(nxt);
          }
        }
      }
      clusterIdx += 1;
    }

    // 2. 黄金角 Fermat 螺旋初始化（节点按星团排序，自然聚拢成星云）
    const sorted = [...papers].sort((a, b) => {
      const ca = clusterOf.get(a.id) ?? 999;
      const cb = clusterOf.get(b.id) ?? 999;
      if (ca !== cb) return ca - cb;
      return (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0);
    });

    const GOLDEN_ANGLE = 2.399963229728653;
    const pos = sorted.map((p, i) => {
      if (n === 1) return { paper: p, x: cx, y: cy, vx: 0, vy: 0 };
      const ratio = Math.sqrt((i + 0.6) / n);
      const angle = i * GOLDEN_ANGLE;
      const rx = Math.min(340, 145 + n * 5.2);
      const ry = Math.min(172, 92 + n * 2.4);
      return {
        paper: p,
        x: cx + Math.cos(angle) * rx * ratio,
        y: cy + Math.sin(angle) * ry * ratio,
        vx: 0,
        vy: 0,
      };
    });

    const idxById = new Map(pos.map((item, i) => [item.paper.id, i]));

    // 3. 确定性力导向松弛：语义边吸引 + 节点斥力 + 椭圆星场引力
    const minDist = n > 20 ? 44 : 64;
    const repulse = n > 20 ? 1150 : 2100;
    for (let iter = 0; iter < 85; iter++) {
      const cooling = 1 - iter / 95;
      for (let i = 0; i < pos.length; i++) {
        const a = pos[i];
        // 轻微椭圆向心力
        a.vx += (cx - a.x) * 0.0045;
        a.vy += (cy - a.y) * 0.0095;

        for (let j = i + 1; j < pos.length; j++) {
          const b = pos[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const d2 = dx * dx + dy * dy + 16;
          const d = Math.sqrt(d2);
          const f = (repulse / d2) * (d < minDist ? 1.8 : 1);
          const fx = (dx / d) * f;
          const fy = (dy / d) * f;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      for (const e of edges) {
        const ia = idxById.get(e.a);
        const ib = idxById.get(e.b);
        if (ia === undefined || ib === undefined) continue;
        const a = pos[ia];
        const b = pos[ib];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const target = Math.max(54, 130 - (e.sim - 0.7) * 180);
        const pull = (d - target) * 0.028 * e.sim;
        const fx = (dx / d) * pull;
        const fy = (dy / d) * pull;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      for (const p of pos) {
        p.vx *= 0.78;
        p.vy *= 0.78;
        p.x = Math.max(52, Math.min(CANVAS_W - 52, p.x + p.vx * cooling));
        p.y = Math.max(46, Math.min(CANVAS_H - 46, p.y + p.vy * cooling));
      }
    }

    const nodes: LayoutNode[] = pos.map((item) => {
      const deg = degree.get(item.paper.id) ?? 0;
      const cl = clusterOf.get(item.paper.id) ?? -1;
      const indexed = indexedIds.has(item.paper.id);
      const r = Math.min(9.2, Math.max(4.6, 4.4 + Math.min(deg, 5) * 0.65 + Math.log2(item.paper.pageCount + 1) * 0.35));
      return {
        paper: item.paper,
        x: item.x,
        y: item.y,
        r,
        degree: deg,
        cluster: cl,
        color: indexed ? CLUSTER_COLORS[cl % CLUSTER_COLORS.length] : UNINDEXED_COLOR,
      };
    });

    const byId = new Map(nodes.map((node) => [node.paper.id, node]));
    return { nodes, byId };
  }, [papers, edges, indexedIds]);

  const selected = layout.nodes.find((n) => n.paper.id === selectedId) ?? layout.nodes[0];
  const focusId = hoveredId ?? selected?.paper.id ?? null;

  const neighborIds = useMemo(() => {
    const set = new Set<string>();
    if (!focusId) return set;
    for (const e of edges) {
      if (e.a === focusId) set.add(e.b);
      else if (e.b === focusId) set.add(e.a);
    }
    return set;
  }, [edges, focusId]);

  const relatedForSelected = useMemo(() => {
    if (!selected) return [];
    return edges
      .filter((e) => e.a === selected.paper.id || e.b === selected.paper.id)
      .map((e) => {
        const otherId = e.a === selected.paper.id ? e.b : e.a;
        return { paper: layout.byId.get(otherId)?.paper, sim: e.sim };
      })
      .filter((x): x is { paper: Paper; sim: number } => !!x.paper)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 4);
  }, [edges, selected, layout.byId]);

  // 智能防碰撞标签：优先展示悬停星点、选中星点、直接关联邻居及最高度枢纽星点，绝不互相遮挡
  const visibleLabels = useMemo(() => {
    const candidates: LayoutNode[] = [];
    const seen = new Set<string>();
    const add = (node?: LayoutNode) => {
      if (!node || seen.has(node.paper.id)) return;
      seen.add(node.paper.id);
      candidates.push(node);
    };

    if (hoveredId) add(layout.byId.get(hoveredId));
    if (selected) add(selected);
    for (const nid of neighborIds) add(layout.byId.get(nid));
    if (layout.nodes.length <= 10) {
      layout.nodes.forEach(add);
    } else {
      [...layout.nodes]
        .sort((a, b) => b.degree - a.degree)
        .slice(0, 6)
        .forEach(add);
    }

    const boxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const accepted = new Set<string>();
    for (const node of candidates) {
      const label = shortTitle(node.paper.title, 18);
      const w = Math.max(58, label.length * 6.8 + 16);
      const h = 20;
      const x1 = node.x - w / 2;
      const y1 = node.y + node.r + 6;
      const x2 = x1 + w;
      const y2 = y1 + h;
      const mustShow = node.paper.id === hoveredId || node.paper.id === selected?.paper.id;
      const overlaps = boxes.some((b) => !(x2 < b.x1 - 4 || x1 > b.x2 + 4 || y2 < b.y1 - 3 || y1 > b.y2 + 3));
      if (mustShow || !overlaps) {
        boxes.push({ x1, y1, x2, y2 });
        accepted.add(node.paper.id);
      }
    }
    return accepted;
  }, [layout, hoveredId, selected, neighborIds]);

  const zoomBy = (delta: number) =>
    setView((v) => ({ ...v, scale: Math.max(0.65, Math.min(2.4, +(v.scale + delta).toFixed(2))) }));

  return (
    <div className="panel overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
        <span className="flex items-center gap-2 text-fg/90">
          <Sparkles className="h-3.5 w-3.5 text-accent" />
          跨论文语义星图
          <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] tabular-nums text-muted">
            {indexedIds.size}/{papers.length} 篇已索引
          </span>
        </span>
        <span className="text-[11px] text-faint">悬停预览 · 点击聚焦星团 · 拖拽平移 / 滚轮缩放</span>
      </div>

      <div className="grid lg:grid-cols-[minmax(0,1fr)_292px]">
        <div
          className="relative overflow-hidden bg-[#060812]"
          onWheel={(e) => {
            e.preventDefault();
            zoomBy(e.deltaY < 0 ? 0.14 : -0.14);
          }}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("[data-star-node]")) return;
            dragRef.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (!d) return;
            const dx = e.clientX - d.x;
            const dy = e.clientY - d.y;
            if (Math.hypot(dx, dy) > 3) d.moved = true;
            setView((v) => ({ ...v, tx: d.tx + dx, ty: d.ty + dy }));
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
        >
          <svg
            viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
            className="block h-[300px] w-full cursor-grab select-none active:cursor-grabbing sm:h-[400px]"
          >
            <defs>
              <radialGradient id="galaxy-bg-nebula" cx="48%" cy="46%" r="62%">
                <stop offset="0%" stopColor="#312e81" stopOpacity="0.28" />
                <stop offset="48%" stopColor="#1e1b4b" stopOpacity="0.14" />
                <stop offset="100%" stopColor="#060812" stopOpacity="0" />
              </radialGradient>
              <radialGradient id="galaxy-bg-cyan" cx="72%" cy="32%" r="42%">
                <stop offset="0%" stopColor="#0ea5e9" stopOpacity="0.14" />
                <stop offset="100%" stopColor="#060812" stopOpacity="0" />
              </radialGradient>
              <filter id="star-bloom" x="-80%" y="-80%" width="260%" height="260%">
                <feGaussianBlur stdDeviation="3.2" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* 深空星云背景 */}
            <rect width={CANVAS_W} height={CANVAS_H} fill="url(#galaxy-bg-nebula)" />
            <rect width={CANVAS_W} height={CANVAS_H} fill="url(#galaxy-bg-cyan)" />

            {/* 远景背景微星 */}
            {AMBIENT_STARS.map((s, i) => (
              <circle key={i} cx={s.x} cy={s.y} r={s.r} fill="#e2e8f0" fillOpacity={s.o} />
            ))}

            {/* 缩放与平移世界层 */}
            <g
              transform={`translate(${CANVAS_W / 2 + view.tx} ${CANVAS_H / 2 + view.ty}) scale(${view.scale}) translate(${-CANVAS_W / 2} ${-CANVAS_H / 2})`}
            >
              {/* 极淡星盘参考轨道 */}
              <ellipse cx={CANVAS_W / 2} cy={CANVAS_H / 2} rx="165" ry="90" fill="none" stroke="rgba(148,163,184,0.06)" strokeDasharray="2 7" />
              <ellipse cx={CANVAS_W / 2} cy={CANVAS_H / 2} rx="310" ry="164" fill="none" stroke="rgba(148,163,184,0.045)" strokeDasharray="3 8" />

              {/* 弯曲语义星座连线 */}
              {edges.map((e) => {
                const na = layout.byId.get(e.a);
                const nb = layout.byId.get(e.b);
                if (!na || !nb) return null;
                const hi = focusId !== null && (e.a === focusId || e.b === focusId);
                const dx = nb.x - na.x;
                const dy = nb.y - na.y;
                const mx = (na.x + nb.x) / 2;
                const my = (na.y + nb.y) / 2;
                // 柔和曲率，避免直线硬交叉
                const curve = Math.min(26, Math.hypot(dx, dy) * 0.14);
                const len = Math.hypot(dx, dy) || 1;
                const cpx = mx - (dy / len) * curve;
                const cpy = my + (dx / len) * curve;
                const labelX = 0.25 * na.x + 0.5 * cpx + 0.25 * nb.x;
                const labelY = 0.25 * na.y + 0.5 * cpy + 0.25 * nb.y;
                return (
                  <g key={`${e.a}-${e.b}`}>
                    <path
                      d={`M ${na.x} ${na.y} Q ${cpx} ${cpy} ${nb.x} ${nb.y}`}
                      fill="none"
                      stroke={hi ? na.color : "#818cf8"}
                      strokeOpacity={hi ? 0.72 : focusId ? 0.08 : 0.18}
                      strokeWidth={hi ? 1.7 : 0.9}
                      className="transition-opacity duration-200"
                    />
                    {hi && (
                      <g transform={`translate(${labelX} ${labelY})`}>
                        <rect x="-17" y="-8" width="34" height="15" rx="7.5" fill="#0f172a" fillOpacity="0.9" stroke={na.color} strokeOpacity="0.45" strokeWidth="0.7" />
                        <text textAnchor="middle" y="2.5" fill="#e2e8f0" fontSize="9" fontFamily="monospace">
                          {Math.round(e.sim * 100)}%
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {/* 发光星点 */}
              {layout.nodes.map((node) => {
                const isSelected = selected?.paper.id === node.paper.id;
                const isHovered = hoveredId === node.paper.id;
                const isRelated = neighborIds.has(node.paper.id);
                const dimmed = focusId !== null && !isSelected && !isHovered && !isRelated;
                const r = isSelected || isHovered ? node.r + 1.6 : node.r;

                return (
                  <g
                    key={node.paper.id}
                    data-star-node="1"
                    onClick={() => setSelectedId(node.paper.id)}
                    onMouseEnter={() => setHoveredId(node.paper.id)}
                    onMouseLeave={() => setHoveredId((cur) => (cur === node.paper.id ? null : cur))}
                    className="cursor-pointer transition-opacity duration-200"
                    opacity={dimmed ? 0.28 : 1}
                  >
                    {/* 外层柔光晕 */}
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={isSelected || isHovered ? r * 3.1 : r * 2.1}
                      fill={node.color}
                      fillOpacity={isSelected || isHovered ? 0.24 : 0.1}
                    />
                    {/* 选中态星环 */}
                    {isSelected && (
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={r + 5.5}
                        fill="none"
                        stroke="#ffffff"
                        strokeOpacity="0.7"
                        strokeWidth="1"
                        strokeDasharray="3 3"
                      />
                    )}
                    {/* 星体主体 */}
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={r}
                      fill={node.color}
                      filter={isSelected || isHovered ? "url(#star-bloom)" : undefined}
                      stroke={isSelected || isHovered ? "#ffffff" : "#060812"}
                      strokeWidth={isSelected || isHovered ? 1.5 : 1}
                    />
                    {/* 星核高光点 */}
                    <circle cx={node.x - r * 0.22} cy={node.y - r * 0.22} r={Math.max(1.2, r * 0.34)} fill="#ffffff" fillOpacity="0.85" />
                  </g>
                );
              })}

              {/* 防碰撞毛玻璃文字标签层（始终渲染在星点之上） */}
              {layout.nodes.map((node) => {
                if (!visibleLabels.has(node.paper.id)) return null;
                const isSelected = selected?.paper.id === node.paper.id;
                const isHovered = hoveredId === node.paper.id;
                const highlight = isSelected || isHovered;
                const label = shortTitle(node.paper.title, highlight ? 22 : 16);
                const pillW = Math.max(54, label.length * 6.4 + 14);
                const ty = node.y + node.r + 8;

                return (
                  <g
                    key={`lbl-${node.paper.id}`}
                    transform={`translate(${node.x} ${ty})`}
                    className="pointer-events-none"
                  >
                    <rect
                      x={-pillW / 2}
                      y="0"
                      width={pillW}
                      height="19"
                      rx="9.5"
                      fill={highlight ? "#0f172a" : "#080b16"}
                      fillOpacity={highlight ? 0.94 : 0.78}
                      stroke={highlight ? node.color : "rgba(255,255,255,0.1)"}
                      strokeOpacity={highlight ? 0.75 : 0.6}
                      strokeWidth={highlight ? 1 : 0.6}
                    />
                    <text
                      textAnchor="middle"
                      y="13"
                      fill={highlight ? "#f8fafc" : "#cbd5e1"}
                      fontSize={highlight ? "10.5" : "9.5"}
                      fontWeight={highlight ? "600" : "400"}
                    >
                      {label}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>

          {/* 右下角轻量化缩放控制 */}
          <div className="absolute bottom-3 right-3 flex items-center gap-1 rounded-lg border border-white/10 bg-[#0b0e1a]/85 p-1 backdrop-blur">
            <button
              type="button"
              aria-label="缩小星图"
              onClick={() => zoomBy(-0.2)}
              className="rounded p-1 text-muted transition hover:bg-white/10 hover:text-fg"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="重置视角"
              title="重置星图视角"
              onClick={() => setView({ scale: 1, tx: 0, ty: 0 })}
              className="rounded p-1 text-muted transition hover:bg-white/10 hover:text-fg"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              aria-label="放大星图"
              onClick={() => zoomBy(0.2)}
              className="rounded p-1 text-muted transition hover:bg-white/10 hover:text-fg"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {selected && (
          <div className="flex flex-col border-t border-line p-4 lg:border-l lg:border-t-0">
            <div className="flex items-center gap-2 text-[11px] text-faint">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: selected.color }} />
              <span>
                {selected.paper.pageCount} 页 · {indexedIds.has(selected.paper.id) ? "已建立语义向量" : "打开后自动建索引"}
              </span>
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
