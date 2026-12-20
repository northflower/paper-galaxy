import { TRAJECTORY_META, type Chunk, type Paper } from "./types";

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
// 150 DPI A4 画布：清晰锐利且体积小（每页约 120-180 KB）
const PAGE_W = 1240;
const PAGE_H = 1754;
const MARGIN_X = 96;
const MARGIN_TOP = 92;
const MARGIN_BOTTOM = 96;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const FONT_SANS = '"PingFang SC", "Microsoft YaHei", "Noto Sans SC", "Hiragino Sans GB", system-ui, sans-serif';

/**
 * 零依赖纯前端 PDF 1.4 封装器：
 * 将每页渲染好的高分 A4 JPEG 封装为标准多页 PDF 文件，无需下载十几 MB 的中文字体包，
 * 在 Windows / macOS / iOS / Android 所有浏览器中 100% 离线直接下载，绝无中文乱码。
 */
function buildPdfFromJpegs(pages: Uint8Array[]): Blob {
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

  // 1: Catalog
  offsets[1] = byteLen;
  pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // 2: Pages
  offsets[2] = byteLen;
  pushStr(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${n} >>\nendobj\n`);

  // 每页占 3 个对象：Page, Content Stream, Image XObject
  for (let i = 0; i < n; i++) {
    const pageId = 3 + i * 3;
    const contentId = pageId + 1;
    const imgId = pageId + 2;
    const jpeg = pages[i];

    offsets[pageId] = byteLen;
    pushStr(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_WIDTH_PT} ${A4_HEIGHT_PT}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );

    const streamCmd = `q\n${A4_WIDTH_PT} 0 0 ${A4_HEIGHT_PT} 0 0 cm\n/Im0 Do\nQ\n`;
    offsets[contentId] = byteLen;
    pushStr(`${contentId} 0 obj\n<< /Length ${streamCmd.length} >>\nstream\n${streamCmd}endstream\nendobj\n`);

    offsets[imgId] = byteLen;
    pushStr(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${PAGE_W} /Height ${PAGE_H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    );
    pushBytes(jpeg);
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
        // 英文单词尽量在空格处断行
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
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
  if (!blob) throw new Error("PDF 页面渲染失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * 直接导出双语 PDF（自动分页 A4，包含标题、一句话概括、论文脉络、双语正文与术语表）：
 * 点击按钮后立即生成并下载 `<论文标题>.双语.pdf`，无需打印弹窗，支持中英混排。
 */
export async function exportPdf(paper: Paper, chunks: Chunk[]): Promise<void> {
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

  const drawLines = (
    lines: string[],
    opts: { font: string; color: string; lineHeight: number; x?: number },
  ) => {
    const x = opts.x ?? MARGIN_X;
    ctx.font = opts.font;
    ctx.fillStyle = opts.color;
    for (const line of lines) {
      ensureSpace(opts.lineHeight);
      ctx.font = opts.font;
      ctx.fillStyle = opts.color;
      ctx.fillText(line, x, y);
      y += opts.lineHeight;
    }
  };

  const drawSectionTitle = (title: string) => {
    ensureSpace(72);
    y += 14;
    ctx.fillStyle = "#4f46e5";
    ctx.fillRect(MARGIN_X, y + 6, 6, 30);
    ctx.font = `700 30px ${FONT_SANS}`;
    ctx.fillStyle = "#0f172a";
    ctx.fillText(title, MARGIN_X + 18, y);
    y += 46;
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(MARGIN_X, y, CONTENT_W, 1.5);
    y += 18;
  };

  newPage();

  // 顶部品牌标识
  ctx.font = `600 18px ${FONT_SANS}`;
  ctx.fillStyle = "#6366f1";
  ctx.fillText("PAPER GALAXY · 论文星图双语精读版", MARGIN_X, y);
  y += 34;

  // 论文标题
  ctx.font = `700 38px ${FONT_SANS}`;
  const titleLines = wrapText(ctx, paper.title, CONTENT_W);
  drawLines(titleLines, { font: `700 38px ${FONT_SANS}`, color: "#0f172a", lineHeight: 50 });
  y += 14;

  // 一句话概括卡片
  if (paper.oneLiner) {
    ctx.font = `500 22px ${FONT_SANS}`;
    const summaryLines = wrapText(ctx, paper.oneLiner, CONTENT_W - 44);
    const boxH = summaryLines.length * 34 + 28;
    ensureSpace(boxH + 16);
    ctx.fillStyle = "#f1f5f9";
    ctx.fillRect(MARGIN_X, y, CONTENT_W, boxH);
    ctx.fillStyle = "#6366f1";
    ctx.fillRect(MARGIN_X, y, 6, boxH);
    y += 14;
    drawLines(summaryLines, {
      font: `500 22px ${FONT_SANS}`,
      color: "#334155",
      lineHeight: 34,
      x: MARGIN_X + 24,
    });
    y += 22;
  }

  // 论文脉络
  if (paper.trajectory?.length) {
    drawSectionTitle("论文脉络");
    for (const n of paper.trajectory) {
      const label = `${TRAJECTORY_META[n.type].label} · ${n.title}`;
      ctx.font = `600 22px ${FONT_SANS}`;
      const headLines = wrapText(ctx, `• ${label}`, CONTENT_W);
      ctx.font = `400 20px ${FONT_SANS}`;
      const descLines = wrapText(ctx, n.summary, CONTENT_W - 24);
      ensureSpace(headLines.length * 32 + descLines.length * 30 + 14);
      drawLines(headLines, { font: `600 22px ${FONT_SANS}`, color: "#1e293b", lineHeight: 32 });
      drawLines(descLines, { font: `400 20px ${FONT_SANS}`, color: "#475569", lineHeight: 30, x: MARGIN_X + 24 });
      y += 10;
    }
  }

  // 双语正文
  drawSectionTitle("双语正文");
  for (const c of chunks) {
    if (c.kind === "reference") continue;
    if (c.kind === "heading") {
      ctx.font = `700 26px ${FONT_SANS}`;
      const hLines = wrapText(ctx, c.text, CONTENT_W);
      ensureSpace(hLines.length * 38 + 24);
      y += 12;
      drawLines(hLines, { font: `700 26px ${FONT_SANS}`, color: "#0f172a", lineHeight: 38 });
      y += 6;
    } else if (c.kind === "paragraph") {
      if (c.translation) {
        ctx.font = `400 22px ${FONT_SANS}`;
        const zhLines = wrapText(ctx, c.translation, CONTENT_W);
        drawLines(zhLines, { font: `400 22px ${FONT_SANS}`, color: "#0f172a", lineHeight: 35 });
        y += 4;
        ctx.font = `400 18px ${FONT_SANS}`;
        const enLines = wrapText(ctx, c.text, CONTENT_W - 24);
        for (const line of enLines) {
          ensureSpace(28);
          ctx.fillStyle = "#cbd5e1";
          ctx.fillRect(MARGIN_X + 4, y + 3, 3, 22);
          ctx.font = `400 18px ${FONT_SANS}`;
          ctx.fillStyle = "#64748b";
          ctx.fillText(line, MARGIN_X + 20, y);
          y += 28;
        }
        y += 16;
      } else {
        ctx.font = `400 20px ${FONT_SANS}`;
        const enLines = wrapText(ctx, c.text, CONTENT_W);
        drawLines(enLines, { font: `400 20px ${FONT_SANS}`, color: "#334155", lineHeight: 31 });
        y += 14;
      }
    }
  }

  // 术语表
  if (paper.glossary?.length) {
    drawSectionTitle("专业术语表");
    for (const t of paper.glossary) {
      const header = `${t.term}  —  ${t.translation}`;
      ctx.font = `600 21px ${FONT_SANS}`;
      const hLines = wrapText(ctx, header, CONTENT_W);
      ctx.font = `400 19px ${FONT_SANS}`;
      const eLines = wrapText(ctx, t.explanation, CONTENT_W - 18);
      ensureSpace(hLines.length * 30 + eLines.length * 28 + 14);
      drawLines(hLines, { font: `600 21px ${FONT_SANS}`, color: "#1e293b", lineHeight: 30 });
      drawLines(eLines, { font: `400 19px ${FONT_SANS}`, color: "#475569", lineHeight: 28, x: MARGIN_X + 18 });
      y += 10;
    }
  }

  // 绘制统一页脚与页码
  const totalPages = canvases.length;
  for (let i = 0; i < totalPages; i++) {
    const pCtx = canvases[i].getContext("2d")!;
    const footerY = PAGE_H - 56;
    pCtx.fillStyle = "#e2e8f0";
    pCtx.fillRect(MARGIN_X, footerY - 12, CONTENT_W, 1);
    pCtx.font = `400 16px ${FONT_SANS}`;
    pCtx.fillStyle = "#94a3b8";
    pCtx.textBaseline = "top";
    pCtx.fillText("由论文星图 PaperGalaxy 生成 · AI 译文仅供参考，请以原文为准", MARGIN_X, footerY);
    const pageLabel = `第 ${i + 1} / ${totalPages} 页`;
    const w = pCtx.measureText(pageLabel).width;
    pCtx.fillText(pageLabel, PAGE_W - MARGIN_X - w, footerY);
  }

  const jpegs = await Promise.all(canvases.map(canvasToJpegBytes));
  const pdfBlob = buildPdfFromJpegs(jpegs);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(pdfBlob);
  a.download = `${paper.title.replace(/[\/:*?"<>|]/g, " ").trim().slice(0, 80) || "paper"}.双语.pdf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

/**
 * 导出双语 Markdown（保留供兼容调用）。
 */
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
