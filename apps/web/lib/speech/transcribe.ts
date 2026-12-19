"use client";

import { aiHeaders } from "@/stores/settings";

/**
 * 云端语音转文字客户端（直接复用已有 LLM_API_KEY，零端侧模型下载）：
 * - 使用浏览器原生 AudioContext(16kHz).decodeAudioData() 无损重采样为 16 kHz 单声道 PCM
 * - 编码为紧凑 16-bit WAV（5 秒约 160 KB），经同源 /api/stt 转发至云端语音模型（如阿里云百炼 qwen3-asr-flash）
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

    // 按 98% 分位做线性增益（忽略鼠标点击瞬态尖峰，且绝不做 tanh 非线性失真）
    const sampleStep = Math.max(1, Math.floor(audio.length / 4000));
    const mags: number[] = [];
    for (let i = 0; i < audio.length; i += sampleStep) {
      mags.push(Math.abs(audio[i]));
    }
    mags.sort((a, b) => a - b);
    const p98 = mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.98))] ?? 0;
    if (p98 > 0.001 && p98 < 0.35) {
      const gain = Math.min(12, 0.55 / p98);
      for (let i = 0; i < audio.length; i++) {
        const v = audio[i] * gain;
        audio[i] = v > 0.98 ? 0.98 : v < -0.98 ? -0.98 : v;
      }
    }
    return audio;
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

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

export async function transcribeViaServer(pcm: Float32Array, signal?: AbortSignal): Promise<string> {
  const wav = encodeWav16k(pcm, 16000);
  const form = new FormData();
  form.append("file", wav, "speech.wav");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const res = await fetch("/api/stt", {
      method: "POST",
      headers: aiHeaders(),
      body: form,
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
    if (!res.ok) {
      throw new Error(data.error || `语音识别失败 (${res.status})`);
    }
    return (data.text ?? "").trim();
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      if (signal?.aborted) return "";
      throw new Error("语音识别请求超时，请重试");
    }
    throw err instanceof Error ? err : new Error("语音识别失败，请重试");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
