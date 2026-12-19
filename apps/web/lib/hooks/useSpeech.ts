"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { decodeAudioBlobTo16k, transcribeViaServer } from "@/lib/speech/transcribe";

const MAX_RECORD_MS = 28_000;
const LIVE_INTERVAL_MS = 2_000;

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

function measurePeak(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 4) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

function pickRecorderMime(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
}

/**
 * 语音多模态 Hook（直接复用已有 LLM_API_KEY 走云端 /api/stt，国内直连秒出字）：
 * - STT：MediaRecorder 录音 + 每 2 秒实时转写上屏 + 停止后精准补全整句
 * - TTS：Web Speech Synthesis 朗读 AI 回答
 */
export function useSpeech(onTranscript: (text: string) => void) {
  const [canListen, setCanListen] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const meterCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimeRef = useRef<string>("audio/webm");
  const liveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const liveAbortRef = useRef<AbortController | null>(null);
  const finalAbortRef = useRef<AbortController | null>(null);
  const liveInFlightRef = useRef(false);
  const lastLiveChunksRef = useRef(0);
  const sessionIdRef = useRef(0);
  const prefixRef = useRef("");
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
    errTimerRef.current = setTimeout(() => setError(null), 10_000);
  }, []);

  const cleanupMedia = useCallback(() => {
    if (liveTimerRef.current) {
      clearInterval(liveTimerRef.current);
      liveTimerRef.current = null;
    }
    if (liveAbortRef.current) {
      liveAbortRef.current.abort();
      liveAbortRef.current = null;
    }
    liveInFlightRef.current = false;
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    if (recorderRef.current) {
      const rec = recorderRef.current;
      recorderRef.current = null;
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
    }
    if (meterTimerRef.current) {
      clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    if (meterCtxRef.current) {
      void meterCtxRef.current.close().catch(() => undefined);
      meterCtxRef.current = null;
    }
    setLevel(0);
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  useEffect(() => {
    setCanListen(
      typeof navigator !== "undefined" &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof MediaRecorder !== "undefined",
    );
    setCanSpeak(typeof window !== "undefined" && typeof window.speechSynthesis !== "undefined");
    return () => {
      sessionIdRef.current += 1;
      cleanupMedia();
      finalAbortRef.current?.abort();
      if (errTimerRef.current) clearTimeout(errTimerRef.current);
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [cleanupMedia]);

  const runLivePass = useCallback(async (sid: number) => {
    if (liveInFlightRef.current || chunksRef.current.length === 0) return;
    if (chunksRef.current.length <= lastLiveChunksRef.current) return;
    const blob = new Blob(chunksRef.current, { type: mimeRef.current });
    if (blob.size < 2000) return;

    liveInFlightRef.current = true;
    lastLiveChunksRef.current = chunksRef.current.length;
    const ac = new AbortController();
    liveAbortRef.current = ac;
    try {
      const pcm = await decodeAudioBlobTo16k(blob);
      if (sid !== sessionIdRef.current || ac.signal.aborted) return;
      if (pcm.length < 6400 || measurePeak(pcm) < 0.002) return;
      const spoken = await transcribeViaServer(pcm, ac.signal);
      if (sid !== sessionIdRef.current || ac.signal.aborted || !spoken) return;
      const prefix = prefixRef.current;
      cbRef.current(prefix ? `${prefix} ${spoken}` : spoken);
    } catch {
      // 中间实时帧偶发解码或网络失败不打断录音，最终停止时做完整识别并给出明确提示
    } finally {
      if (liveAbortRef.current === ac) liveAbortRef.current = null;
      liveInFlightRef.current = false;
    }
  }, []);

  const processRecordedBlob = useCallback(
    async (sid: number, blob: Blob) => {
      if (sid !== sessionIdRef.current) return;
      if (blob.size < 1000) {
        showError("录音时间过短，请点击麦克风后清晰说话");
        return;
      }

      const ac = new AbortController();
      finalAbortRef.current = ac;
      setTranscribing(true);
      try {
        const pcm = await decodeAudioBlobTo16k(blob);
        if (sid !== sessionIdRef.current || ac.signal.aborted) return;

        if (pcm.length < 4800) {
          showError("录音时间过短，请点击麦克风后清晰说话");
          return;
        }
        if (measurePeak(pcm) < 0.002) {
          showError("未检测到有效声音，请确认麦克风未静音并靠近说话");
          return;
        }

        const spoken = await transcribeViaServer(pcm, ac.signal);
        if (sid !== sessionIdRef.current || ac.signal.aborted) return;

        if (!spoken) {
          showError("未能识别出文字，请靠近麦克风清晰说出问题后重试");
        } else {
          const prefix = prefixRef.current;
          cbRef.current(prefix ? `${prefix} ${spoken}` : spoken);
        }
      } catch (err) {
        if (sid === sessionIdRef.current && !ac.signal.aborted) showError(describeMicError(err));
      } finally {
        if (finalAbortRef.current === ac) finalAbortRef.current = null;
        if (sid === sessionIdRef.current) setTranscribing(false);
      }
    },
    [showError],
  );

  const stopRecording = useCallback(() => {
    if (liveTimerRef.current) {
      clearInterval(liveTimerRef.current);
      liveTimerRef.current = null;
    }
    if (liveAbortRef.current) {
      liveAbortRef.current.abort();
      liveAbortRef.current = null;
    }
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        cleanupMedia();
        setListening(false);
      }
    } else {
      cleanupMedia();
      setListening(false);
    }
  }, [cleanupMedia]);

  const toggleListen = useCallback(
    async (currentInput = "") => {
      clearError();
      if (transcribing) {
        sessionIdRef.current += 1;
        finalAbortRef.current?.abort();
        setTranscribing(false);
        return;
      }

      if (listening) {
        stopRecording();
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        showError("当前环境不支持麦克风录音（请使用 HTTPS 或 localhost 访问）");
        return;
      }

      const sid = ++sessionIdRef.current;
      prefixRef.current = currentInput.trim();

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: false,
            autoGainControl: true,
          },
        });
        if (sid !== sessionIdRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;
        // 只读电平监测，让用户直观看到当前系统麦克风是否正常收音
        try {
          const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
          const mCtx = new AudioCtx();
          const mSrc = mCtx.createMediaStreamSource(stream);
          const analyser = mCtx.createAnalyser();
          analyser.fftSize = 256;
          mSrc.connect(analyser);
          meterCtxRef.current = mCtx;
          const buf = new Uint8Array(analyser.fftSize);
          meterTimerRef.current = setInterval(() => {
            analyser.getByteTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i++) {
              const d = (buf[i] - 128) / 128;
              sum += d * d;
            }
            const rms = Math.sqrt(sum / buf.length);
            setLevel(Math.min(1, rms * 6));
          }, 80);
        } catch {
          // 电平监测失败不影响录音
        }
        chunksRef.current = [];
        lastLiveChunksRef.current = 0;
        const mimeType = pickRecorderMime();
        mimeRef.current = mimeType || "audio/webm";
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        recorderRef.current = recorder;

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
        };
        recorder.onerror = () => {
          if (sid !== sessionIdRef.current) return;
          cleanupMedia();
          setListening(false);
          showError("麦克风录音中断，请重试");
        };
        recorder.onstop = () => {
          const blob = new Blob(chunksRef.current, { type: mimeRef.current });
          chunksRef.current = [];
          cleanupMedia();
          setListening(false);
          if (sid === sessionIdRef.current) {
            void processRecordedBlob(sid, blob);
          }
        };

        recorder.start(250);
        setListening(true);
        liveTimerRef.current = setInterval(() => {
          void runLivePass(sid);
        }, LIVE_INTERVAL_MS);
        maxTimerRef.current = setTimeout(() => {
          if (sid === sessionIdRef.current) stopRecording();
        }, MAX_RECORD_MS);
      } catch (err) {
        cleanupMedia();
        setListening(false);
        showError(describeMicError(err));
      }
    },
    [listening, transcribing, clearError, showError, stopRecording, cleanupMedia, processRecordedBlob, runLivePass],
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
    level,
    modelProgress: null as number | null,
    error,
    clearError,
    speakingId,
    toggleListen,
    toggleSpeak,
  };
}
