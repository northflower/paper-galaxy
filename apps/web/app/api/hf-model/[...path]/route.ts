/**
 * 同源端侧语音模型代理（严格白名单，仅限官方开源 Whisper 语音模型）：
 * 解决国内网络直连 huggingface.co 失败或镜像站 308 跳转导致浏览器端无法加载模型的问题。
 */
const ALLOWED_MODELS = new Set(["onnx-community/whisper-base", "Xenova/whisper-tiny"]);
const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;

export async function GET(_req: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!Array.isArray(path) || path.length < 3) {
    return new Response("Invalid model path", { status: 400 });
  }
  const modelId = `${path[0]}/${path[1]}`;
  if (!ALLOWED_MODELS.has(modelId)) {
    return new Response("Model not allowed", { status: 403 });
  }
  const fileSegments = path.slice(2);
  if (fileSegments.some((s) => !s || s === "." || s === ".." || !SAFE_SEGMENT.test(s))) {
    return new Response("Invalid file segment", { status: 400 });
  }

  const rel = `${modelId}/resolve/main/${fileSegments.join("/")}`;
  const upstreams = [`https://huggingface.co/${rel}`, `https://hf-mirror.com/${rel}`];

  let sawNotFound = false;
  for (const upstream of upstreams) {
    try {
      const res = await fetch(upstream, {
        redirect: "follow",
        headers: { "User-Agent": "PaperGalaxy/2.0" },
        signal: AbortSignal.timeout(25_000),
      });
      if (res.status === 404) {
        sawNotFound = true;
        continue;
      }
      if (!res.ok) continue;
      const headers = new Headers();
      const ct = res.headers.get("content-type");
      if (ct) headers.set("content-type", ct);
      const cl = res.headers.get("content-length");
      if (cl) headers.set("content-length", cl);
      headers.set("cache-control", "public, max-age=31536000, immutable");
      return new Response(res.body, { status: 200, headers });
    } catch {
      // 自动回退到下一个镜像源（兼顾海外部署与国内本地运行）
    }
  }
  return new Response(sawNotFound ? "Not found" : "Proxy fetch failed", {
    status: sawNotFound ? 404 : 502,
  });
}
