import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { jsonSchema, stepCountIs, streamText, tool, type ToolSet } from "ai";
import { z } from "zod";
import { errorResponse, getModel, readLlmConfig, MissingKeyError } from "@/lib/ai/provider";
import { AGENT_SYSTEM } from "@/lib/ai/prompts";
import { checkUserInput, clip } from "@/lib/ai/safety";
import type { ScholarPaperNode } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 120;

// scholar-mcp 服务器入口；部署时可用环境变量指向其他位置
const SERVER_PATH = process.env.SCHOLAR_MCP_PATH ?? path.resolve(process.cwd(), "../../packages/scholar-mcp/dist/cli.js");

const GOALS = {
  background: "找出这篇论文最重要的前置工作（它建立在哪些研究之上）",
  followup: "找出引用这篇论文的重要后续工作（它启发了哪些研究）",
  related: "找出与这篇论文主题相近、方法可对比的论文",
} as const;

const bodySchema = z.object({
  title: z.string().min(1).max(300),
  summary: z.string().max(600).default(""),
  goal: z.enum(["background", "followup", "related", "custom"]),
  custom: z.string().max(300).default(""),
});

/**
 * 学者 Agent：作为 MCP 客户端，通过 stdio 启动 scholar-mcp 服务器，
 * 把服务器暴露的检索工具交给模型自主规划调用；执行过程以 NDJSON 事件流实时推送给前端时间线。
 */
export async function POST(req: Request) {
  const llm = readLlmConfig(req);
  const parsed = bodySchema.safeParse(await req.json());
  if (!parsed.success) return Response.json({ error: "参数错误" }, { status: 400 });
  const { title, summary, goal, custom } = parsed.data;
  if (goal === "custom") {
    const blocked = checkUserInput(custom, 300);
    if (blocked) return Response.json({ error: blocked }, { status: 400 });
  }

  let client: Client;
  let tools: ToolSet;
  try {
    client = new Client({ name: "paper-galaxy", version: "0.1.0" });
    // 子进程默认只继承少量系统变量，Semantic Scholar 密钥需显式传入
    const env = { ...getDefaultEnvironment(), ...(process.env.SEMANTIC_SCHOLAR_API_KEY && { SEMANTIC_SCHOLAR_API_KEY: process.env.SEMANTIC_SCHOLAR_API_KEY }) };
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER_PATH], env, stderr: "ignore" }));
    const listed = await client.listTools();
    // MCP 工具 → AI SDK 工具：描述与 JSON Schema 原样转交，执行时回调 MCP 服务器
    tools = Object.fromEntries(
      listed.tools.map((t) => [
        t.name,
        tool({
          description: `${t.title ?? t.name}：${t.description ?? ""}`,
          inputSchema: jsonSchema(t.inputSchema as Parameters<typeof jsonSchema>[0]),
          execute: async (args) => {
            const res = await client.callTool({ name: t.name, arguments: args as Record<string, unknown> });
            const content = (res.content ?? []) as { type: string; text?: string }[];
            return clip(content.map((c) => c.text ?? "").join("\n"), 7000);
          },
        }),
      ]),
    );
  } catch (err) {
    console.error("[agent] MCP 服务器连接失败", err);
    return Response.json({ error: "学术检索服务（MCP）启动失败，请稍后重试" }, { status: 502 });
  }

  const task = goal === "custom" ? custom : GOALS[goal];
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: Record<string, unknown>) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      try {
        send({ type: "tools", names: Object.keys(tools) });
        // 快速模型：思考模式下的工具调用需要回传推理内容，兼容性较差
        const result = streamText({
          model: getModel("fast", llm),
          system: AGENT_SYSTEM,
          prompt: `正在阅读的论文：${title}\n${summary ? `概要：${summary}\n` : ""}调研目标：${task}`,
          tools,
          stopWhen: stepCountIs(8),
          temperature: 0.2,
        });
        let wroteText = false;
        const toolNames = new Map<string, string>();
        for await (const part of result.fullStream) {
          // 不同步骤的文字各自成段，避免前一步的说明和报告标题粘在一起
          if (part.type === "text-start" && wroteText) send({ type: "text", delta: "\n\n" });
          else if (part.type === "tool-call") {
            toolNames.set(part.toolCallId, part.toolName);
            send({ type: "call", id: part.toolCallId, name: part.toolName, input: part.input });
          } else if (part.type === "tool-result") {
            send({ type: "result", id: part.toolCallId, summary: summarize(part.output) });
            const extracted = extractPapers(toolNames.get(part.toolCallId) ?? "", part.output);
            if (extracted.length > 0) send({ type: "papers", items: extracted });
          } else if (part.type === "tool-error") send({ type: "result", id: part.toolCallId, error: String(part.error) });
          else if (part.type === "text-delta") {
            wroteText = true;
            send({ type: "text", delta: part.text });
          }
          else if (part.type === "error") send({ type: "fatal", message: "AI 服务暂时不可用，请稍后重试" });
        }
        send({ type: "done" });
      } catch (err) {
        console.error("[agent]", err);
        send({ type: "fatal", message: err instanceof MissingKeyError ? err.message : "Agent 执行失败，请稍后重试" });
      } finally {
        await client.close().catch(() => {});
        controller.close();
      }
    },
  });

  try {
    return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}

