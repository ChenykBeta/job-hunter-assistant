/**
 * 简历导出器
 * 生成一页 HTML 简历，并提供 PDF/PNG 导出能力。
 */

import type { ResumeFact, ResumeProfile, ResumeVersion } from "../domain/types.ts";
import type { JobDirection } from "../domain/directionClassifier.ts";
import { getTemplateForDirection, directionLabel } from "../domain/directionClassifier.ts";
import { getRewritingGuide } from "../domain/rewritingDictionary.ts";
import type { ScoredFact, JdRequirement } from "../domain/matchingScorer.ts";

export interface ResumeSection {
  title: string;
  items: string[];
}

export interface StructuredResume {
  name: string;
  school: string;
  major: string;
  degree: string;
  graduationYear: string;
  phone: string;
  email: string;
  avatarDataUrl: string;
  title: string;
  target: string;
  summary: string;
  fitCards: Array<{ label: string; text: string }>;
  roleHighlights: string[];
  jdRequirements: JdRequirement[];
  sections: {
    education: ResumeSection;
    skills: ResumeSection;
    projects: ResumeSection;
  };
  style: {
    layout: "single_column";
    onePage: true;
    theme: string;
  };
  truthCheckSummary: string;
  matchedCount: number;
  totalReqs: number;
  missingReqs: string[];
}

/**
 * 从匹配结果生成结构化简历
 */
export function buildStructuredResume(
  profile: ResumeProfile,
  scoredFacts: ScoredFact[],
  direction: JobDirection,
  jobDescription: string,
  targetRole: string,
  truthCheckSummary: string,
  jdRequirements: JdRequirement[],
  avatarDataUrl = "",
  name = "",
  school = "",
  major = "",
  degree = "本科在读",
  graduationYear = "",
  phone = "",
  email = ""
): StructuredResume {
  const guide = getRewritingGuide(direction);
  const topFacts = scoredFacts.slice(0, 8);
  const theme = getTemplateForDirection(direction);

  const educationFacts = topFacts
    .filter((f) => f.fact.category === "education")
    .filter((f) => !isNoisyResumeBlob(f.fact.text));
  const skillFacts = topFacts
    .filter((f) => f.fact.category === "skill")
    .filter((f) => !isNoisyResumeBlob(f.fact.text));
  const projectFacts = topFacts.filter(
    (f) => f.fact.category === "project" || f.fact.category === "experience"
  ).filter((f) => !isNoisyResumeBlob(f.fact.text));
  const derivedSkills = Array.from(
    new Set(topFacts.flatMap((f) => f.fact.tags))
  )
    .filter((tag) => /c\+\+|python|linux|shell|数据结构|算法|接口|联调|csv|模型|yolo|opencv|小程序|前端|后端|可视化|异常|优化/i.test(tag))
    .slice(0, 12);

  const matchedReqs = jdRequirements.filter((r) => r.matchedFacts.length > 0);
  const unmatchedReqs = jdRequirements.filter((r) => r.matchedFacts.length === 0);

  // 构建面向投递的摘要；匹配度等诊断信息只在系统界面展示，不进入简历正文。
  const summary = buildSummary(topFacts, direction, targetRole, matchedReqs.length, jdRequirements.length);

  // 仅保留正向亮点，不输出“匹配度/待补充”等内部诊断词。
  const fitCards = buildFitCards(topFacts, matchedReqs.length, jdRequirements.length, direction);

  return {
    name, school, major, degree, graduationYear, phone, email, avatarDataUrl,
    title: `${name || profile.title} - ${targetRole}投递简历`,
    target: targetRole,
    summary,
    fitCards,
    roleHighlights: [],
    jdRequirements,
    sections: {
      education: {
        title: "教育背景",
        items: compactUnique(educationFacts.map((f) => cleanResumeLine(f.fact.text))).slice(0, 4)
      },
      skills: {
        title: "专业技能",
        items: [
          derivedSkills.length > 0 ? buildSkillSummary(derivedSkills, targetRole) : "",
          ...compactUnique(skillFacts.map((f) => cleanResumeLine(f.fact.text))).slice(0, 2),
          ...(guide.emphasize.length > 0
            ? [`岗位方向重点：${guide.emphasize.slice(0, 4).join("、")}`]
            : [])
        ].filter(Boolean)
      },
      projects: {
        title: "项目经历",
        items: compactUnique(projectFacts.map((f) => {
          const matchedReqsForFact = jdRequirements
            .filter((r) => r.matchedFacts.some((mf) => mf.id === f.fact.id))
            .map((r) => r.raw.slice(0, 30));
          const tagStr = f.fact.tags.length > 0 ? ` [${f.fact.tags.join(", ")}]` : "";
          return `${rewriteProjectFactForResume(f.fact.text, f.fact.tags, matchedReqsForFact, targetRole)}${tagStr}`;
        })).slice(0, 5)
      }
    },
    style: { layout: "single_column", onePage: true, theme },
    truthCheckSummary,
    matchedCount: matchedReqs.length,
    totalReqs: jdRequirements.length,
    missingReqs: unmatchedReqs.map((r) => r.raw)
  };
}

