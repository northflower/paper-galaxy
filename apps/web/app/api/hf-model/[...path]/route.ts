/**
 * 同源端侧语音模型代理（严格白名单，仅限 Xenova/whisper-tiny）：
 * 解决国内网络直连 huggingface.co 失败或镜像站 308 跳转导致浏览器端无法加载模型的问题。
 */
const ALLOWED_MODEL = "Xenova/whisper-tiny";
const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;

export async function GET(_req: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!Array.isArray(path) || path.length < 3) {
    return new Response("Invalid model path", { status: 400 });
  }
  if (`${path[0]}/${path[1]}` !== ALLOWED_MODEL) {
    return new Response("Model not allowed", { status: 403 });
  }
  const fileSegments = path.slice(2);
  if (fileSegments.some((s) => !s || s === "." || s === ".." || !SAFE_SEGMENT.test(s))) {
    return new Response("Invalid file segment", { status: 400 });
  }

  const upstream = `https://huggingface.co/${ALLOWED_MODEL}/resolve/main/${fileSegments.join("/")}`;
  try {
    const res = await fetch(upstream, {
      redirect: "follow",
      headers: { "User-Agent": "PaperGalaxy/2.0" },
    });
    if (!res.ok) {
      return new Response(`Upstream ${res.status}`, { status: res.status === 404 ? 404 : 502 });
    }
    const headers = new Headers();
    const ct = res.headers.get("content-type");
    if (ct) headers.set("content-type", ct);
    const cl = res.headers.get("content-length");
    if (cl) headers.set("content-length", cl);
    headers.set("cache-control", "public, max-age=31536000, immutable");
    return new Response(res.body, { status: 200, headers });
  } catch (err) {
    return new Response(err instanceof Error ? err.message : "Proxy fetch failed", { status: 502 });
  }
}
