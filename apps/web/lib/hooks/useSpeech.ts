"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  downsampleTo16k,
  isWhisperReady,
  onWhisperProgress,
  preloadWhisper,
  transcribeCloudPcm16k,
  transcribePcm16k,
} from "@/lib/speech/transcribe";

const MAX_RECORD_MS = 28_000;
const LIVE_INTERVAL_MS = 1400;
const MAX_WINDOW_SAMPLES = 16000 * 28;

function describeMicError(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "未获得麦克风权限，请在浏览器地址栏允许麦克风访问（需 HTTPS 或 localhost）";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "未检测到可用麦克风设备，请检查系统录音设置";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "麦克风被其他应用占用，请关闭占用程序后重试";
  }
  if (err instanceof Error && err.message) return err.message;
  return "语音输入启动失败，请检查麦克风权限后重试";
}

function concatPcm(chunks: Float32Array[], maxSamples: number): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const take = Math.min(total, maxSamples);
  const out = new Float32Array(take);
  let skip = total - take;
  let offset = 0;
  for (const c of chunks) {
    if (skip >= c.length) {
      skip -= c.length;
      continue;
    }
    const slice = skip > 0 ? c.subarray(skip) : c;
    skip = 0;
    out.set(slice, offset);
    offset += slice.length;
  }
  return out;
}

function measurePeak(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 4) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

/**
 * 实时端侧语音多模态 Hook（全浏览器/国内外通用，不依赖 Google 语音服务）：
 * - STT（实时语音转文字）：强引用 Web Audio 管线防 GC 中断 + 抗混叠 16 kHz 重采样 + 自动增益归一化 + 端侧 Whisper 实时出字
 * - TTS（语音播报）：Web Speech Synthesis 朗读 AI 回答
 */