function buildSkillSummary(skills: string[], targetRole: string): string {
  const normalized = skills.map((item) => item.replace(/^c\+\+$/i, "C++").replace(/^python$/i, "Python"));
  const languages = normalized.filter((item) => /C\+\+|Python|JavaScript|TypeScript/i.test(item));
  const foundations = normalized.filter((item) => /数据结构|算法|操作系统|计算机网络|Linux|Shell|SQL/i.test(item));
  const engineering = normalized.filter((item) => /接口|联调|CSV|可视化|异常|优化|模型|YOLO|OpenCV|小程序|前端|后端/i.test(item));
  return [
    languages.length > 0 ? `具备 ${languages.slice(0, 4).join("、")} 课程基础与项目实践` : "",
    foundations.length > 0 ? `了解 ${foundations.slice(0, 5).join("、")} 等计算机基础内容` : "",
    engineering.length > 0 ? `在项目中接触 ${engineering.slice(0, 5).join("、")} 等工程化场景` : "",
    `可围绕${targetRole}岗位继续深化开发能力`
  ].filter(Boolean).join("；");
}

function cleanResumeLine(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/西北农林科技大学\s+学历\s*[:：]?/g, "")
    .replace(/计算机科学与技术本科在读（2027届）\s*计算机科学与技术本科在读/g, "计算机科学与技术本科在读（2027届）")
    .replace(/荣\s*誉\s*证\s*书/g, "荣誉证书")
    .replace(/综\s*合\s*优\s*势/g, "综合优势")
    .trim();
}

function compactUnique(items: string[]): string[] {
  const result: string[] = [];
  for (const raw of items.map(cleanResumeLine).filter(Boolean)) {
    if (isNoisyResumeBlob(raw)) continue;
    if (result.some((item) => item.includes(raw) || raw.includes(item))) continue;
    result.push(raw);
  }
  return result;
}

function isNoisyResumeBlob(text: string): boolean {
  const sectionHits = (text.match(/教育背景|技术能力|项目经历|荣誉证书|综合优势|自我评价|岗位匹配/g) ?? []).length;
  const techHits = (text.match(/Python|C\+\+|YOLO|OpenCV|小程序|CRUD|接口|数据处理|工程调试/g) ?? []).length;
  return (
    sectionHits >= 2 ||
    (/荣誉证书/.test(text) && /综合优势|Python|C\+\+|YOLO|OpenCV/.test(text)) ||
    (/西北农林科技大学/.test(text) && /荣誉证书|综合优势|Python|YOLO|OpenCV/.test(text)) ||
    (text.length > 100 && techHits >= 5 && /荣誉|优势|证书/.test(text))
  );
}

