/// <reference lib="webworker" />
/**
 * 端侧实时语音识别 Worker：运行量化版 Whisper（Xenova/whisper-tiny）。
 * 优先通过同源安全代理 /api/hf-model/ 加载权重（国内外网络零阻断、零 CORS 报错），
 * 首次加载后由浏览器 Cache API 持久化缓存，后续实时流式转写秒级出字。
 */

const WHISPER_TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.0";
const WHISPER_MODEL_ID = "Xenova/whisper-tiny";

type Transcriber = (
  audio: Float32Array,
  opts?: { language?: string; task?: string; chunk_length_s?: number; stride_length_s?: number },
) => Promise<{ text?: string }>;

let transcriberPromise: Promise<Transcriber> | null = null;

function getTranscriber() {
  transcriberPromise ??= (async () => {
    const url = WHISPER_TRANSFORMERS_URL;
    const { pipeline, env } = await import(/* webpackIgnore: true */ url);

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

    // 优先走同源代理 /api/hf-model/（国内外均直达、无 CORS/308 跳转问题）
    env.allowLocalModels = true;
    env.localModelPath = `${self.location.origin}/api/hf-model/`;
    env.allowRemoteModels = false;

    try {
      const pipe = (await pipeline("automatic-speech-recognition", WHISPER_MODEL_ID, {
        device: "wasm",
        dtype: {
          encoder_model: "q8",
          decoder_model_merged: "q8",
        },
        local_files_only: true,
        progress_callback,
      })) as Transcriber;
      self.postMessage({ type: "ready" });
      return pipe;
    } catch {
      // 同源代理不可用时回退 HuggingFace 直连
      env.allowRemoteModels = true;
      env.remoteHost = "https://huggingface.co/";
      const pipe = (await pipeline("automatic-speech-recognition", WHISPER_MODEL_ID, {
        device: "wasm",
        dtype: {
          encoder_model: "q8",
          decoder_model_merged: "q8",
        },
        progress_callback,
      })) as Transcriber;
      self.postMessage({ type: "ready" });
      return pipe;
    }
  })();
  return transcriberPromise;
}

self.onmessage = async (
  e: MessageEvent<
    | { type: "preload" }
    | { type: "transcribe"; id: number; audio: Float32Array }
  >,
) => {
  const data = e.data;
  if (data.type === "preload") {
    try {
      await getTranscriber();
    } catch (err) {
      transcriberPromise = null;
      self.postMessage({
        type: "load-error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  try {
    const transcriber = await getTranscriber();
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
