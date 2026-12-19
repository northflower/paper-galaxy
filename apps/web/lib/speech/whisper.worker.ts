/// <reference lib="webworker" />
/**
 * 端侧实时语音识别 Worker：运行量化版 Whisper（Xenova/whisper-tiny）。
 * 优先通过同源安全代理 /api/hf-model/ 加载权重（国内外网络零阻断、零 CORS 报错），
 * 首次加载后由浏览器 Cache API 持久化缓存，后续实时流式转写秒级出字。
 */

const WHISPER_MODEL_ID = "onnx-community/whisper-base";

type Transcriber = (
  audio: Float32Array,
  opts?: {
    language?: string;
    task?: string;
    return_timestamps?: boolean;
    condition_on_previous_text?: boolean;
  },
) => Promise<{ text?: string }>;

let transcriberPromise: Promise<Transcriber> | null = null;

async function hasWebGpu(): Promise<boolean> {
  try {
    const gpu = (self.navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown> } })?.gpu;
    return !!(gpu?.requestAdapter && (await gpu.requestAdapter()));
  } catch {
    return false;
  }
}

function getTranscriber() {
  transcriberPromise ??= (async () => {
    const assetBase = `${self.location.origin}/api/stt-asset/`;
    // 必须使用自包含的 transformers.min.js（transformers.web.min.js 含未打包的 onnxruntime-common 裸导入，Worker 中会报错）
    const { pipeline, env } = await import(/* webpackIgnore: true */ `${assetBase}transformers.min.js`);

    if (env?.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = assetBase;
      env.backends.onnx.wasm.numThreads = 1;
      env.backends.onnx.wasm.proxy = false;
    }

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

    const loadModel = async (localOnly: boolean) => {
      // 按 HuggingFace whisper-web 官方最佳实践：encoder 保持 fp16/fp32（绝不量化为 q8），仅 decoder 用 q8
      if (await hasWebGpu()) {
        try {
          return (await pipeline("automatic-speech-recognition", WHISPER_MODEL_ID, {
            device: "webgpu",
            dtype: {
              encoder_model: "fp16",
              decoder_model_merged: "q8",
            },
            ...(localOnly ? { local_files_only: true } : {}),
            progress_callback,
          })) as Transcriber;
        } catch {
          // WebGPU 不可用时自动降级 WASM
        }
      }
      return (await pipeline("automatic-speech-recognition", WHISPER_MODEL_ID, {
        device: "wasm",
        dtype: {
          encoder_model: "fp32",
          decoder_model_merged: "q8",
        },
        ...(localOnly ? { local_files_only: true } : {}),
        progress_callback,
      })) as Transcriber;
    };

    // 优先走同源代理 /api/hf-model/（国内外均直达、无 CORS/308 跳转问题）
    env.allowLocalModels = true;
    env.localModelPath = `${self.location.origin}/api/hf-model/`;
    env.allowRemoteModels = false;

    try {
      const pipe = await loadModel(true);
      self.postMessage({ type: "ready" });
      return pipe;
    } catch {
      // 同源代理失败时回退国内可访问的 hf-mirror.com
      env.allowRemoteModels = true;
      env.remoteHost = "https://hf-mirror.com/";
      const pipe = await loadModel(false);
      self.postMessage({ type: "ready" });
      return pipe;
    }
  })();
  return transcriberPromise;
}

type TranscribeJob = {
  id: number;
  audio: Float32Array;
  priority: "live" | "final";
};

let running = false;
let queuedJob: TranscribeJob | null = null;

async function drainQueue() {
  if (running) return;
  running = true;
  try {
    while (queuedJob) {
      const job = queuedJob;
      queuedJob = null;

      let transcriber: Transcriber;
      try {
        transcriber = await getTranscriber();
      } catch (err) {
        transcriberPromise = null;
        self.postMessage({
          type: "error",
          id: job.id,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      try {
        // 30 秒以内短句直接整段推理（串行执行，避免 ONNX Runtime WASM 并发冲突/卡死）
        const out = await transcriber(job.audio, {
          language: "zh",
          task: "transcribe",
          condition_on_previous_text: false,
        });
        const text = (out?.text ?? "")
          .replace(/\[[^\]]*\]/g, "")
          .replace(/[（(](?:音乐|音樂|掌声|掌聲|笑声|笑聲|空白|字幕[^)）]*|music|applause|blank_audio)[)）]/gi, "")
          .trim();
        self.postMessage({ type: "result", id: job.id, text });
      } catch (err) {
        self.postMessage({
          type: "error",
          id: job.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    running = false;
  }
}

self.onmessage = async (
  e: MessageEvent<
    | { type: "preload" }
    | { type: "transcribe"; id: number; audio: Float32Array; priority?: "live" | "final" }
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

  const nextJob: TranscribeJob = {
    id: data.id,
    audio: data.audio,
    priority: data.priority ?? "final",
  };

  // 若队列中已有尚未开始的旧任务：新任务优先覆盖旧的 live 任务，避免堆积拖慢最终识别
  if (queuedJob) {
    if (queuedJob.priority === "final" && nextJob.priority === "live") {
      self.postMessage({ type: "cancelled", id: nextJob.id });
      return;
    }
    self.postMessage({ type: "cancelled", id: queuedJob.id });
  }
  queuedJob = nextJob;
  void drainQueue();
};

export {};
