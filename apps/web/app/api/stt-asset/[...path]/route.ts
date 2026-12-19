/**
 * 同源端侧语音运行时代理（严格白名单，仅限 @huggingface/transformers@3.5.0/dist 的核心文件）：
 * 解决中国大陆网络访问 cdn.jsdelivr.net 被阻断或超时导致浏览器端无法加载 JS / WASM 的问题。
 */
const ALLOWED_FILES: Record<string, string> = {
  "transformers.web.min.js": "application/javascript; charset=utf-8",
  "ort-wasm-simd-threaded.jsep.mjs": "application/javascript; charset=utf-8",
  "ort-wasm-simd-threaded.jsep.wasm": "application/wasm",
};

const UPSTREAMS = [
  "https://unpkg.com/@huggingface/transformers@3.5.0/dist",
  "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.0/dist",
  "https://npm.elemecdn.com/@huggingface/transformers@3.5.0/dist",
];

export async function GET(_req: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!Array.isArray(path) || path.length !== 1) {
    return new Response("Invalid asset path", { status: 400 });
  }
  const file = path[0];
  const contentType = ALLOWED_FILES[file];
  if (!contentType) {
    return new Response("Asset not allowed", { status: 403 });
  }

  let lastStatus = 502;
  for (const base of UPSTREAMS) {
    try {
      const res = await fetch(`${base}/${file}`, {
        redirect: "follow",
        headers: { "User-Agent": "PaperGalaxy/2.0" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        lastStatus = res.status;
        continue;
      }
      const headers = new Headers();
      headers.set("content-type", contentType);
      const cl = res.headers.get("content-length");
      if (cl) headers.set("content-length", cl);
      headers.set("cache-control", "public, max-age=31536000, immutable");
      return new Response(res.body, { status: 200, headers });
    } catch {
      // 尝试下一个上游源
    }
  }

  return new Response(`Upstream unavailable (${lastStatus})`, { status: 502 });
}