export function useSpeech(onTranscript: (text: string) => void) {
  const [canListen, setCanListen] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [modelProgress, setModelProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);

  // 所有 Web Audio 节点必须强引用保存在 ref 中，防止 Chromium GC 在录音 1 秒后回收节点导致中断
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const cloudSupportedRef = useRef<boolean | null>(null);

  const pcmChunksRef = useRef<Float32Array[]>([]);
  const totalSamplesRef = useRef(0);
  const lastSentSamplesRef = useRef(0);
  const inFlightRef = useRef(false);
  const liveAllowedRef = useRef(false);
  const sessionIdRef = useRef(0);
  const prefixRef = useRef("");
  const liveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cbRef = useRef(onTranscript);
  cbRef.current = onTranscript;

  const clearError = useCallback(() => {
    setError(null);
    if (errTimerRef.current) {
      clearTimeout(errTimerRef.current);
      errTimerRef.current = null;
    }
  }, []);

  const showError = useCallback((msg: string) => {
    setError(msg);
    if (errTimerRef.current) clearTimeout(errTimerRef.current);
    errTimerRef.current = setTimeout(() => setError(null), 8000);
  }, []);

  const stopAudioCapture = useCallback(() => {
    if (liveTimerRef.current) {
      clearInterval(liveTimerRef.current);
      liveTimerRef.current = null;
    }
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceRef.current = null;
    }
    if (gainRef.current) {
      try {
        gainRef.current.disconnect();
      } catch {
        // ignore
      }
      gainRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  useEffect(() => {
    setCanListen(typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia);
    setCanSpeak(typeof window !== "undefined" && typeof window.speechSynthesis !== "undefined");
    const offProgress = onWhisperProgress((p) => setModelProgress(p));
    return () => {
      offProgress();
      sessionIdRef.current += 1;
      stopAudioCapture();
      if (errTimerRef.current) clearTimeout(errTimerRef.current);
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [stopAudioCapture]);

  const runLivePass = useCallback(async (sid: number) => {
    if (!liveAllowedRef.current || inFlightRef.current || !isWhisperReady()) return;
    if (totalSamplesRef.current - lastSentSamplesRef.current < 8000) return;
    const pcm = concatPcm(pcmChunksRef.current, MAX_WINDOW_SAMPLES);
    if (pcm.length < 8000 || measurePeak(pcm) < 0.002) return;

    inFlightRef.current = true;
    lastSentSamplesRef.current = totalSamplesRef.current;
    try {
      const spoken = await transcribePcm16k(pcm, "live");
      if (!liveAllowedRef.current || sid !== sessionIdRef.current || !spoken) return;
      const prefix = prefixRef.current;
      cbRef.current(prefix ? `${prefix} ${spoken}` : spoken);
    } catch {
      // 中间帧错误不中断录音
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  const finishRecording = useCallback(
    async (sid: number) => {
      liveAllowedRef.current = false;
      stopAudioCapture();
      setListening(false);
      const pcm = concatPcm(pcmChunksRef.current, MAX_WINDOW_SAMPLES);
      pcmChunksRef.current = [];
      totalSamplesRef.current = 0;
      lastSentSamplesRef.current = 0;

      if (pcm.length < 4800) {
        showError("录音时间过短，请点击麦克风后说话");
        return;
      }
      if (measurePeak(pcm) < 0.002) {
        showError("未检测到有效声音，请确认麦克风未静音并靠近说话");
        return;
      }

      setTranscribing(true);
      try {
        let spoken = "";
        // 第一优先：走同源云端 /api/stt（硅基流动 / 智谱 / OpenAI / Groq 等，国内直连、秒级准确出字）
        const cloud = cloudSupportedRef.current === false ? { supported: false, text: "" } : await transcribeCloudPcm16k(pcm);
        if (sid !== sessionIdRef.current) return;
        cloudSupportedRef.current = cloud.supported;
        if (cloud.supported) {
          spoken = cloud.text;
        } else {
          // 第二兜底：100% 同源端侧 Whisper（JS / WASM / 模型全走同源代理，不依赖外网 CDN）
          spoken = await transcribePcm16k(pcm, "final");
          if (sid !== sessionIdRef.current) return;
        }
        if (!spoken) {
          showError("未能识别出文字，请靠近麦克风清晰说出问题后重试");
        } else {
          const prefix = prefixRef.current;
          cbRef.current(prefix ? `${prefix} ${spoken}` : spoken);
        }
      } catch (err) {
        if (sid === sessionIdRef.current) showError(describeMicError(err));
      } finally {
        if (sid === sessionIdRef.current) setTranscribing(false);
      }
    },
    [stopAudioCapture, showError],
  );

  const toggleListen = useCallback(
    async (currentInput = "") => {
      clearError();
      if (transcribing) {
        sessionIdRef.current += 1;
        setTranscribing(false);
        return;
      }

      if (listening) {
        const sid = sessionIdRef.current;
        await finishRecording(sid);
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        showError("当前环境不支持麦克风录音（请使用 HTTPS 或 localhost 访问）");
        return;
      }

      const sid = ++sessionIdRef.current;
      try {
        if (cloudSupportedRef.current !== true) preloadWhisper();
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (sid !== sessionIdRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        pcmChunksRef.current = [];
        totalSamplesRef.current = 0;
        lastSentSamplesRef.current = 0;
        inFlightRef.current = false;
        prefixRef.current = currentInput.trim();

        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        if (ctx.state === "suspended") await ctx.resume();
        audioCtxRef.current = ctx;

        const source = ctx.createMediaStreamSource(stream);
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0;

        sourceRef.current = source;
        processorRef.current = processor;
        gainRef.current = silentGain;

        processor.onaudioprocess = (ev) => {
          const raw = ev.inputBuffer.getChannelData(0);
          const pcm16 = downsampleTo16k(raw, ctx.sampleRate);
          pcmChunksRef.current.push(pcm16);
          totalSamplesRef.current += pcm16.length;
        };

        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(ctx.destination);

        setListening(true);
        liveAllowedRef.current = true;
        liveTimerRef.current = setInterval(() => {
          void runLivePass(sid);
        }, LIVE_INTERVAL_MS);

        maxTimerRef.current = setTimeout(() => {
          if (sid === sessionIdRef.current) {
            void finishRecording(sid);
          }
        }, MAX_RECORD_MS);
      } catch (err) {
        stopAudioCapture();
        setListening(false);
        showError(describeMicError(err));
      }
    },
    [listening, transcribing, clearError, showError, runLivePass, finishRecording, stopAudioCapture],
  );

  const toggleSpeak = useCallback(
    (id: string, rawText: string) => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
      if (speakingId === id) {
        window.speechSynthesis.cancel();
        setSpeakingId(null);
        return;
      }
      window.speechSynthesis.cancel();
      const plain = rawText
        .replace(/\[\[\s*c\d+(?:\s*[,，]\s*c\d+)*\s*\]\]/g, "")
        .replace(/[#*`>_~]/g, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      if (!plain) return;
      const utter = new SpeechSynthesisUtterance(plain);
      utter.lang = /[\u4e00-\u9fa5]/.test(plain) ? "zh-CN" : "en-US";
      utter.rate = 1.05;
      utter.onend = () => setSpeakingId(null);
      utter.onerror = () => setSpeakingId(null);
      setSpeakingId(id);
      window.speechSynthesis.speak(utter);
    },
    [speakingId],
  );

  return {
    canListen,
    canSpeak,
    listening,
    transcribing,
    modelProgress,
    error,
    clearError,
    speakingId,
    toggleListen,
    toggleSpeak,
  };
}