/** 工具结果摘要：解析 scholar-mcp 的 JSON 结果，给时间线一行可读说明 */
function summarize(output: unknown): string {
  const text = typeof output === "string" ? output : JSON.stringify(output);
  try {
    const data = JSON.parse(text);
    if (data.error) return `失败：${data.error.message ?? "未知错误"}`;
    if (Array.isArray(data.papers)) {
      const first = data.papers[0]?.title;
      return `返回 ${data.papers.length} 篇${first ? `，如《${clip(first, 60)}》` : ""}`;
    }
    if (data.title) return `《${clip(data.title, 70)}》${data.year ? `（${data.year}）` : ""}`;
  } catch {
    // 结果过长被截断时不是合法 JSON：按出现的标题数粗略统计
    const titles = text.match(/"title":\s*"([^"]+)"/g);
    if (titles?.length) {
      const first = titles[0].replace(/^"title":\s*"/, "").replace(/"$/, "");
      return `返回约 ${titles.length} 篇，如《${clip(first, 60)}》`;
    }
  }
  return clip(text.replace(/\s+/g, " "), 90);
}

const ARXIV_URL_RE = /arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/[0-9]{7}(?:v\d+)?)/i;
const ARXIV_PLAIN_RE = /^([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/[0-9]{7}(?:v\d+)?)$/i;

function pickArxivId(item: Record<string, unknown>): string | undefined {
  const candidates = [
    item.arxivId,
    item.arxiv_id,
    item.id,
    (item.externalIds as Record<string, unknown> | undefined)?.ArXiv,
    item.url,
    item.pdfUrl,
    item.pdf_url,
    (item.openAccessPdf as Record<string, unknown> | undefined)?.url,
  ];
  for (const c of candidates) {
    if (typeof c !== "string" || !c) continue;
    const clean = c.replace(/^arXiv:/i, "").trim();
    const urlMatch = clean.match(ARXIV_URL_RE);
    if (urlMatch) return urlMatch[1];
    if (ARXIV_PLAIN_RE.test(clean)) return clean;
  }
  return undefined;
}

/** 从 MCP 工具返回结果中提取结构化论文节点，驱动前端实时渲染“论文星图” */
function extractPapers(toolName: string, output: unknown): ScholarPaperNode[] {
  const text = typeof output === "string" ? output : JSON.stringify(output);
  const relation: ScholarPaperNode["relation"] =
    toolName === "get_references" ? "reference" : toolName === "get_citations" ? "citation" : "related";

  const rawItems: Record<string, unknown>[] = [];
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    if (data.error) return [];
    const list =
      (Array.isArray(data.papers) && data.papers) ||
      (Array.isArray(data.references) && data.references) ||
      (Array.isArray(data.citations) && data.citations) ||
      (Array.isArray(data.items) && data.items) ||
      null;
    if (list) {
      for (const entry of list) {
        if (entry && typeof entry === "object") rawItems.push(entry as Record<string, unknown>);
      }
    }
  } catch {
    // JSON 被 7000 字符截断时，从前面完整的论文对象里抢救出标题、年份与链接
    const blocks = text.match(/\{[^{}]*"title"\s*:\s*"[^"]+"[^{}]*\}/g) ?? [];
    for (const b of blocks) {
      try {
        rawItems.push(JSON.parse(b) as Record<string, unknown>);
      } catch {}
    }
  }

  const out: ScholarPaperNode[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title || title.length < 4) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const arxivId = pickArxivId(item);
    const yearRaw = item.year ?? (typeof item.published === "string" ? Number(item.published.slice(0, 4)) : undefined);
    const year = typeof yearRaw === "number" && Number.isFinite(yearRaw) && yearRaw > 1950 ? yearRaw : undefined;
    const citRaw = item.citationCount ?? item.citations;
    const citations = typeof citRaw === "number" && Number.isFinite(citRaw) ? citRaw : undefined;
    const url =
      (typeof item.url === "string" && item.url) ||
      (arxivId ? `https://arxiv.org/abs/${arxivId}` : undefined);
    const authors = Array.isArray(item.authors)
      ? item.authors
          .slice(0, 3)
          .map((a) => (typeof a === "string" ? a : typeof (a as { name?: string })?.name === "string" ? (a as { name: string }).name : ""))
          .filter(Boolean)
          .join(", ")
      : undefined;

    out.push({
      id: (typeof item.paperId === "string" && item.paperId) || arxivId || key.slice(0, 24),
      title,
      year,
      citations,
      relation,
      url,
      arxivId,
      authors: authors || undefined,
    });
    if (out.length >= 12) break;
  }
  return out;
}
