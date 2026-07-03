/**
 * 加权匹配评分系统
 * 对简历事实和 JD 要求进行多维度打分排序。
 */

import type { ResumeFact } from "./types.ts";
import type { JobDirection } from "./directionClassifier.ts";

export interface MatchingWeights {
  keywordOverlap: number;
  directionMatch: number;
  skillMatch: number;
  recency: number;
  roleWeight: number;
}

const DEFAULT_WEIGHTS: MatchingWeights = {
  keywordOverlap: 0.35,
  directionMatch: 0.30,
  skillMatch: 0.20,
  recency: 0.10,
  roleWeight: 0.05
};

const DIRECTION_SKILL_PRIORITY: Record<JobDirection, string[]> = {
  frontend: ["小程序", "前端", "UI", "页面", "交互", "组件", "可视化"],
  backend: ["C++", "Python", "数据处理", "CRUD", "持久化", "异常处理", "接口"],
  ai_application: ["YOLO", "OpenCV", "模型", "训练", "数据处理", "Python", "评估"],
  fullstack: ["小程序", "后端配置", "接口联动", "AI", "产品", "交付"],
  infrastructure: ["C++", "数据结构", "查询", "存储", "异常", "稳定性", "性能"],
  client: ["C++", "小程序", "UI", "封装", "交互", "体验", "软件"],
  trading_system: ["C++", "数据结构", "系统编程", "性能", "并发", "网络", "稳定性", "异常"]
};

export interface ScoredFact {
  fact: ResumeFact;
  totalScore: number;
  breakdown: {
    keywordOverlap: number;
    directionMatch: number;
    skillMatch: number;
    recency: number;
    roleWeight: number;
  };
}

/**
 * 对简历事实列表按 JD 要求加权评分
 */
export function scoreFacts(
  facts: ResumeFact[],
  jdText: string,
  direction: JobDirection,
  weights: Partial<MatchingWeights> = {}
): ScoredFact[] {
  const finalWeights = { ...DEFAULT_WEIGHTS, ...weights };
  const jdLower = jdText.toLowerCase();
  const prioritySkills = DIRECTION_SKILL_PRIORITY[direction] ?? [];

  return facts
    .map((fact, index) => {
      const factText = `${fact.text} ${fact.tags.join(" ")}`.toLowerCase();

      // 1. 关键词重叠分
      const jdKeywords = extractKeywords(jdLower);
      const matchCount = jdKeywords.filter((keyword) =>
        factText.includes(keyword)
      ).length;
      const keywordOverlap = jdKeywords.length > 0
        ? Math.min(matchCount / Math.max(jdKeywords.length, 1), 1)
        : 0.1;

      // 2. 方向匹配分
      const directionHits = prioritySkills.filter((skill) =>
        factText.includes(skill.toLowerCase())
      ).length;
      const directionMatch = prioritySkills.length > 0
        ? Math.min(directionHits / Math.min(prioritySkills.length, 5), 1)
        : 0.1;

      // 3. 技能匹配分
      const skillHits = fact.tags.filter((tag) =>
        jdLower.includes(tag.toLowerCase())
      ).length;
      const skillMatch = fact.tags.length > 0
        ? Math.min(skillHits / Math.max(fact.tags.length, 1), 1)
        : 0;

      // 4. 时效分（简单按顺序，越靠后越新）
      const recency = 0.5 + (index / Math.max(facts.length, 1)) * 0.5;

      // 5. 角色权重（project > experience > skill > education）
      const roleWeights: Record<string, number> = {
        project: 1.0,
        experience: 0.9,
        skill: 0.7,
        award: 0.5,
        education: 0.4
      };
      const roleWeight = roleWeights[fact.category] ?? 0.5;

      const totalScore =
        keywordOverlap * finalWeights.keywordOverlap +
        directionMatch * finalWeights.directionMatch +
        skillMatch * finalWeights.skillMatch +
        recency * finalWeights.recency +
        roleWeight * finalWeights.roleWeight;

      return {
        fact,
        totalScore,
        breakdown: {
          keywordOverlap,
          directionMatch,
          skillMatch,
          recency,
          roleWeight
        }
      };
    })
    .sort((a, b) => b.totalScore - a.totalScore);
}

/**
 * 从 JD 文本中提取关键词
 */
