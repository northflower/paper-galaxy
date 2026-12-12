import { create } from "zustand";

export type ViewMode = "bilingual" | "original" | "translation";
export type SideTab = "chat" | "glossary" | "scholar";
export type LayoutMode = "pdf" | "reflow";

/** 框选得到的页面区域截图，交给视觉模型讲解 */
export interface VisionRequest {
  image: string;
  page: number;
  /** 与框选区域重叠的原文段落，帮助模型结合上下文讲解 */
  context: string;
}

interface ReaderState {
  /** 当前被定位/高亮的段落编号（ref，如 c12） */
  activeRefs: string[];
  activeNodeIndex: number | null;
  viewMode: ViewMode;
  /** 阅读排版：原版 PDF 或 沉浸流式排版（移动端尤为舒适） */
  layoutMode: LayoutMode;
  sideTab: SideTab;
  /** 移动端全屏 AI 面板开关，由 store 统一控制，便于引用跳转时自动收起 */
  mobilePanelOpen: boolean;
  /** 由划词、轨迹节点等入口投递给问答面板的问题 */
  pendingQuestion: string | null;
  /** 框选模式：在 PDF 页面上拖动选取图表、公式或表格 */
  regionMode: boolean;
  pendingVision: VisionRequest | null;
  setRegionMode: (on: boolean) => void;
  askVision: (req: VisionRequest) => void;
  consumeVision: () => VisionRequest | null;
  focus: (refs: string[], opts?: { nodeIndex?: number | null; scroll?: boolean }) => void;
  setViewMode: (m: ViewMode) => void;
  setLayoutMode: (m: LayoutMode) => void;
  setSideTab: (t: SideTab) => void;
  setMobilePanelOpen: (open: boolean) => void;
  ask: (q: string) => void;
  consumeQuestion: () => string | null;
  reset: () => void;
}

export const useReader = create<ReaderState>((set, get) => ({
  activeRefs: [],
  activeNodeIndex: null,
  viewMode: "bilingual",
  layoutMode: "pdf",
  sideTab: "chat",
  mobilePanelOpen: false,
  pendingQuestion: null,
  regionMode: false,
  pendingVision: null,
  setRegionMode: (regionMode) => set({ regionMode }),
  askVision: (req) => set({ pendingVision: req, regionMode: false, sideTab: "chat", mobilePanelOpen: true }),
  consumeVision: () => {
    const v = get().pendingVision;
    if (v) set({ pendingVision: null });
    return v;
  },
  focus: (refs, { nodeIndex = null, scroll = true } = {}) => {
    // 用户显式点击引用/脉络跳转时，移动端自动收起全屏 AI 抽屉，立刻看到原文高亮
    set((s) => ({ activeRefs: refs, activeNodeIndex: nodeIndex, mobilePanelOpen: scroll && refs[0] ? false : s.mobilePanelOpen }));
    if (scroll && refs[0]) {
      const jump = () => {
        const target =
          document.getElementById(`anchor-${refs[0]}`) ??
          document.getElementById(`tr-${refs[0]}`) ??
          document.getElementById(`chunk-${refs[0]}`);
        target?.scrollIntoView({ behavior: "smooth", block: "center" });
      };
      requestAnimationFrame(jump);
    }
  },
  setViewMode: (viewMode) => set({ viewMode }),
  setLayoutMode: (layoutMode) => set({ layoutMode, regionMode: layoutMode === "reflow" ? false : get().regionMode }),
  setSideTab: (sideTab) => set({ sideTab }),
  setMobilePanelOpen: (mobilePanelOpen) => set({ mobilePanelOpen }),
  ask: (q) => set({ pendingQuestion: q, sideTab: "chat", mobilePanelOpen: true }),
  consumeQuestion: () => {
    const q = get().pendingQuestion;
    if (q) set({ pendingQuestion: null });
    return q;
  },
  reset: () =>
    set({
      activeRefs: [],
      activeNodeIndex: null,
      pendingQuestion: null,
      regionMode: false,
      pendingVision: null,
      mobilePanelOpen: false,
    }),
}));
