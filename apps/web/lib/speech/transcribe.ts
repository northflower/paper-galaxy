"use client";

import { aiHeaders } from "@/stores/settings";

/**
 * 端侧 + 云端混合语音识别客户端（遵循 HuggingFace whisper-web 开源音频管线）：
 * - 录音：使用浏览器原生 MediaRecorder，避免 ScriptProcessorNode 掉帧与 GC 中断
 * - 解码重采样：使用原生 C++ AudioContext({ sampleRate: 16000 }).decodeAudioData()，零混叠、零非线性失真
 * - 识别：优先走同源云端 /api/stt，未配置则无缝回退 100% 同源端侧 Whisper-base（fp16/fp32 encoder + q8 decoder）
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

/** 录音开始时后台预热端侧 Whisper-base 模型 */
export function preloadWhisper() {
  if (ready) return;
  getWorker().postMessage({ type: "preload" });
}

/**
 * 使用浏览器原生 C++ AudioContext(16kHz).decodeAudioData() 解码并重采样录音 Blob
 *（与 HuggingFace 官方 whisper-web 完全一致，无非线性失真、无混叠杂音）
 */
export async function decodeAudioBlobTo16k(blob: Blob): Promise<Float32Array> {
  const arrayBuffer = await blob.arrayBuffer();
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx({ sampleRate: 16000 });
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    let audio: Float32Array;
    if (decoded.numberOfChannels === 2) {
      const SCALING_FACTOR = Math.sqrt(2);
      const left = decoded.getChannelData(0);
      const right = decoded.getChannelData(1);
      audio = new Float32Array(left.length);
      for (let i = 0; i < left.length; i++) {
        audio[i] = (SCALING_FACTOR * (left[i] + right[i])) / 2;
      }
    } else {
      audio = new Float32Array(decoded.getChannelData(0));
    }

    // 仅在整体音量偏轻时做温和的线性峰值缩放（绝不做 tanh 非线性失真，避免底噪被听成音乐）
    let peak = 0;
    for (let i = 0; i < audio.length; i++) {
      const a = Math.abs(audio[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.002 && peak < 0.25) {
      const gain = Math.min(4, 0.7 / peak);
      for (let i = 0; i < audio.length; i++) {
        audio[i] *= gain;
      }
    }
    return audio;
  } finally {
    void ctx.close().catch(() => undefined);
  }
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
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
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
  if (pcm.length < 3200) return { supported: false, text: "" };
  const wav = encodeWav16k(pcm, 16000);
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

/** 发送干净的 16 kHz PCM 音频到 Whisper-base Worker 执行转写（带超时保护） */
export function transcribePcm16k(
  pcm: Float32Array,
  priority: "live" | "final" = "final",
): Promise<string> {
  const copy = new Float32Array(pcm);
  const id = ++seq;
  const timeoutMs = ready ? 60_000 : 180_000;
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
      { type: "transcribe", id, audio: copy, priority },
      [copy.buffer],
    );
  });
}
