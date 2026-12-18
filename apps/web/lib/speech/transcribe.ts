"use client";

/**
 * 主线程端侧语音转写客户端：
 * - 单例 Whisper Web Worker
 * - 将任意浏览器录制格式（webm/mp4/ogg）通过 Web Audio API 重采样为 16 kHz 单声道 Float32Array
 */

type Pending = { resolve: (text: string) => void; reject: (err: Error) => void };

let worker: Worker | null = null;
let seq = 0;
let ready = false;
const pending = new Map<number, Pending>();
const progressListeners = new Set<(p: number | null) => void>();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./whisper.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === "progress") {
      progressListeners.forEach((fn) => fn(msg.progress));
      return;
    }
    if (msg.type === "ready") {
      ready = true;
      progressListeners.forEach((fn) => fn(null));
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.type === "result") p.resolve(msg.text);
    else p.reject(new Error(msg.message || "语音识别失败"));
  };
  return worker;
}

export function onWhisperProgress(fn: (p: number | null) => void) {
  progressListeners.add(fn);
  return () => {
    progressListeners.delete(fn);
  };
}

/** 录音开始时在后台预热模型，缩短停止录音后的等待时间 */
export function preloadWhisper() {
  if (ready) return;
  getWorker().postMessage({ type: "preload", hfHost: process.env.NEXT_PUBLIC_HF_ENDPOINT });
}

/** 将录音 Blob 解码并重采样为 16 kHz 单声道 PCM */
async function decodeTo16kMono(blob: Blob): Promise<Float32Array> {
  const buf = await blob.arrayBuffer();
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(buf.slice(0));
    const targetRate = 16000;
    const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineAudioContext(1, frameCount, targetRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return new Float32Array(rendered.getChannelData(0));
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

export async function transcribeAudioBlob(blob: Blob): Promise<string> {
  const pcm = await decodeTo16kMono(blob);
  // 检测静音，避免空录音产生无意义转写
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 4) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  if (peak < 0.004) {
    throw new Error("未检测到有效声音，请确认麦克风未静音并靠近说话");
  }

  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage(
      { type: "transcribe", id, audio: pcm, hfHost: process.env.NEXT_PUBLIC_HF_ENDPOINT },
      [pcm.buffer],
    );
  });
}