function rewriteProjectFactForResume(
  text: string,
  tags: string[],
  matchedRequirements: string[],
  targetRole: string
): string {
  const tech = tags
    .filter((tag) => /c\+\+|python|linux|shell|数据结构|算法|接口|联调|csv|模型|yolo|opencv|小程序|前端|后端|可视化|异常|优化/i.test(tag))
    .slice(0, 5);
  const roleAbilities = inferRoleAbilities(matchedRequirements, targetRole);
  const base = text.replace(/\s+/g, " ").replace(/[。；;]+$/, "");
  if (tech.length === 0 && roleAbilities.length === 0) return base;
  return [
    base,
    tech.length > 0 ? `围绕 ${tech.join("、")} 等内容完成实践` : "",
    roleAbilities.length > 0 ? `体现${roleAbilities.join("、")}能力` : ""
  ].filter(Boolean).join("；");
}

function inferRoleAbilities(requirements: string[], targetRole: string): string[] {
  const text = `${requirements.join(" ")} ${targetRole}`;
  const abilities: string[] = [];
  if (/C\+\+|Python|数据结构|算法/i.test(text)) abilities.push("编程基础与问题拆解");
  if (/Linux|Shell|后台|后端|服务端/i.test(text)) abilities.push("系统环境与后端开发适应");
  if (/接口|联调|业务|系统/i.test(text)) abilities.push("接口联调与业务理解");
  if (/性能|稳定|调优|异常/i.test(text)) abilities.push("异常处理和稳定性意识");
  if (/模型|算法|AI|图像|识别/i.test(text)) abilities.push("算法应用和数据处理");
  return Array.from(new Set(abilities)).slice(0, 3);
}

function buildSummary(
  topFacts: ScoredFact[],
  direction: JobDirection,
  targetRole: string,
  _matchedCount: number,
  _totalReqs: number
): string {
  const directionName = directionLabel(direction);
  const topSkills = topFacts
    .slice(0, 5)
    .flatMap((s) => s.fact.tags)
    .filter((tag) => /c\+\+|python|linux|shell|sql|git|数据结构|算法|操作系统|计算机网络|接口|联调|csv|模型|yolo|opencv|小程序|前端|后端|可视化|异常|优化/i.test(tag))
    .filter((t, i, arr) => arr.indexOf(t) === i)
    .slice(0, 6);

  if (topFacts.length === 0) {
    return `正在寻找${targetRole}机会，愿意基于课程基础和实践经验快速成长。`;
  }

  return [
    `${directionName}方向`,
    topSkills.length > 0 ? `技能基础：${topSkills.slice(0, 4).join("、")}` : "具备计算机课程与项目实践基础",
    `${topFacts.length} 段课程/项目实践经验`,
    `希望在${targetRole}岗位中持续提升工程落地能力`
  ].filter(Boolean).join(" · ");
}

function buildFitCards(
  topFacts: ScoredFact[],
  matchedCount: number,
  totalReqs: number,
  direction: JobDirection
): Array<{ label: string; text: string }> {
  const cards: Array<{ label: string; text: string }> = [];

  void matchedCount;
  void totalReqs;

  const projectFacts = topFacts.filter(
    (f) => f.fact.category === "project" || f.fact.category === "experience"
  );
  if (projectFacts.length > 0) {
    cards.push({
      label: "实践项目",
      text: `${projectFacts.length} 段课程/项目经历，可结合岗位要求展开工程实践表达`
    });
  }

  const skillFacts = topFacts.filter((f) => f.fact.category === "skill");
  if (skillFacts.length > 0) {
    cards.push({
      label: "技能覆盖",
      text: skillFacts.slice(0, 3).map((f) => f.fact.text).join("；")
    });
  }

  return cards.slice(0, 3);
}

/**
 * 生成一页专业 HTML 简历
 */
export function renderResumeHtml(resume: StructuredResume): string {
  const { sections, fitCards, jdRequirements } = resume;
  const matchedHighlights = resume.roleHighlights.length > 0
    ? resume.roleHighlights.slice(0, 4)
    : jdRequirements
        .filter((req) => req.matchedFacts.length > 0)
        .slice(0, 3)
        .map((req) => `${req.raw}：${req.matchedFacts.map((f) => shortFactLabel(f.text)).join(" / ")}`);
  const pageTitle = `${resume.name || resume.title} - ${resume.target}投递简历`;
  const skillRows = buildSkillRows(sections.skills.items);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(pageTitle)}</title>
