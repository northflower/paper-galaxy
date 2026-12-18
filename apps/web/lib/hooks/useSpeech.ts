"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface SpeechRecognitionEventLike {
  results: {
    length: number;
    [index: number]: { isFinal: boolean; [alt: number]: { transcript: string } };
  };
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?: () => void;
}

type RecognitionCtor = new () => SpeechRecognitionLike;

function describeSpeechError(code?: string): string | null {
  if (!code || code === "aborted") return null;
  if (code === "network" || code === "service-not-allowed") {
    return "浏览器在线语音服务不可用（Edge/Chrome 内置识别依赖外部语音接口），可改用系统听写（Win+H）或手机键盘语音输入";
  }
  if (code === "not-allowed") {
    return "未获得麦克风权限，请在浏览器地址栏允许麦克风访问（需 HTTPS 或 localhost）";
  }
  if (code === "audio-capture") {
    return "未检测到可用麦克风设备，请检查系统录音设备设置";
  }
  if (code === "no-speech") {
    return "未检测到语音输入，请靠近麦克风重试";
  }
  return `语音识别失败（${code}），可改用系统听写（Win+H）或文字输入`;
}

/**
 * 浏览器原生 Web Speech API 语音多模态 Hook（零额外 API 费用）：
 * - STT（语音输入）：支持中英混合口述提问，保留已有前缀并自动回填输入框，异常时给出明确诊断提示
 * - TTS（语音播报）：朗读 AI 回答（自动清理 Markdown 与引用标记）
 */
export function useSpeech(onTranscript: (text: string) => void) {
  const [canListen, setCanListen] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const prefixRef = useRef("");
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

  useEffect(() => {
    const win = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
    setCanListen(!!(win.SpeechRecognition || win.webkitSpeechRecognition));
    setCanSpeak(typeof window.speechSynthesis !== "undefined");
    return () => {
      recRef.current?.abort?.();
      recRef.current?.stop();
      if (errTimerRef.current) clearTimeout(errTimerRef.current);
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const toggleListen = useCallback(
    (currentInput = "") => {
      clearError();
      if (listening) {
        recRef.current?.stop();
        setListening(false);
        return;
      }
      const win = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
      const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
      if (!Ctor) {
        showError("当前浏览器不支持 Web Speech 语音输入，可改用系统听写（Win+H）");
        return;
      }
      // 先中止残留实例，防止旧 onend 竞态覆盖新状态
      if (recRef.current) {
        try {
          recRef.current.abort?.();
        } catch {
          // ignore
        }
      }
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.continuous = false;
      rec.interimResults = true;
      prefixRef.current = currentInput.trim();

      rec.onresult = (e) => {
        let text = "";
        for (let i = 0; i < e.results.length; i++) text += e.results[i][0]?.transcript ?? "";
        const spoken = text.trim();
        if (!spoken) return;
        const prefix = prefixRef.current;
        cbRef.current(prefix ? `${prefix} ${spoken}` : spoken);
      };
      rec.onerror = (e) => {
        if (recRef.current === rec) setListening(false);
        const msg = describeSpeechError(e?.error);
        if (msg) showError(msg);
      };
      rec.onend = () => {
        if (recRef.current === rec) setListening(false);
      };
      recRef.current = rec;
      try {
        rec.start();
        setListening(true);
      } catch {
        setListening(false);
        showError("无法启动语音输入，请确认麦克风未被其他应用占用");
      }
    },
    [listening, clearError, showError],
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

  return { canListen, canSpeak, listening, error, clearError, speakingId, toggleListen, toggleSpeak };
}
