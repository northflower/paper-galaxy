"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { onWhisperProgress, preloadWhisper, transcribeAudioBlob } from "@/lib/speech/transcribe";

const MAX_RECORD_MS = 30_000;

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return undefined;
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t));
}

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

/**
 * 通用端侧语音多模态 Hook（全浏览器/国内外通用，不依赖 Google 语音服务）：
 * - STT（语音输入）：MediaRecorder 录音 + 浏览器本地 Whisper（Transformers.js Web Worker）转写，音频不出本机
 * - TTS（语音播报）：浏览器原生 Web Speech Synthesis 朗读 AI 回答（自动清理 Markdown 与引用标记）
 */
export function useSpeech(onTranscript: (text: string) => void) {
  const [canListen, setCanListen] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [modelProgress, setModelProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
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
    errTimerRef.current = setTimeout(() => setError(null), 8000);
  }, []);

  const cleanupStream = useCallback(() => {
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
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
    const offProgress = onWhisperProgress((p) => setModelProgress(p));
    return () => {
      offProgress();
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.onstop = null;
        recorderRef.current.stop();
      }
      cleanupStream();
      if (errTimerRef.current) clearTimeout(errTimerRef.current);
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [cleanupStream]);

  const toggleListen = useCallback(
    async (currentInput = "") => {
      clearError();
      if (transcribing) return;

      // 正在录音 -> 停止录音并触发本地 Whisper 转写
      if (listening) {
        if (recorderRef.current && recorderRef.current.state !== "inactive") {
          recorderRef.current.stop();
        }
        setListening(false);
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        showError("当前环境不支持麦克风录音（请使用 HTTPS 或 localhost 访问）");
        return;
      }

      try {
        // 录音启动时同步在后台预热端侧 Whisper 模型
        preloadWhisper();
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        streamRef.current = stream;
        chunksRef.current = [];
        prefixRef.current = currentInput.trim();

        const mimeType = pickMimeType();
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        recorderRef.current = recorder;

        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
        };

        recorder.onstop = async () => {
          cleanupStream();
          const recorded = chunksRef.current;
          chunksRef.current = [];
          if (recorded.length === 0) return;

          const blob = new Blob(recorded, { type: recorder.mimeType || "audio/webm" });
          if (blob.size < 400) {
            showError("录音时间过短，请点击麦克风后说完再点击停止");
            return;
          }

          setTranscribing(true);
          try {
            const spoken = await transcribeAudioBlob(blob);
            if (!spoken) {
              showError("未能识别出文字，请靠近麦克风清晰说出问题后重试");
            } else {
              const prefix = prefixRef.current;
              cbRef.current(prefix ? `${prefix} ${spoken}` : spoken);
            }
          } catch (err) {
            showError(describeMicError(err));
          } finally {
            setTranscribing(false);
          }
        };

        recorder.start(250);
        setListening(true);
        maxTimerRef.current = setTimeout(() => {
          if (recorderRef.current && recorderRef.current.state !== "inactive") {
            recorderRef.current.stop();
            setListening(false);
          }
        }, MAX_RECORD_MS);
      } catch (err) {
        cleanupStream();
        setListening(false);
        showError(describeMicError(err));
      }
    },
    [listening, transcribing, clearError, showError, cleanupStream],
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
