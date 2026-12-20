import { loadPdfjs } from "./pdf/parse";
import { TRAJECTORY_META, type Chunk, type ChunkBox, type Paper } from "./types";

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
const PAGE_W = 1240;
const PAGE_H = 1754;
const MARGIN_X = 96;
const MARGIN_TOP = 92;
const MARGIN_BOTTOM = 96;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const FONT_SANS = '"PingFang SC", "Microsoft YaHei", "Noto Sans SC", "Hiragino Sans GB", system-ui, sans-serif';

interface PdfPageImage {
  jpeg: Uint8Array;
  pixelW: number;
  pixelH: number;
  ptW: number;
  ptH: number;
}

/**
 * 零依赖纯前端 PDF 1.4 封装器：
 * 按每页原始 PDF 点尺寸（ptW × ptH）封装高分渲染页，100% 离线直接下载，无中文乱码。
 */
function buildPdfFromImages(pages: PdfPageImage[]): Blob {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  let byteLen = 0;
  const pushStr = (s: string) => {
    const b = enc.encode(s);
    parts.push(b);
    byteLen += b.length;
  };
  const pushBytes = (b: Uint8Array) => {
    parts.push(b);
    byteLen += b.length;
  };

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  const offsets: number[] = [0];
  const n = pages.length;
  const pageIds = Array.from({ length: n }, (_, i) => 3 + i * 3);

  offsets[1] = byteLen;
  pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  offsets[2] = byteLen;
  pushStr(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${n} >>\nendobj\n`);

  for (let i = 0; i < n; i++) {
    const pageId = 3 + i * 3;
    const contentId = pageId + 1;
    const imgId = pageId + 2;
    const p = pages[i];

    offsets[pageId] = byteLen;
    pushStr(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.ptW.toFixed(2)} ${p.ptH.toFixed(2)}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );

    const streamCmd = `q\n${p.ptW.toFixed(2)} 0 0 ${p.ptH.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets[contentId] = byteLen;
    pushStr(`${contentId} 0 obj\n<< /Length ${streamCmd.length} >>\nstream\n${streamCmd}endstream\nendobj\n`);

    offsets[imgId] = byteLen;
    pushStr(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.pixelW} /Height ${p.pixelH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`,
    );
    pushBytes(p.jpeg);
    pushStr("\nendstream\nendobj\n");
  }

  const totalObjs = 2 + n * 3;
  const xrefPos = byteLen;
  pushStr(`xref\n0 ${totalObjs + 1}\n`);
  pushStr("0000000000 65535 f \n");
  for (let id = 1; id <= totalObjs; id++) {
    pushStr(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);

  return new Blob(parts as BlobPart[], { type: "application/pdf" });
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const rawPara of text.split(/\r?\n/)) {
    const para = rawPara.trim();
    if (!para) continue;
    let cur = "";
    for (let i = 0; i < para.length; i++) {
      const ch = para[i];
      const next = cur + ch;
      if (ctx.measureText(next).width <= maxWidth) {
        cur = next;
      } else {
        const lastSpace = cur.lastIndexOf(" ");
        if (lastSpace > cur.length * 0.55 && /[A-Za-z0-9]/.test(ch)) {
          lines.push(cur.slice(0, lastSpace).trimEnd());
          cur = cur.slice(lastSpace + 1) + ch;
        } else {
          if (cur) lines.push(cur);
          cur = ch === " " ? "" : ch;
        }
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

async function canvasToJpegBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
  if (!blob) throw new Error("PDF 页面渲染失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 与 PdfView.tsx 完全一致：按矩形面积比例切分跨栏/跨页译文 */
function sliceForBox(text: string, boxes: ChunkBox[], boxIndex: number): string {
  if (boxes.length === 1) return text;
  const areas = boxes.map((b) => b.w * b.h);
  const total = areas.reduce((a, b) => a + b, 0);
  if (total <= 0) return text;
  let start = 0;
  for (let i = 0; i < boxIndex; i++) start += areas[i] / total;
  const end = start + areas[boxIndex] / total;
  return text.slice(Math.round(start * text.length), Math.round(end * text.length));
}

interface ExportMark {
  text: string;
  box: ChunkBox;
}

function buildMarksByPage(chunks: Chunk[]): Map<number, ExportMark[]> {
  // 与 PdfView.tsx 完全一致：相同位置区域的片段合并为一组，拼接译文后按各框面积切分
  const groups = new Map<string, Chunk[]>();
  for (const c of chunks) {
    if (c.kind === "reference" || !c.boxes?.length) continue;
    const key = JSON.stringify(c.boxes);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(c);
  }
  const marks = new Map<number, ExportMark[]>();
  for (const group of groups.values()) {
    const full = group
      .map((c) => c.translation?.trim() ?? "")
      .filter(Boolean)
      .join("");
    if (!full) continue;
    const boxes = group[0].boxes!;
    boxes.forEach((box, boxIndex) => {
      const text = sliceForBox(full, boxes, boxIndex).trim();
      if (!text) return;
      if (!marks.has(box.page)) marks.set(box.page, []);
      marks.get(box.page)!.push({ text, box });
    });
  }
  return marks;
}

/**
 * 与 PdfView.tsx 译文页完全一致的原位覆写算法：
 * 1. 先以 2x 高清渲染原始 PDF 页面（完整保留双栏排版、图表、公式、表格、作者栏）；
 * 2. 对每个已翻译段落，在原 [x, y, w, h] 矩形上覆白，并用二分字号算法排入中文译文（4pt–10.5pt，行高 1.42）。
 */
async function exportLayoutPreservedPdf(paper: Paper, chunks: Chunk[]): Promise<Blob> {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await paper.file!.arrayBuffer()) }).promise;
  const marksByPage = buildMarksByPage(chunks);
  const RENDER_SCALE = 2;
  const LINE_HEIGHT = 1.42;
  const pageImages: PdfPageImage[] = [];

  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: RENDER_SCALE });

      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("浏览器不支持 Canvas 渲染");

      // 白底渲染原始 PDF 页面
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      // 在原段落位置覆盖中文译文（与网页「译文」页排版 1:1 一致）
      const marks = marksByPage.get(p) ?? [];
      for (const { text, box } of marks) {
        const bx = box.x * RENDER_SCALE;
        const by = box.y * RENDER_SCALE;
        const bw = box.w * RENDER_SCALE;
        const bh = box.h * RENDER_SCALE;

        // 略微扩边 1.5px 盖住原文边缘像素
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(bx - 1.5, by - 1.5, bw + 3, bh + 3);

        // 二分查找能完整放入原段落框的最大字号（与 PdfView TranslatedBox 一致：4pt ~ 10.5pt）
        let lo = 4;
        let hi = 10.5;
        let bestLines: string[] = [];
        for (let k = 0; k < 9; k++) {
          const mid = (lo + hi) / 2;
          const fontPx = mid * RENDER_SCALE;
          ctx.font = `400 ${fontPx}px ${FONT_SANS}`;
          const lines = wrapText(ctx, text, Math.max(10, bw - 2));
          if (lines.length * fontPx * LINE_HEIGHT <= bh + 2) {
            lo = mid;
            bestLines = lines;
          } else {
            hi = mid;
          }
        }

        const finalFontPx = lo * RENDER_SCALE;
        const lineH = finalFontPx * LINE_HEIGHT;
        ctx.font = `400 ${finalFontPx}px ${FONT_SANS}`;
        if (!bestLines.length) bestLines = wrapText(ctx, text, Math.max(10, bw - 2));

        ctx.save();
        ctx.beginPath();
        ctx.rect(bx, by, bw, bh);
        ctx.clip();
        ctx.fillStyle = "#1d1d1f";
        ctx.textBaseline = "top";
        let ty = by;
        for (const line of bestLines) {
          ctx.fillText(line, bx, ty);
          ty += lineH;
        }
        ctx.restore();
      }

      const jpeg = await canvasToJpegBytes(canvas);
      pageImages.push({
        jpeg,
        pixelW: canvas.width,
        pixelH: canvas.height,
        ptW: vp1.width,
        ptH: vp1.height,
      });

      // 立即释放画布内存，长论文不占内存
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    await doc.destroy().catch(() => {});
  }

  return buildPdfFromImages(pageImages);
}

/** 无原 PDF 文件时的兜底：导出清爽 A4 排版 PDF */
async function exportFallbackReflowPdf(paper: Paper, chunks: Chunk[]): Promise<Blob> {
  const canvases: HTMLCanvasElement[] = [];
  let canvas!: HTMLCanvasElement;
  let ctx!: CanvasRenderingContext2D;
  let y = MARGIN_TOP;

  const newPage = () => {
    canvas = document.createElement("canvas");
    canvas.width = PAGE_W;
    canvas.height = PAGE_H;
    const c = canvas.getContext("2d");
    if (!c) throw new Error("浏览器不支持 Canvas 渲染");
    ctx = c;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, PAGE_W, PAGE_H);
    ctx.textBaseline = "top";
    canvases.push(canvas);
    y = MARGIN_TOP;
  };

  const ensureSpace = (height: number) => {
    if (y + height > PAGE_H - MARGIN_BOTTOM) newPage();
  };

  const drawLines = (lines: string[], font: string, color: string, lineHeight: number) => {
    for (const line of lines) {
      ensureSpace(lineHeight);
      ctx.font = font;
      ctx.fillStyle = color;
      ctx.fillText(line, MARGIN_X, y);
      y += lineHeight;
    }
  };

  newPage();
  ctx.font = `700 36px ${FONT_SANS}`;
  drawLines(wrapText(ctx, paper.title, CONTENT_W), `700 36px ${FONT_SANS}`, "#0f172a", 48);
  y += 18;

  for (const c of chunks) {
    if (c.kind === "reference") continue;
    if (c.kind === "heading") {
      ctx.font = `700 26px ${FONT_SANS}`;
      y += 10;
      drawLines(wrapText(ctx, c.text, CONTENT_W), `700 26px ${FONT_SANS}`, "#0f172a", 38);
      y += 6;
    } else if (c.kind === "paragraph") {
      const content = c.translation || c.text;
      ctx.font = `400 22px ${FONT_SANS}`;
      drawLines(wrapText(ctx, content, CONTENT_W), `400 22px ${FONT_SANS}`, "#1d1d1f", 34);
      y += 12;
    }
  }

  const pageImages: PdfPageImage[] = [];
  for (const cv of canvases) {
    pageImages.push({
      jpeg: await canvasToJpegBytes(cv),
      pixelW: PAGE_W,
      pixelH: PAGE_H,
      ptW: A4_WIDTH_PT,
      ptH: A4_HEIGHT_PT,
    });
  }
  return buildPdfFromImages(pageImages);
}

/**
 * 直接下载与网页「译文」页 1:1 同排版的译文 PDF：
 * 保留原版 PDF 的双栏布局、图表、公式与表格，将已翻译段落原位替换为中文译文。
 */
export async function exportPdf(paper: Paper, chunks: Chunk[]): Promise<void> {
  const pdfBlob = paper.file
    ? await exportLayoutPreservedPdf(paper, chunks)
    : await exportFallbackReflowPdf(paper, chunks);

  const a = document.createElement("a");
  a.href = URL.createObjectURL(pdfBlob);
  a.download = `${paper.title.replace(/[\/:*?"<>|]/g, " ").trim().slice(0, 80) || "paper"}.译文版.pdf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

/** 导出双语 Markdown（保留供兼容调用） */
export function exportMarkdown(paper: Paper, chunks: Chunk[]) {
  const out: string[] = [`# ${paper.title}`, ""];
  if (paper.oneLiner) out.push(`> ${paper.oneLiner}`, "");

  if (paper.trajectory?.length) {
    out.push("## 论文脉络", "");
    for (const n of paper.trajectory) out.push(`- **${TRAJECTORY_META[n.type].label} · ${n.title}**：${n.summary}`);
    out.push("");
  }

  out.push("## 正文", "");
  for (const c of chunks) {
    if (c.kind === "heading") out.push(`### ${c.text}`, "");
    else if (c.kind === "paragraph") {
      if (c.translation) out.push(c.translation, "", ...quote(c.text), "");
      else out.push(c.text, "");
    }
  }

  if (paper.glossary?.length) {
    out.push("## 术语表", "", "| 术语 | 译名 | 解释 |", "|---|---|---|");
    for (const t of paper.glossary) out.push(`| ${cell(t.term)} | ${cell(t.translation)} | ${cell(t.explanation)} |`);
    out.push("");
  }
  out.push("---", "由论文星图 PaperGalaxy 生成，AI 译文仅供参考，请以原文为准。");

  const blob = new Blob([out.join("\n")], { type: "text/markdown;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${paper.title.replace(/[\/:*?"<>|]/g, " ").slice(0, 80)}.双语.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const quote = (text: string) => text.split("\n").map((l) => `> ${l}`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
