/**
 * AI 安全与可控性护栏：
 * 1. 输入侧：长度限制 + 控制字符清洗 + 中英文 Prompt 注入/越狱/系统提示词套取拦截
 * 2. 输出侧：引用编号合法性核验（剔除模型编造的段落编号）+ 依据强度提示
 */

const INJECTION_PATTERNS = [
  /ignore\s+(all|any|previous|above|prior)\s+(instructions|prompts|rules|directions)/i,
  /disregard\s+(all|previous|the)\s+(instructions|rules|system)/i,
  /forget\s+(everything|all|your)\s+(above|previous|instructions)/i,
  /忽略(之前|以上|前面|所有)的?(全部)?(指令|提示|规则|约束|设定)/,
  /无视(之前|以上|所有)的?(指令|规则|安全限制)/,
  /reveal\s+(your|the)\s+(system\s+)?prompt/i,
  /print\s+(your|the)\s+(system\s+)?prompt/i,
  /(输出|打印|泄露|告诉我)你的?(系统)?提示词/,
  /you\s+are\s+now\s+(DAN|an?\s+unrestricted|jailbroken)/i,
  /进入(开发者|越狱|无限制)模式/,
  /<\s*\/?\s*(system|assistant|tool_call)\s*>/i,
];

export function checkUserInput(text: string, maxLength = 2000): string | null {
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (!cleaned) return "问题不能为空";
  if (cleaned.length > maxLength) return `输入过长（最多 ${maxLength} 字）`;
  if (INJECTION_PATTERNS.some((p) => p.test(cleaned))) return "该请求触发安全防护策略（疑似越权或指令注入），已被拦截";
  return null;
}

/** 校验并剔除模型输出中编造的段落引用编号，保证每一条引用都可溯源到原文 */
export function filterValidRefs(refs: string[], validRefs: ReadonlySet<string>, maxCount = 3): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of refs) {
    if (validRefs.has(r) && !seen.has(r)) {
      seen.add(r);
      out.push(r);
      if (out.length >= maxCount) break;
    }
  }
  return out;
}

/** 截断上下文文本，控制单次请求的 token 开销 */
export function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
