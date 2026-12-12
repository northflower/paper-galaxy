"use client";

import { AlertTriangle, RotateCw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  label?: string;
}

interface State {
  error: Error | null;
}

/**
 * React 错误边界：隔离 WebGL、PDF 渲染与 AI 面板等局部异常，
 * 避免单个模块出错导致整页白屏，提供优雅降级与一键恢复。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[ErrorBoundary:${this.props.label ?? "app"}]`, error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div className="panel m-4 flex flex-col items-center justify-center gap-3 rounded-2xl p-8 text-center">
        <AlertTriangle className="h-6 w-6 text-amber-300" />
        <div className="text-sm font-medium text-fg">{this.props.label ?? "页面模块"}加载出现异常</div>
        <p className="max-w-md text-xs text-muted">{this.state.error.message || "发生了未预期的渲染错误"}</p>
        <button
          onClick={() => this.setState({ error: null })}
          className="btn-ghost flex items-center gap-1.5 px-3.5 py-1.5 text-xs text-fg"
        >
          <RotateCw className="h-3.5 w-3.5" /> 重新加载
        </button>
      </div>
    );
  }
}
