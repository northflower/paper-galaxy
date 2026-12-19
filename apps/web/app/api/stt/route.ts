import { readLlmConfig } from "@/lib/ai/provider";

export const maxDuration = 60;

function pickSttModel(baseURL: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const host = baseURL.toLowerCase();
  if (host.includes("siliconflow")) return "FunAudioLLM/SenseVoiceSmall";
  if (host.includes("bigmodel.cn")) return "glm-asr";
  if (host.includes("groq.com")) return "whisper-large-v3-turbo";
  return "whisper-1";
}

function resolveSttEndpoint(req: Request): { url: string; apiKey: string; model: string } | null {
  const env = process.env;
  if (env.STT_API_KEY?.trim() && env.STT_BASE_URL?.trim()) {
    const base = env.STT_BASE_URL.trim().replace(/\/+$/, "");
    return {
      url: `${base}/audio/transcriptions`,
      apiKey: env.STT_API_KEY.trim(),
      model: pickSttModel(base, env.STT_MODEL),
    };
  }

  const user = readLlmConfig(req);
  const apiKey = user?.apiKey?.trim() || env.LLM_API_KEY?.trim();
  const baseURL = (user ? user.baseURL?.trim() : env.LLM_BASE_URL?.trim())?.replace(/\/+$/, "");
  if (!apiKey || !baseURL) return null;

  // 已知纯文本厂商不提供 /audio/transcriptions，直接跳过避免浪费往返
  const lower = baseURL.toLowerCase();
  if (lower.includes("deepseek.com") || lower.includes("moonshot.cn") || lower.includes("minimax")) {
    return null;
  }

  return {
    url: `${baseURL}/audio/transcriptions`,
    apiKey,
    model: pickSttModel(baseURL, env.STT_MODEL),
  };
}

/**
 * 云端语音转文字（OpenAI 兼容 /audio/transcriptions，支持硅基流动 SenseVoiceSmall / 智谱 / OpenAI / Groq 等）：
 * - 国内网络直连本站，仅上传几十 KB 音频，秒级出字、中文准确率高；
 * - 若当前模型服务不支持音频转写，返回 { supported: false }，前端无缝回退至端侧同源 Whisper。
 */
export async function POST(req: Request) {
  const endpoint = resolveSttEndpoint(req);
  if (!endpoint) {
    return Response.json({ supported: false });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ error: "无效音频请求" }, { status: 400 });
  }

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size < 100 || file.size > 12 * 1024 * 1024) {
    return Response.json({ error: "音频大小不合法" }, { status: 400 });
  }

  const upstreamForm = new FormData();
  upstreamForm.append("file", file, "speech.wav");
  upstreamForm.append("model", endpoint.model);
  upstreamForm.append("language", "zh");

  try {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.apiKey}` },
      body: upstreamForm,
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      // 400/404/405/501 等通常说明该服务商未开通音频转写接口，降级到端侧识别
      return Response.json({ supported: false, status: res.status });
    }

    const ct = res.headers.get("content-type") || "";
    const text = ct.includes("application/json")
      ? String(((await res.json()) as { text?: string }).text ?? "").trim()
      : (await res.text()).trim();
    return Response.json({ supported: true, text });
  } catch {
    return Response.json({ supported: false });
  }
}
