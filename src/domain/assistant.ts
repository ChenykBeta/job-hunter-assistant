import { createId, isoNow } from "./ids.ts";
import type {
  ResumeFact,
  ResumeProfile,
  TailoredResumeResult
} from "./types";

export function tailorResume(
  profile: ResumeProfile,
  jobDescription: string,
  targetRole: string
): TailoredResumeResult {
  const requirements = extractRequirements(jobDescription);
  const scoredFacts = profile.baseFacts
    .map((fact) => ({
      fact,
      score: scoreFact(fact, requirements, jobDescription)
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);

  const matchedRequirements = requirements.filter((requirement) =>
    profile.baseFacts.some((fact) => factMatchesRequirement(fact, requirement))
  );
  const missingRequirements = requirements.filter(
    (requirement) => !matchedRequirements.includes(requirement)
  );
  const selectedFacts = scoredFacts.slice(0, 8).map((entry) => entry.fact);
  const content = renderTailoredResume(profile.title, targetRole, selectedFacts, missingRequirements);
  const matchScore =
    requirements.length === 0
      ? 0
      : Math.round((matchedRequirements.length / requirements.length) * 100);

  return {
    version: {
      id: createId("resume_ver"),
      resumeId: profile.id,
      targetRole: targetRole.trim() || "目标岗位",
      jdSummary: summarizeJd(requirements),
      content,
      changeLog: [
        "仅使用基础简历中的事实与标签进行重写",
        `优先突出 ${selectedFacts.length} 条与岗位描述匹配的经历`,
        missingRequirements.length > 0
          ? `未补写缺失要求：${missingRequirements.join("、")}`
          : "未发现明显缺失要求"
      ],
      createdAt: isoNow()
    },
    matchScore,
    matchedRequirements,
    missingRequirements
  };
}

export function parseFactsFromText(input: string): ResumeFact[] {
  const normalized = input
    .replace(/\r/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/(教育背景|技术能力|专业技能|项目经历|校园与协作经历|荣誉证书|自我评价|岗位匹配)/g, "\n$1\n")
    .trim();

  const rawPieces = normalized
    .split(/\n+|(?<=。)|(?<=；)|(?<=;)/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap(splitLongResumeLine)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && line.length <= 180)
    .filter((line) => !/^[-—·\s]+$/.test(line))
    .filter((line) => !/^求职意向|^电话|^邮箱|^学校[:：]/.test(line))
    .filter((line) => !isNoisyResumeBlob(line));

  const unique = Array.from(new Set(rawPieces));
  return unique.map((line, index) => ({
    id: `fact_${index + 1}`,
    category: inferFactCategory(line),
    text: line,
    tags: extractTags(line)
  }));
}

function splitLongResumeLine(line: string): string[] {
  if (line.length <= 90) return [line];
  return line
    .split(/(?=(?:微信小程序|考生成绩|基于 YOLO|遥感土地|党委学工部|校易班|西北农林科技大学|核心课程|技术能力|荣誉证书))/)
    .map((item) => item.trim())
    .filter(Boolean)
    .flatMap((item) => item.length > 180 ? item.split(/[。；;]/).map((s) => s.trim()).filter(Boolean) : [item]);
}

function isNoisyResumeBlob(line: string): boolean {
  const sectionHits = (line.match(/教育背景|技术能力|项目经历|荣誉证书|综合优势|自我评价|岗位匹配/g) ?? []).length;
  const techHits = (line.match(/Python|C\+\+|YOLO|OpenCV|小程序|CRUD|接口|数据处理/g) ?? []).length;
  return (
    sectionHits >= 2 ||
    (/荣誉证书/.test(line) && /综合优势|技术能力|Python|C\+\+/.test(line)) ||
    (/西北农林科技大学/.test(line) && /荣誉证书|综合优势|Python|YOLO|OpenCV/.test(line)) ||
    (line.length > 110 && techHits >= 5 && /荣誉|优势|证书/.test(line))
  );
}

export function extractRequirements(jobDescription: string): string[] {
  const techTerms =
    jobDescription.match(
      /\b(React|Vue|Angular|TypeScript|JavaScript|Python|Java|Go|Rust|SQL|Node\.js|Docker|Kubernetes|Linux|Git|REST|GraphQL)\b/gi
    ) ?? [];
  const candidates = jobDescription
    .split(/[。\n；;•·-]/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2 && item.length <= 80);

  const keywordRequirements = candidates.filter((item) =>
    /熟悉|掌握|了解|负责|经验|能力|React|Vue|TypeScript|JavaScript|Python|Java|SQL|算法|前端|后端|客户端|实习/i.test(
      item
    )
  );

  return Array.from(new Set([...techTerms, ...keywordRequirements])).slice(0, 10);
}

function renderTailoredResume(
  title: string,
  targetRole: string,
  facts: ResumeFact[],
  missingRequirements: string[]
): string {
  const grouped = groupBy(facts, (fact) => fact.category);
  const sections = [
    `# ${title} - ${targetRole}`,
    renderSection("教育背景", grouped.education),
    renderSection("项目/实习经历", [...(grouped.project ?? []), ...(grouped.experience ?? [])]),
    renderSection("技能亮点", grouped.skill),
    renderSection("奖项与其他", grouped.award)
  ].filter(Boolean);

  if (missingRequirements.length > 0) {
    sections.push(
      `## 需要人工补充确认\n${missingRequirements
        .map((item) => `- JD 提到「${item}」，基础简历中未找到直接事实，未自动编写。`)
        .join("\n")}`
    );
  }

  return sections.join("\n\n");
}

function renderSection(title: string, facts: ResumeFact[] | undefined): string {
  if (!facts || facts.length === 0) return "";
  return `## ${title}\n${facts.map((fact) => `- ${rewriteFact(fact)}`).join("\n")}`;
}

function rewriteFact(fact: ResumeFact): string {
  const tags = fact.tags.length > 0 ? `（关键词：${fact.tags.join("、")}）` : "";
  return `${fact.text}${tags}`;
}

function scoreFact(fact: ResumeFact, requirements: string[], jd: string): number {
  const factText = `${fact.text} ${fact.tags.join(" ")}`.toLowerCase();
  const requirementScore = requirements.reduce(
    (score, requirement) => score + tokenOverlap(factText, requirement.toLowerCase()),
    0
  );
  const jdScore = tokenOverlap(factText, jd.toLowerCase());
  return requirementScore * 2 + jdScore;
}

function factMatchesRequirement(fact: ResumeFact, requirement: string): boolean {
  const factText = `${fact.text} ${fact.tags.join(" ")}`.toLowerCase();
  return tokenOverlap(factText, requirement.toLowerCase()) >= 1;
}

function tokenOverlap(left: string, right: string): number {
  const tokens = new Set(extractTags(right));
  return extractTags(left).filter((token) => tokens.has(token)).length;
}

function extractTags(text: string): string[] {
  const normalized = text.toLowerCase();
  const latin = (normalized.match(/[a-z0-9+#.]{2,}/g) ?? [])
    .filter((item) => !/^\d+$/.test(item))
    .filter((item) => !/^\d{5,}$/.test(item))
    .filter((item) => !/foxmail|gmail|qq\.com|com$/.test(item));
  const techTerms = text.match(
    /C\+\+|Python|JavaScript|TypeScript|HTML|CSS|Linux|Shell|SQL|Git|YOLO|OpenCV|小程序|数据结构|算法|计算机网络|操作系统|接口联调|数据可视化|模型训练|软件封装|异常处理|CSV|前端|后端/gi
  ) ?? [];
  const chinese = (normalized.match(/[\u4e00-\u9fa5]{2,}/g) ?? [])
    .filter((item) => !/(电话|邮箱|学校|姓名|求职|意向|本科在读|西北农林科技大学)/.test(item));
  return Array.from(new Set([...techTerms.map((t) => t.toLowerCase()), ...latin, ...chinese])).slice(0, 12);
}

function inferFactCategory(line: string): ResumeFact["category"] {
  if (/大学|学院|本科|硕士|GPA|专业|课程/i.test(line)) return "education";
  if (/项目|系统|平台|app|小程序|网站|模型|算法/i.test(line)) return "project";
  if (/实习|公司|负责|开发|运营|上线|协作/i.test(line)) return "experience";
  if (/熟悉|掌握|技能|React|Vue|TypeScript|Python|Java|SQL|Linux/i.test(line)) return "skill";
  return "award";
}

function summarizeJd(requirements: string[]): string {
  if (requirements.length === 0) return "未抽取到明确岗位要求";
  return requirements.join("；");
}

function groupBy<T, K extends string>(items: T[], getKey: (item: T) => K): Partial<Record<K, T[]>> {
  return items.reduce<Partial<Record<K, T[]>>>((result, item) => {
    const key = getKey(item);
    result[key] = [...(result[key] ?? []), item];
    return result;
  }, {});
}
