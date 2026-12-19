import { readLlmConfig } from "@/lib/ai/provider";

export const maxDuration = 60;

interface ResolvedConfig {
  baseURL: string;
  apiKey: string;
  explicitModel?: string;
  fallbackChatModel?: string;
}

function resolveConfig(req: Request): ResolvedConfig | null {
  const env = process.env;
  if (env.STT_API_KEY?.trim() && env.STT_BASE_URL?.trim()) {
    return {
      baseURL: env.STT_BASE_URL.trim().replace(/\/+$/, ""),
      apiKey: env.STT_API_KEY.trim(),
      explicitModel: env.STT_MODEL?.trim() || undefined,
    };
  }

  const user = readLlmConfig(req);
  const apiKey = user?.apiKey?.trim() || env.LLM_API_KEY?.trim();
  const baseURL = (user ? user.baseURL?.trim() : env.LLM_BASE_URL?.trim())?.replace(/\/+$/, "");
  if (!apiKey || !baseURL) return null;

  return {
    baseURL,
    apiKey,
    explicitModel: env.STT_MODEL?.trim() || undefined,
    fallbackChatModel: (user ? user.fastModel?.trim() || user.model?.trim() : env.LLM_FAST_MODEL?.trim() || env.LLM_MODEL?.trim()) || undefined,
  };
}

/** 阿里云百炼 DashScope 兼容接口：使用 qwen3-asr-flash（同一个 API Key，无需额外配置） */
async function transcribeDashScope(cfg: ResolvedConfig, wavBytes: Buffer): Promise<{ ok: boolean; text?: string; error?: string }> {
  const dataUri = `data:audio/wav;base64,${wavBytes.toString("base64")}`;
  const models = cfg.explicitModel ? [cfg.explicitModel] : ["qwen3-asr-flash", "qwen-omni-turbo"];

  let lastErr = "阿里云语音识别服务不可用";
  for (const model of models) {
    try {
      const res = await fetch(`${cfg.baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [
            {
              role: "user",
              content: [{ type: "input_audio", input_audio: { data: dataUri } }],
            },
          ],
          asr_options: {
            enable_itn: true,
            language: "zh",
          },
        }),
        signal: AbortSignal.timeout(25_000),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        lastErr = `语音模型 ${model} 请求失败 (${res.status})${body ? `：${body.slice(0, 120)}` : ""}`;
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
      };
      const rawContent = json.choices?.[0]?.message?.content;
      const text =
        typeof rawContent === "string"
          ? rawContent.trim()
          : Array.isArray(rawContent)
            ? rawContent.map((p) => p.text ?? "").join("").trim()
            : "";
      return { ok: true, text };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : "语音识别请求超时";
    }
  }
  return { ok: false, error: lastErr };
}

/** OpenAI 兼容 /audio/transcriptions（硅基流动 SenseVoiceSmall / 智谱 glm-asr / OpenAI / Groq / 中转站） */
async function transcribeOpenAiAudio(cfg: ResolvedConfig, file: Blob): Promise<{ ok: boolean; text?: string; error?: string }> {
  const host = cfg.baseURL.toLowerCase();
  const model =
    cfg.explicitModel ||
    (host.includes("siliconflow")
      ? "FunAudioLLM/SenseVoiceSmall"
      : host.includes("bigmodel.cn")
        ? "glm-asr"
        : host.includes("groq.com")
          ? "whisper-large-v3-turbo"
          : "whisper-1");

  const form = new FormData();
  form.append("file", file, "speech.wav");
  form.append("model", model);
  form.append("language", "zh");

  try {
    const res = await fetch(`${cfg.baseURL}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        ok: false,
        error: `当前模型服务不支持语音转写接口 (${res.status})${body ? `：${body.slice(0, 120)}` : ""}`,
      };
    }

    const ct = res.headers.get("content-type") || "";
    const text = ct.includes("application/json")
      ? String(((await res.json()) as { text?: string }).text ?? "").trim()
      : (await res.text()).trim();
    return { ok: true, text };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "语音识别请求超时" };
  }
}

/**
 * 云端语音转文字（直接复用已配置的 LLM_API_KEY / 网页模型设置 Key，无需下载端侧模型）：
 * - 阿里云百炼（dashscope.aliyuncs.com）：自动调用 qwen3-asr-flash
 * - 硅基流动 / 智谱 / OpenAI / Groq / 兼容中转站：自动调用 /audio/transcriptions
 */
export async function POST(req: Request) {
  const cfg = resolveConfig(req);
  if (!cfg) {
    return Response.json(
      { error: "未配置模型 Key：请先在右上角「模型设置」填写 API Key，或配置服务端 LLM_API_KEY" },
      { status: 503 },
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ error: "无效音频请求" }, { status: 400 });
  }

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size < 100 || file.size > 12 * 1024 * 1024) {
    return Response.json({ error: "录音过短或音频大小不合法" }, { status: 400 });
  }

  const host = cfg.baseURL.toLowerCase();
  if (host.includes("dashscope") || host.includes("aliyuncs.com")) {
    const wavBytes = Buffer.from(await file.arrayBuffer());
    const result = await transcribeDashScope(cfg, wavBytes);
    if (!result.ok) return Response.json({ error: result.error }, { status: 502 });
    return Response.json({ text: result.text ?? "" });
  }

  const result = await transcribeOpenAiAudio(cfg, file);
  if (!result.ok) {
    // 若中转站不支持 /audio/transcriptions，尝试按 DashScope/OpenAI input_audio 协议兜底一次
    if (host.includes("deepseek.com")) {
      return Response.json(
        { error: "DeepSeek 官方接口仅支持纯文本，不支持语音识别；可在「模型设置」改用阿里云百炼 / 硅基流动，或配置 STT_API_KEY" },
        { status: 501 },
      );
    }
    return Response.json({ error: result.error }, { status: 502 });
  }
  return Response.json({ text: result.text ?? "" });
}
