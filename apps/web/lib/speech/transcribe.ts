"use client";

import { aiHeaders } from "@/stores/settings";

/**
 * 端侧 + 云端混合语音识别客户端（中国大陆网络直连可用）：
 * - 云端优先：将 16 kHz PCM 编码为极小 WAV，经同源 /api/stt 转发至已配置的 OpenAI 兼容语音接口
 * - 端侧兜底：单例 Whisper Web Worker，JS / WASM / 模型权重全部走同源代理，不依赖外网 CDN
 */

type Pending = {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let worker: Worker | null = null;
let seq = 0;
let ready = false;
const pending = new Map<number, Pending>();
const progressListeners = new Set<(p: number | null) => void>();

function resetWorker(reason: string) {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  }
  ready = false;
  progressListeners.forEach((fn) => fn(null));
  const err = new Error(reason);
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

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
    clearTimeout(p.timer);
    pending.delete(msg.id);
    if (msg.type === "result") p.resolve(msg.text);
    else if (msg.type === "cancelled") p.resolve("");
    else p.reject(new Error(msg.message || "语音识别失败"));
  };
  worker.onerror = (ev) => {
    resetWorker(ev.message || "语音识别引擎异常中断，请重试");
  };
  worker.onmessageerror = () => {
    resetWorker("语音识别数据传输异常，请重试");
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

/** 裁剪首尾静音并做 RMS 自动增益归一化（抗鼠标点击瞬态尖峰，提升轻声识别完整度） */
export function normalizePcm(pcm: Float32Array): Float32Array {
  if (pcm.length === 0) return new Float32Array(0);

  // 1. 按 20ms 帧（320 采样点）找到有效人声起止边界，前后各保留 250ms 缓冲
  const frameSize = 320;
  const padSamples = 4000;
  let firstActive = -1;
  let lastActive = -1;
  for (let start = 0; start < pcm.length; start += frameSize) {
    const end = Math.min(pcm.length, start + frameSize);
    let sq = 0;
    for (let i = start; i < end; i++) sq += pcm[i] * pcm[i];
    const frameRms = Math.sqrt(sq / (end - start));
    if (frameRms >= 0.0025) {
      if (firstActive === -1) firstActive = start;
      lastActive = end;
    }
  }

  const sliceStart = firstActive === -1 ? 0 : Math.max(0, firstActive - padSamples);
  const sliceEnd = lastActive === -1 ? pcm.length : Math.min(pcm.length, lastActive + padSamples);
  const trimmed = pcm.subarray(sliceStart, sliceEnd);

  // 2. 基于有效帧的 RMS 均值计算增益（不受单次鼠标点击尖峰干扰），并用软限幅防削波
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const v = trimmed[i];
    sumSq += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const out = new Float32Array(trimmed.length);
  if (peak < 0.002) return out;

  const rms = Math.sqrt(sumSq / trimmed.length);
  const gain = rms > 1e-4 ? Math.min(20, 0.12 / rms) : Math.min(20, 0.85 / peak);
  for (let i = 0; i < trimmed.length; i++) {
    out[i] = Math.tanh(trimmed[i] * gain);
  }
  return out;
}

/** 将 16 kHz 单声道 Float32Array 编码为 16-bit PCM WAV（5 秒约 160 KB） */
export function encodeWav16k(pcm: Float32Array, sampleRate = 16000): Blob {
  const numSamples = pcm.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** 优先尝试同源云端 /api/stt（硅基流动 SenseVoiceSmall / 智谱 / OpenAI / Groq 等） */
export async function transcribeCloudPcm16k(
  pcm: Float32Array,
): Promise<{ supported: boolean; text: string }> {
  const normalized = normalizePcm(pcm);
  if (normalized.length < 3200) return { supported: false, text: "" };
  const wav = encodeWav16k(normalized, 16000);
  const form = new FormData();
  form.append("file", wav, "speech.wav");

  try {
    const res = await fetch("/api/stt", {
      method: "POST",
      headers: aiHeaders(),
      body: form,
    });
    if (!res.ok) return { supported: false, text: "" };
    const data = (await res.json()) as { supported?: boolean; text?: string };
    if (!data.supported) return { supported: false, text: "" };
    return { supported: true, text: (data.text ?? "").trim() };
  } catch {
    return { supported: false, text: "" };
  }
}

/** 发送 16 kHz PCM 音频到 Whisper Worker 执行转写（带超时保护，永不无限转圈） */
export function transcribePcm16k(
  pcm: Float32Array,
  priority: "live" | "final" = "final",
): Promise<string> {
  const normalized = normalizePcm(pcm);
  const id = ++seq;
  const timeoutMs = ready ? 45_000 : 120_000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      if (priority === "final") {
        resetWorker("语音识别超时，已重置识别引擎，请重试");
      } else {
        reject(new Error("实时语音帧超时"));
      }
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    getWorker().postMessage(
      { type: "transcribe", id, audio: normalized, priority },
      [normalized.buffer],
    );
  });
}
