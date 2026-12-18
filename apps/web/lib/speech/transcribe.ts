"use client";

/**
 * 端侧实时语音识别客户端：
 * - 单例 Whisper Web Worker
 * - 抗混叠降采样至 16 kHz + 自动增益归一化（解决笔记本麦克风音量偏低导致识别残缺）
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

/** 盒式滤波平均降采样至 16 kHz（消除高频混叠失真） */
export function downsampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  const targetRate = 16000;
  if (fromRate === targetRate) return new Float32Array(input);
  const ratio = fromRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    if (end <= start) {
      out[i] = input[Math.min(start, input.length - 1)];
      continue;
    }
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / (end - start);
  }
  return out;
}

/** 自动峰值归一化（将偏轻的笔记本麦克风增益到 Whisper 最佳响度区间） */
export function normalizePcm(pcm: Float32Array): Float32Array {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  const out = new Float32Array(pcm.length);
  if (peak < 0.002) return out;
  const gain = Math.min(25, 0.85 / peak);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = Math.max(-1, Math.min(1, pcm[i] * gain));
  }
  return out;
}

/** 发送 16 kHz PCM 音频到 Whisper Worker 执行转写 */
export function transcribePcm16k(pcm: Float32Array): Promise<string> {
  const normalized = normalizePcm(pcm);
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ type: "transcribe", id, audio: normalized }, [normalized.buffer]);
  });
}
