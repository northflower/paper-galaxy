import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

const ARXIV_ID = /^(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i;
const MAX_BYTES = 40 * 1024 * 1024;

/**
 * 安全的 arXiv PDF 代理：仅允许校验通过的 arXiv ID，防止 SSRF；
 * 用于在“论文星图”中发现前置/后续论文后一键导入本地论文库阅读。
 */
export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("id")?.trim() ?? "";
  const id = raw.replace(/^arXiv:/i, "").replace(/\.pdf$/i, "");
  if (!ARXIV_ID.test(id)) {
    return Response.json({ error: "无效的 arXiv 编号" }, { status: 400 });
  }

  try {
    const res = await fetch(`https://arxiv.org/pdf/${encodeURIComponent(id)}.pdf`, {
      headers: { "User-Agent": "PaperGalaxy/1.0 (Academic Reader)" },
      redirect: "follow",
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok || !res.body) {
      return Response.json({ error: `arXiv 返回状态 ${res.status}，请稍后重试` }, { status: 502 });
    }
    const len = Number(res.headers.get("content-length") || 0);
    if (len > MAX_BYTES) {
      return Response.json({ error: "PDF 超过 40MB 限制" }, { status: 413 });
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) {
      return Response.json({ error: "PDF 超过 40MB 限制" }, { status: 413 });
    }
    const head = new Uint8Array(buf.slice(0, 5));
    const isPdf = String.fromCharCode(...head) === "%PDF-";
    if (!isPdf) {
      return Response.json({ error: "arXiv 未返回有效 PDF 文件（可能尚无 PDF 版本）" }, { status: 502 });
    }
    return new Response(buf, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${id.replace(/\//g, "_")}.pdf"`,
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch (err) {
    console.error("[arxiv-pdf]", err);
    return Response.json({ error: "拉取 arXiv PDF 超时或失败，请稍后重试" }, { status: 502 });
  }
}
