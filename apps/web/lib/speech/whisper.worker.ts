/// <reference lib="webworker" />
/**
 * 端侧语音识别 Worker：在浏览器中运行量化版 Whisper（Xenova/whisper-tiny），
 * 录音与转写全程在用户本机完成，不依赖 Google/外网在线语音接口，
 * 在 Edge / Chrome / Safari / Firefox 及国内外网络环境下均可稳定使用。
 */

const WHISPER_TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.0";
const WHISPER_MODEL_ID = "Xenova/whisper-tiny";

type Transcriber = (
  audio: Float32Array,
  opts?: { language?: string; task?: string; chunk_length_s?: number; stride_length_s?: number },
) => Promise<{ text?: string }>;

let transcriberPromise: Promise<Transcriber> | null = null;

async function loadPipelineWithHost(
  pipeline: (...args: unknown[]) => Promise<unknown>,
  env: { allowLocalModels: boolean; localModelPath: string; remoteHost: string },
  host: string,
  progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => void,
) {
  env.remoteHost = host.endsWith("/") ? host : `${host}/`;
  return (await pipeline("automatic-speech-recognition", WHISPER_MODEL_ID, {
    dtype: "q8",
    progress_callback,
  })) as Transcriber;
}

function getTranscriber(hfHost?: string) {
  transcriberPromise ??= (async () => {
    const url = WHISPER_TRANSFORMERS_URL;
    const { pipeline, env } = await import(/* webpackIgnore: true */ url);
    env.allowLocalModels = true;
    env.localModelPath = `${self.location.origin}/models/`;

    const files = new Map<string, { loaded: number; total: number }>();
    const progress_callback = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== "progress" || !p.file || !p.total) return;
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total });
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) {
        loaded += f.loaded;
        total += f.total;
      }
      self.postMessage({ type: "progress", progress: Math.min(99, (loaded / total) * 100) });
    };

    // 优先使用配置的镜像源；中文环境默认优先国内可达的 hf-mirror，失败自动回退官方源
    const isZh = typeof self.navigator?.language === "string" && self.navigator.language.toLowerCase().startsWith("zh");
    const hosts = hfHost
      ? [hfHost, "https://hf-mirror.com/", "https://huggingface.co/"]
      : isZh
        ? ["https://hf-mirror.com/", "https://huggingface.co/"]
        : ["https://huggingface.co/", "https://hf-mirror.com/"];
    const uniqueHosts = [...new Set(hosts)];

    let lastErr: unknown = null;
    for (const host of uniqueHosts) {
      try {
        const pipe = await loadPipelineWithHost(pipeline, env, host, progress_callback);
        self.postMessage({ type: "ready" });
        return pipe;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("端侧语音模型加载失败");
  })();
  return transcriberPromise;
}

self.onmessage = async (
  e: MessageEvent<
    | { type: "preload"; hfHost?: string }
    | { type: "transcribe"; id: number; audio: Float32Array; hfHost?: string }
  >,
) => {
  const data = e.data;
  if (data.type === "preload") {
    try {
      await getTranscriber(data.hfHost);
    } catch {
      transcriberPromise = null;
    }
    return;
  }

  try {
    const transcriber = await getTranscriber(data.hfHost);
    const out = await transcriber(data.audio, {
      language: "chinese",
      task: "transcribe",
      chunk_length_s: 30,
      stride_length_s: 5,
    });
    const text = (out?.text ?? "")
      .replace(/\[[^\]]*\]/g, "")
      .replace(/\((?:音乐|掌声|笑声|空白|music|applause|blank_audio)\)/gi, "")
      .trim();
    self.postMessage({ type: "result", id: data.id, text });
  } catch (err) {
    transcriberPromise = null;
    self.postMessage({
      type: "error",
      id: data.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

export {};