<style>
  :root { --ink:#111827; --text:#243044; --muted:#647084; --line:#d8dee8; --soft-line:#edf0f5; --accent:#cf0a2c; --accent-deep:#8a1a2e; --paper:#fff; --bg:#f4f6f9; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",Arial,sans-serif; line-height:1.48; -webkit-font-smoothing:antialiased; }
  .page { width:210mm; min-height:297mm; margin:16px auto; padding:13mm 16mm 12mm; background:var(--paper); box-shadow:0 18px 46px rgba(17,24,39,.12); position:relative; overflow:hidden; }
  .page::before { content:""; position:absolute; inset:0 auto 0 0; width:5mm; background:linear-gradient(180deg,#8a1a2e 0%,#cf0a2c 42%,#e8875b 100%); }
  header { display:grid; grid-template-columns:1fr auto; gap:14px; align-items:start; padding-left:4mm; padding-bottom:9px; border-bottom:1.5px solid var(--ink); }
  h1 { margin:0; color:var(--ink); font-size:29px; line-height:1; letter-spacing:6px; font-weight:800; }
  .headline { margin-top:7px; color:var(--accent-deep); font-size:13.5px; font-weight:760; letter-spacing:.4px; }
  .meta { margin-top:6px; display:flex; flex-wrap:wrap; gap:6px 14px; color:var(--muted); font-size:11.8px; }
  .meta strong { color:var(--ink); font-weight:700; }
  .photo { width:22mm; height:29mm; border:1px solid var(--line); background:#f6f8fb; overflow:hidden; display:flex; align-items:center; justify-content:center; color:#98a2b3; font-size:12px; }
  .photo img { width:100%; height:100%; object-fit:cover; object-position:center top; display:block; }
  .fit-bar { margin:9px 0 10px 4mm; display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); border:1px solid var(--line); border-left:3px solid var(--accent); background:#fbfcfe; }
  .fit-item { padding:6px 9px 6px 10px; border-right:1px solid var(--soft-line); }
  .fit-item:last-child { border-right:0; }
  .fit-label { margin-bottom:2px; color:var(--accent-deep); font-size:10.4px; font-weight:800; letter-spacing:1.2px; text-transform:uppercase; }
  .fit-text { color:var(--text); font-size:10.9px; }
  .layout { display:grid; grid-template-columns:30.8% 1fr; gap:14px; padding-left:4mm; }
  section { margin-bottom:9px; }
  h2 { margin:0 0 5px; color:var(--ink); font-size:12.8px; line-height:1.1; letter-spacing:1.5px; font-weight:800; display:flex; align-items:center; gap:8px; }
  h2::after { content:""; height:1px; flex:1; background:var(--line); }
  .panel { border-top:1px solid var(--line); padding-top:6px; }
  .edu-title,.item-title { display:flex; justify-content:space-between; gap:12px; color:var(--ink); font-size:12.1px; font-weight:800; }
  .time { color:var(--muted); font-size:11px; font-weight:600; white-space:nowrap; }
  .sub { margin-top:2px; color:var(--muted); font-size:10.9px; }
  .summary { color:var(--text); font-size:10.95px; }
  .skills { display:grid; gap:5px; }
  .skill-row { display:grid; grid-template-columns:46px 1fr; gap:7px; align-items:baseline; font-size:10.9px; }
  .skill-row b { color:var(--accent-deep); font-size:11.2px; letter-spacing:.5px; }
  .tags { display:flex; flex-wrap:wrap; gap:4px; margin-top:5px; }
  .tag { padding:2.5px 6px; border:1px solid var(--line); color:#2f3b52; background:#fbfcfe; font-size:10.2px; line-height:1.35; white-space:nowrap; }
  ul { margin:4px 0 0; padding-left:15px; }
  li { margin:2.5px 0; font-size:10.95px; }
  .compact li { margin:2.2px 0; }
  .project { padding-bottom:7px; margin-bottom:7px; border-bottom:1px solid var(--soft-line); }
  .project:last-child { margin-bottom:0; padding-bottom:0; border-bottom:0; }
  .role { color:var(--accent); font-weight:760; }
  .result { color:var(--ink); font-weight:700; }
  @page { size:A4; margin:0; }
  @media print { body { background:#fff; } .page { margin:0; box-shadow:none; width:210mm; min-height:297mm; } }
</style>
</head>
<body>
  <main class="page">
    <header>
      <div>
        <h1>${esc(resume.name || "姓名")}</h1>
        <div class="headline">求职意向｜${esc(resume.target)}</div>
        <div class="meta">
          ${resume.phone ? `<span><strong>电话</strong>：${esc(resume.phone)}</span>` : ""}
          ${resume.email ? `<span><strong>邮箱</strong>：${esc(resume.email)}</span>` : ""}
          ${resume.school ? `<span><strong>学校</strong>：${esc(resume.school)}</span>` : ""}
          ${resume.degree || resume.major ? `<span><strong>学历</strong>：${esc([resume.major, resume.degree, resume.graduationYear ? `${resume.graduationYear}届` : ""].filter(Boolean).join(" · "))}</span>` : ""}
        </div>
      </div>
      <div class="photo">${resume.avatarDataUrl ? `<img src="${esc(resume.avatarDataUrl)}" alt="${esc(resume.name || "头像")}" />` : "照片"}</div>
    </header>

    ${fitCards.length > 0 ? `<div class="fit-bar">${fitCards.slice(0, 3).map((c) => `<div class="fit-item"><div class="fit-label">${esc(c.label)}</div><div class="fit-text">${esc(c.text)}</div></div>`).join("")}</div>` : ""}

    <div class="layout">
      <aside>
        <section><h2>教育背景</h2><div class="panel">${renderEducationPanel(resume, sections.education.items)}</div></section>
        <section><h2>技术能力</h2><div class="panel skills">${renderSkillRows(skillRows)}${renderTags(skillRows)}</div></section>
        <section><h2>个人摘要</h2><div class="panel"><div class="summary">${esc(resume.summary)}</div></div></section>
      </aside>
      <article>
        <section><h2>项目经历</h2><div class="panel">${renderProjectCards(sections.projects.items)}</div></section>
        ${matchedHighlights.length > 0 ? `<section><h2>岗位相关亮点</h2><div class="panel"><ul>${matchedHighlights.map((item) => `<li><span class="result">${esc(splitHighlight(item).title)}：</span>${esc(splitHighlight(item).detail)}</li>`).join("")}</ul></div></section>` : ""}
      </article>
    </div>
  </main>
</body>
</html>`;
}

function renderEducationPanel(resume: StructuredResume, items: string[]): string {
  const title = resume.school || inferEducationTitle(items) || "教育经历";
  const sub = [resume.major, resume.degree].filter(Boolean).join("｜") || inferEducationSub(items);
  const time = resume.graduationYear ? `${Number(resume.graduationYear) - 4}.09-${resume.graduationYear}.07` : "";
  const bullets = compactUnique(items)
    .map((item) => item.replace(title, "").replace(sub, "").replace(/^[:：｜\s]+/, ""))
    .filter((item) => item.length >= 8 && !/^学历|^学校/.test(item))
    .slice(0, 3);
  return [
    `<div class="edu-title"><span>${esc(title)}</span>${time ? `<span class="time">${esc(time)}</span>` : ""}</div>`,
    sub ? `<div class="sub">${esc(sub)}</div>` : "",
    bullets.length > 0 ? `<ul class="compact">${bullets.map((item) => `<li>${esc(cleanListItem(item))}</li>`).join("")}</ul>` : ""
  ].filter(Boolean).join("");
}

function buildSkillRows(items: string[]): Array<{ label: string; text: string }> {
  const cleanItems = compactUnique(items).filter((item) => !/荣誉证书|综合优势|大学英语四级|花粉讲师|副部长/.test(item));
  const text = cleanItems.join("；");
  const rows: Array<{ label: string; text: string }> = [];
  const languageTerms = extractTerms(text, [/C\+\+/i, /Python/i, /JavaScript/i, /TypeScript/i, /SQL/i]);
  const modelTerms = extractTerms(text, [/YOLO/i, /OpenCV/i, /模型训练/i, /数据处理/i, /图像识别/i, /深度学习/i, /机器学习/i]);
  const engineeringTerms = extractTerms(text, [/Linux/i, /Shell/i, /Git/i, /接口联调/i, /CSV/i, /可视化/i, /异常处理/i, /模块化/i, /部署/i]);
  if (languageTerms.length) rows.push({ label: "语言", text: `具备 ${languageTerms.join("、")} 课程基础与项目实践，关注数据结构、文件读写、异常处理和模块化开发。` });
  if (modelTerms.length) rows.push({ label: "模型", text: `有 ${modelTerms.join("、")} 相关实践，理解数据预处理、训练/调参、效果评估和模型落地流程。` });
  if (engineeringTerms.length) rows.push({ label: "工程", text: `接触 ${engineeringTerms.join("、")} 等工程化场景，具备从需求拆解到调试交付的实践意识。` });
  if (rows.length === 0 && items.length > 0) rows.push({ label: "技能", text: items.slice(0, 2).map(cleanListItem).join("；") });
  return rows.slice(0, 4);
}

function renderSkillRows(rows: Array<{ label: string; text: string }>): string {
  return rows.map((row) => `<div class="skill-row"><b>${esc(row.label)}</b><span>${esc(row.text)}</span></div>`).join("");
}

function renderTags(rows: Array<{ label: string; text: string }>): string {
  const tags = Array.from(new Set(rows.flatMap((row) => row.text.match(/C\+\+|Python|JavaScript|TypeScript|SQL|Linux|Shell|Git|YOLO|OpenCV|模型训练|数据处理|接口联调|可视化|异常处理|模块化|部署/g) ?? []))).slice(0, 10);
  if (tags.length === 0) return "";
  return `<div class="tags">${tags.map((tag) => `<span class="tag">${esc(tag)}</span>`).join("")}</div>`;
}

function renderProjectCards(items: string[]): string {
  if (items.length === 0) return `<div class="summary">暂无可展示项目经历。请在基础简历事实中补充项目名称、职责和技术栈。</div>`;
  return items.slice(0, 5).map((item) => {
    const clean = cleanListItem(item);
    const title = inferProjectTitle(clean);
    const tech = inferProjectTech(clean);
    const bullets = splitProjectBullets(clean, title);
    return `<div class="project">
      <div class="item-title"><span>${esc(title)}</span><span class="time">项目经历</span></div>
      ${tech ? `<div class="sub"><span class="role">项目实践</span>｜${esc(tech)}</div>` : ""}
      <ul>${bullets.map((bullet) => `<li>${esc(bullet)}</li>`).join("")}</ul>
    </div>`;
  }).join("");
}

function splitProjectBullets(text: string, title: string): string[] {
  const body = text.replace(title, "").replace(/^[:：｜\-—\s]+/, "");
  const parts = body.split(/[。；;]/).map((item) => item.trim()).filter((item) => item.length >= 8);
  const bullets = parts.length > 0 ? parts : [body || text];
  return bullets.slice(0, 3).map((item) => item.replace(/^[-•·\s]+/, ""));
}

function inferProjectTitle(text: string): string {
  const known = ["基于 YOLO 的苹果果实定位与分级系统", "遥感土地利用智能分析系统", "考生成绩登记检索系统", "微信小程序开发实践"];
  const hit = known.find((item) => text.includes(item));
  if (hit) return hit;
  const match = text.match(/([^，,。；;]{4,32}(系统|平台|项目|小程序|工具|模型|实践))/);
  return match?.[1] ?? text.slice(0, 24);
}

function inferProjectTech(text: string): string {
  return Array.from(new Set(text.match(/C\+\+|Python|JavaScript|TypeScript|SQL|Linux|Shell|YOLO|OpenCV|CNN\+LSTM|ResNet|CSV|接口联调|数据处理|可视化|模型训练/g) ?? [])).slice(0, 6).join(" / ");
}

function extractTerms(text: string, patterns: RegExp[]): string[] {
  return patterns.map((pattern) => text.match(pattern)?.[0]).filter((item): item is string => Boolean(item));
}

function inferEducationTitle(items: string[]): string {
  return items.join(" ").match(/[\u4e00-\u9fa5]{2,20}(大学|学院)/)?.[0] ?? "";
}

function inferEducationSub(items: string[]): string {
  return items.join(" ").match(/[\u4e00-\u9fa5]{2,20}(专业|本科|硕士|博士)[^，。；;]*/)?.[0] ?? "";
}

function splitHighlight(item: string): { title: string; detail: string } {
  const [title, ...rest] = item.split(/[：:]/);
  return { title: title || "相关能力", detail: rest.join("：") || item };
}

function cleanListItem(item: string): string {
  return item.replace(/\s+/g, " ").replace(/\[[^\]]+\]$/, "").trim();
}

function secHtml2(
  title: string, items: string[], colors: ReturnType<typeof getThemeColors>, showTags: boolean
): string {
  if (!items.length) return "";
  return `<div class="sec">
  <div class="sec-h">${esc(title)}</div>
  <ul>
    ${items.map((item) => {
      const m = item.match(/\[([^\]]+)\]$/);
      const txt = m ? item.slice(0, -m[0].length).trim() : item;
      const tgs = m?.[1] ?? "";
      return `<li>${esc(txt)}${showTags && tgs ? `<div class="tags">${esc(tgs)}</div>` : ""}</li>`;
    }).join("")}
  </ul>
</div>`;
}

function shortFactLabel(text: string): string {
  const candidates = [
    "微信小程序开发实践",
    "考生成绩登记检索系统",
    "基于 YOLO 的苹果果实定位与分级系统",
    "遥感土地利用智能分析系统",
    "西北农林科技大学",
    "计算机科学与技术",
    "C++",
    "数据结构",
    "接口联调",
    "数据可视化"
  ];
  const hit = candidates.find((item) => text.includes(item));
  if (hit) return hit;
  return text.replace(/\s+/g, " ").slice(0, 28) + (text.length > 28 ? "..." : "");
}

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getThemeColors(theme: string) {
  const themes: Record<string, { primary: string; accent: string; cardBg: string; border: string }> = {
    clean_blue_product: { primary: "#2563eb", accent: "#3b82f6", cardBg: "#eff6ff", border: "#bfdbfe" },
    engineering_blue: { primary: "#1e40af", accent: "#2563eb", cardBg: "#f0f4ff", border: "#c7d2fe" },
    ai_gradient_modern: { primary: "#6366f1", accent: "#818cf8", cardBg: "#f5f3ff", border: "#ddd6fe" },
    ai_product_fullstack: { primary: "#7c3aed", accent: "#8b5cf6", cardBg: "#faf5ff", border: "#e9d5ff" },
    minimal_black_system: { primary: "#1a1a2e", accent: "#374151", cardBg: "#f9fafb", border: "#d1d5db" },
    client_product_blue: { primary: "#0369a1", accent: "#0ea5e9", cardBg: "#f0f9ff", border: "#bae6fd" },
    clean_professional: { primary: "#1f2937", accent: "#4b5563", cardBg: "#f9fafb", border: "#e5e7eb" }
  };
  return themes[theme] ?? themes.clean_professional;
}

/**
 * 生成简历文件名
 */
export function buildResumeFileName(
  resume: StructuredResume,
  extension: "html" | "pdf" | "png"
): string {
  const safeTitle = resume.target
    .replace(/[<>:"/\\|?*]/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 40);
  return `${safeTitle}_投递版.${extension}`;
}