function extractKeywords(text: string): string[] {
  const techTerms = text.match(
    /\b(C\+\+|Python|Java|Go|Rust|TypeScript|JavaScript|SQL|YOLO|OpenCV|React|Vue|Node\.js|Linux|Git|Docker|Kubernetes|Redis|REST|GraphQL|小程序|微信|HTML|CSS|Qt)\b/gi
  ) ?? [];

  const cnTerms = text.match(
    /(数据结构|算法|操作系统|计算机网络|数据库|编译原理|并行计算|多线程|分布式|缓存|存储|性能|低延迟|高并发|系统编程|AI|机器学习|深度学习|模型|训练|推理|部署|前端|后端|全栈|客户端|交易|量化|金融)/g
  ) ?? [];

  return Array.from(new Set([...techTerms.map((t) => t.toLowerCase()), ...cnTerms.map((t) => t.toLowerCase())]));
}

/**
 * 获取前 N 条最匹配的事实
 */
export function pickTopFacts(scored: ScoredFact[], count = 8): ResumeFact[] {
  return scored.slice(0, count).map((s) => s.fact);
}

/* ──────── JD 要求结构化提取与映射 ──────── */

export interface JdRequirement {
  /** JD 原文中的要求片段 */
  raw: string;
  /** 提取的关键词 */
  keywords: string[];
  /** 匹配到的简历事实 */
  matchedFacts: ResumeFact[];
  /** 匹配度 0-1 */
  matchScore: number;
}

/**
 * 从 JD 文本中提取结构化要求列表
 */
export function extractJdRequirements(jdText: string): JdRequirement[] {
  // 按自然分隔符切分
  const segments = jdText
    .split(/[。\n；;•·]|\d+[\.、)）]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 100)
    .filter((s) => !/^[，,、\s]*(天|月|周|日|至少|以上|以下)/.test(s))
    .filter((s) => !/^\d+\s*(天|月|周)/.test(s));

  // 过滤出像"要求"的句子
  const reqPatterns = [
    /熟悉|掌握|了解|具备|有.{0,6}经验|负责|参与|编写|设计|开发|优化|实现|使用|运用/,
    /本科|硕士|计算机|软件|数学|自动化|电子|通信/,
    /C\+\+|Python|Java|Go|Rust|SQL|Linux|Git|算法|数据结构|网络|操作系统|数据库/,
    /实习|项目|竞赛|论文|开源|团队|沟通|协作/
  ];

  const requirements = segments
    .filter((seg) => reqPatterns.some((p) => p.test(seg)))
    .slice(0, 12);

  return requirements.map((raw) => ({
    raw,
    keywords: normalizeRequirementKeywords(raw),
    matchedFacts: [],
    matchScore: 0
  }));
}

function normalizeRequirementKeywords(raw: string): string[] {
  const base = extractKeywords(raw);
  const extra: string[] = [];
  if (/本科|学历|统招|计算机相关专业/.test(raw)) {
    extra.push("本科", "大学", "计算机", "专业", "课程");
  }
  if (/linux|shell|部署/i.test(raw)) {
    extra.push("linux", "shell", "部署", "服务器");
  }
  if (/数据结构|算法/.test(raw)) {
    extra.push("数据结构", "算法", "c++", "检索", "查询");
  }
  if (/性能|调优|稳定/.test(raw)) {
    extra.push("性能", "优化", "异常", "稳定", "bug", "调试");
  }
  if (/后台|后端|技术方案/.test(raw)) {
    extra.push("后端", "服务器", "接口", "联调", "配置");
  }
  return Array.from(new Set([...base, ...extra].map((x) => x.toLowerCase())));
}

/**
 * 将 JD 要求映射到简历事实
 */
export function mapRequirementsToFacts(
  requirements: JdRequirement[],
  facts: ResumeFact[]
): JdRequirement[] {
  return requirements.map((req) => {
    const matched = facts
      .map((fact) => {
        const factText = `${fact.text} ${fact.tags.join(" ")}`.toLowerCase();
        const hits = req.keywords.filter((kw) => factText.includes(kw)).length;
        return { fact, hits };
      })
      .filter((m) => m.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 3)
      .map((m) => m.fact);

    const matchScore = req.keywords.length > 0
      ? Math.min(
          matched.reduce((sum, f) => {
            const ft = `${f.text} ${f.tags.join(" ")}`.toLowerCase();
            return sum + req.keywords.filter((kw) => ft.includes(kw)).length;
          }, 0) / req.keywords.length,
          1
        )
      : 0;

    return { ...req, matchedFacts: matched, matchScore };
  });
}

