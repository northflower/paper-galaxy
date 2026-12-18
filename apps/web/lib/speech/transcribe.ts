"use client";

/**
 * 端侧实时语音识别客户端：
 * - 单例 Whisper Web Worker
 * - 直接接收 16 kHz 单声道 Float32Array 实时滑窗转写（一边说话一边出字）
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
    if (msg.type === "load-error") {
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

export function isWhisperReady() {
  return ready;
}

export function onWhisperProgress(fn: (p: number | null) => void) {
  progressListeners.add(fn);
  return () => {
    progressListeners.delete(fn);
  };
}

/** 录音开始时后台预热端侧 Whisper 模型 */
export function preloadWhisper() {
  if (ready) return;
  getWorker().postMessage({ type: "preload" });
}

/** 将任意采样率的单声道 Float32Array 线性重采样为 16 kHz */
export function downsampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  const targetRate = 16000;
  if (fromRate === targetRate) return new Float32Array(input);
  const ratio = fromRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = idx - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

/** 发送 16 kHz PCM 音频到 Whisper Worker 执行转写 */
export function transcribePcm16k(pcm: Float32Array): Promise<string> {
  const copy = new Float32Array(pcm);
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ type: "transcribe", id, audio: copy }, [copy.buffer]);
  });
}
