import type { Metadata, Viewport } from "next";
import { SettingsDialog } from "@/components/SettingsDialog";
import { Starfield } from "@/components/Starfield";
import "./globals.css";

export const metadata: Metadata = {
  title: "论文星图 PaperGalaxy",
  description: "AI 论文阅读器：双语对照翻译、论文脉络解读、可溯源问答",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "论文星图",
  },
  icons: {
    icon: "/icon.svg",
    apple: "/icon.svg",
  },
};

export const viewport: Viewport = {
  themeColor: "#07080c",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">
        <Starfield />
        <div className="relative z-10">{children}</div>
        <SettingsDialog />
      </body>
    </html>
  );
}
