/**
 * 真实性校验器
 * 生成简历后检查：不编造技术栈、项目、指标、经历。
 */

import type { ResumeFact, ResumeProfile } from "./types.ts";

export interface TruthCheckItem {
  claim: string;
  sourceFound: boolean;
  action: "keep" | "remove" | "flag";
  reason: string;
}

export interface TruthCheckResult {
  passed: boolean;
  items: TruthCheckItem[];
  summary: string;
}

const FORBIDDEN_TECH = [
  "React", "Vue", "Angular", "TypeScript", "Go", "Rust",
  "Kubernetes", "Docker", "Redis", "MongoDB", "PostgreSQL",
  "GraphQL", "gRPC", "Kafka", "RabbitMQ", "Nginx",
  "LangChain", "LlamaIndex", "RAG", "Agent", "Prompt Engineering",
  "TensorFlow", "PyTorch", "Transformer"
];

const EXAGGERATION_PATTERNS = [
  { pattern: /熟练掌握|精通|深入理解/i, maxStrength: "project_used" },
  { pattern: /性能提升\s*\d+%|百万级|千万级|亿级/i, maxStrength: "never" },
  { pattern: /负责.*架构设计|主导.*技术选型/i, maxStrength: "project_used" }
];

/**
 * 检验定制简历内容是否基于真实事实
 */
export function runTruthCheck(
  content: string,
  profile: ResumeProfile
): TruthCheckResult {
  const items: TruthCheckItem[] = [];
  const knownText = profile.baseFacts
    .map((fact) => `${fact.text} ${fact.tags.join(" ")}`)
    .join(" ")
    .toLowerCase();

  // 检查 1：是否出现了用户未掌握的技术栈
  for (const tech of FORBIDDEN_TECH) {
    if (content.toLowerCase().includes(tech.toLowerCase())) {
      const found = knownText.includes(tech.toLowerCase());
      items.push({
        claim: `提及了 ${tech}`,
        sourceFound: found,
        action: found ? "keep" : "remove",
        reason: found
          ? "在基础简历事实中找到"
          : `用户简历事实中未出现 ${tech}，不应写入`
      });
    }
  }

  // 检查 2：是否夸大了技能程度
  for (const { pattern } of EXAGGERATION_PATTERNS) {
    const match = content.match(pattern);
    if (match) {
      items.push({
        claim: match[0],
        sourceFound: false,
        action: "flag",
        reason: "表达可能夸大，请检查是否基于真实项目经验"
      });
    }
  }

  // 检查 3：是否包含虚构数字指标
  const metricMatch = content.match(/(\d+%|\d+倍|\d+万|\d+千)/g);
  if (metricMatch) {
    for (const metric of metricMatch) {
      if (!knownText.includes(metric.toLowerCase())) {
        items.push({
          claim: `量化指标 ${metric}`,
          sourceFound: false,
          action: "flag",
          reason: `未在简历事实中找到 ${metric} 的依据`
        });
      }
    }
  }

  const criticalFailures = items.filter((item) => item.action === "remove");
  const warnings = items.filter((item) => item.action === "flag");

  return {
    passed: criticalFailures.length === 0,
    items,
    summary:
      criticalFailures.length > 0
        ? `发现 ${criticalFailures.length} 条需要删除的内容，${warnings.length} 条需要确认`
        : warnings.length > 0
          ? `通过基本校验，${warnings.length} 条建议人工复核`
          : "真实性校验通过"
  };
}
