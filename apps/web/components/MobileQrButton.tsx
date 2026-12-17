"use client";

import { Check, Copy, QrCode, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";

const DEMO_URL = "https://paper-galaxy.onrender.com/";

export function MobileQrButton({ compact = false, className }: { compact?: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(DEMO_URL);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in insecure context
    }
  };

  return (
    <div ref={containerRef} className={clsx("relative hidden sm:inline-flex", className)}>
      <button
        type="button"
        aria-label={open ? "收起手机端二维码" : "展开手机端二维码"}
        aria-expanded={open}
        title="手机扫码体验（支持移动端流式双语与 PWA）"
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "inline-flex items-center gap-1.5 rounded-lg transition",
          compact ? "p-2 text-muted hover:bg-white/5 hover:text-fg" : "border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-muted hover:border-white/20 hover:bg-white/[0.08] hover:text-fg",
          open && "bg-white/[0.1] text-fg",
        )}
      >
        <QrCode className="h-4 w-4" />
        {!compact && <span>手机扫码</span>}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="手机端访问二维码"
          className="glass absolute right-0 top-full z-50 mt-2 w-60 rounded-xl border border-white/15 p-4 shadow-2xl"
        >
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
              <Smartphone className="h-3.5 w-3.5 text-accent" />
              <span>手机扫码体验</span>
            </div>
            <button
              type="button"
              aria-label="关闭二维码"
              onClick={() => setOpen(false)}
              className="rounded-md p-1 text-faint transition hover:bg-white/10 hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mx-auto flex w-fit items-center justify-center rounded-lg bg-white p-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/qr-online.png"
              alt="论文星图在线演示二维码"
              width={160}
              height={160}
              className="h-40 w-40 select-none"
            />
          </div>

          <p className="mt-3 text-center text-[11px] leading-relaxed text-muted">
            微信或浏览器扫码直达，支持移动端流式双语精读与 PWA 添加到主屏幕
          </p>

          <button
            type="button"
            onClick={copyLink}
            className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] py-1.5 text-[11px] text-muted transition hover:bg-white/[0.08] hover:text-fg"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-400" />
                <span>已复制网址</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>复制演示网址</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
