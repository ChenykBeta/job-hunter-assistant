import { extractResumeTextFromImage, generateFullResumeHtmlWithAi, generateResumeSectionsWithAi, isLlmConfigured, type JdReqForAi } from "./llmClient.ts";
import type { AppState, Conversation, LlmSettings, Message, Opportunity, ResumeProfile } from "../domain/types.ts";
import { classifyDirection, type JobDirection, directionLabel } from "../domain/directionClassifier.ts";
import { getRewritingGuide } from "../domain/rewritingDictionary.ts";
import { scoreFacts, pickTopFacts, type ScoredFact, extractJdRequirements, mapRequirementsToFacts } from "../domain/matchingScorer.ts";
import { runTruthCheck } from "../domain/truthChecker.ts";
import { buildStructuredResume, renderResumeHtml, buildResumeFileName, type StructuredResume } from "./resumeExporter.ts";

export interface ToolResult {
  toolName: "parse_resume_file" | "infer_jd_from_opportunities";
  ok: boolean;
  message: string;
}

export interface ParsedResumeFile extends ToolResult {
  toolName: "parse_resume_file";
  fileName: string;
  mimeType: string;
  text: string;
}

export interface InferredJd extends ToolResult {
  toolName: "infer_jd_from_opportunities";
  targetRole: string;
  company: string;
  jobDescription: string;
  sourceUrl?: string;
}

export async function parseResumeFileTool(
  file: File,
  settings: LlmSettings
): Promise<ParsedResumeFile> {
  const mimeType = file.type || inferMimeType(file.name);
  const text = await parseResumeFile(file, mimeType, settings);
  const cleaned = normalizeExtractedText(text);

  return {
    toolName: "parse_resume_file",
    ok: cleaned.length > 0,
    fileName: file.name,
    mimeType,
    text: cleaned,
    message: cleaned
      ? `parse_resume_file 已解析 ${file.name}`
      : `parse_resume_file 未能从 ${file.name} 提取到文字`
  };
}

export async function inferJdFromOpportunitiesTool(
  state: AppState,
  selectedConversationId: string
): Promise<InferredJd> {
  const localCandidates = collectJdCandidates(state, selectedConversationId);
  const linkedCandidates = await collectLinkedJdCandidates(state, selectedConversationId);
  const context = [...localCandidates, ...linkedCandidates].sort(
    (left, right) => right.score - left.score
  )[0];

  if (!context) {
    return {
      toolName: "infer_jd_from_opportunities",
      ok: false,
      targetRole: "",
      company: "",
      jobDescription: "",
      message: "infer_jd_from_opportunities 没有找到可用于识别 JD 的岗位消息"
    };
  }

  return {
    toolName: "infer_jd_from_opportunities",
    ok: true,
    targetRole: inferRoleFromText(context.rawText) || context.opportunity.role,
    company: context.opportunity.company,
    jobDescription: context.text,
    sourceUrl: context.sourceUrl,
    message: context.sourceUrl
      ? `infer_jd_from_opportunities 已从链接 ${context.sourceUrl} 识别 JD`
      : `infer_jd_from_opportunities 已从 ${context.opportunity.company} / ${context.opportunity.role} 识别 JD`
  };
}

export async function inferJdFromUrlTool(url: string): Promise<InferredJd> {
  const normalizedUrl = normalizeUrl(url);
  if (!normalizedUrl) {
    return emptyJdResult("infer_jd_from_opportunities 未识别到有效链接");
  }

  const fetched = await fetchUrlText(normalizedUrl);
  const blockedReason = detectBlockedJobPage(fetched.text, fetched.finalUrl ?? normalizedUrl);
  if (blockedReason) {
    return emptyJdResult(blockedReason, normalizedUrl);
  }
  const score = scoreJdCandidate(fetched.text);
  if (score < 10) {
    return emptyJdResult(
      "链接已读取，但页面内容不是岗位正文。若这是 BOSS/智联等平台页面，请在浏览器中打开并登录后使用 Chrome 插件读取当前页面 JD。",
      normalizedUrl
    );
  }

  const targetRole = inferRoleFromText(fetched.text);
  const company = inferCompanyFromText(fetched.text);
  return {
    toolName: "infer_jd_from_opportunities",
    ok: true,
    targetRole,
    company,
    jobDescription: buildUrlJdText(normalizedUrl, fetched.text),
    sourceUrl: normalizedUrl,
    message: `infer_jd_from_opportunities 已从链接 ${normalizedUrl} 识别 JD`
  };
}

async function parseResumeFile(
  file: File,
  mimeType: string,
  settings: LlmSettings
): Promise<string> {
  if (mimeType.startsWith("text/") || /\.(txt|md|markdown|csv)$/i.test(file.name)) {
    return file.text();
  }

  if (
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    /\.docx$/i.test(file.name)
  ) {
    const arrayBuffer = await file.arrayBuffer();
    const mammoth = await import("mammoth");
    const result = await mammoth.extractRawText({ arrayBuffer });
    return result.value;
  }

  if (mimeType === "application/pdf" || /\.pdf$/i.test(file.name)) {
    return parsePdf(file);
  }

  if (mimeType.startsWith("image/") || /\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
    const dataUrl = await readAsDataUrl(file);
    return extractResumeTextFromImage({ settings, fileName: file.name, dataUrl });
  }

  throw new Error("暂不支持该格式。请上传 txt、docx、pdf 或图片文件。");
}

async function parsePdf(file: File): Promise<string> {
  const pdfjsLib = await import("pdfjs-dist");
  const pdfWorkerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pages: string[] = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const pageText = content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ");
    pages.push(pageText);
  }

  return pages.join("\n\n");
}

function collectJdCandidates(state: AppState, selectedConversationId: string) {
  const opportunitiesById = new Map(
    state.opportunities.map((opportunity) => [opportunity.id, opportunity])
  );
  const conversations = [
    ...state.conversations.filter((item) => item.id === selectedConversationId),
    ...state.conversations.filter((item) => item.id !== selectedConversationId)
  ];

  return conversations
    .flatMap((conversation) => {
      const opportunity = opportunitiesById.get(conversation.opportunityId);
      if (!opportunity) return [];
      const messages = state.messages.filter((message) => message.conversationId === conversation.id);
      return messages.map((message) => ({
        conversation,
        opportunity,
        message,
        rawText: message.body,
        text: buildJdText(opportunity, conversation, message),
        sourceUrl: undefined as string | undefined
      }));
    })
    .map((candidate) => ({ ...candidate, score: scoreJdCandidate(candidate.rawText) }))
    .filter((candidate) => candidate.score >= 10)
    .sort((left, right) => right.score - left.score);
}

async function collectLinkedJdCandidates(state: AppState, selectedConversationId: string) {
  const opportunitiesById = new Map(
    state.opportunities.map((opportunity) => [opportunity.id, opportunity])
  );
  const conversations = [
    ...state.conversations.filter((item) => item.id === selectedConversationId),
    ...state.conversations.filter((item) => item.id !== selectedConversationId)
  ];
  const linkContexts = conversations.flatMap((conversation) => {
    const opportunity = opportunitiesById.get(conversation.opportunityId);
    if (!opportunity) return [];
    const messages = state.messages.filter((message) => message.conversationId === conversation.id);
    const messageLinks = messages.flatMap((message) =>
      extractUrls(message.body).map((url) => ({ conversation, opportunity, message, url }))
    );
    const sourceLinks = opportunity.sourceUrl
      ? [{ conversation, opportunity, message: messages.at(-1), url: opportunity.sourceUrl }]
      : [];
    return [...messageLinks, ...sourceLinks];
  });

  const uniqueLinks = new Map<string, (typeof linkContexts)[number]>();
  for (const context of linkContexts) {
    const url = normalizeUrl(context.url);
    if (url && !uniqueLinks.has(url)) uniqueLinks.set(url, { ...context, url });
  }

  const candidates = await Promise.all(
    Array.from(uniqueLinks.values()).slice(0, 5).map(async (context) => {
      try {
        const fetched = await fetchUrlText(context.url);
        return {
          conversation: context.conversation,
          opportunity: context.opportunity,
          message: context.message,
          rawText: fetched.text,
          text: buildUrlJdText(context.url, fetched.text, context.opportunity, context.conversation),
          sourceUrl: context.url,
          score: scoreJdCandidate(fetched.text)
        };
      } catch {
        return null;
      }
    })
  );

  return candidates
    .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
    .filter((candidate) => candidate.score >= 10);
}

function buildJdText(opportunity: Opportunity, conversation: Conversation, message: Message) {
  return [
    `公司：${opportunity.company}`,
    `岗位：${opportunity.role}`,
    `来源：${conversation.platform}`,
    "岗位/消息内容：",
    message.body
  ].join("\n");
}

function buildUrlJdText(
  url: string,
  text: string,
  opportunity?: Opportunity,
  conversation?: Conversation
) {
  return [
    opportunity ? `公司：${opportunity.company}` : "",
    opportunity ? `岗位：${opportunity.role}` : "",
    conversation ? `来源：${conversation.platform}` : "",
    `链接：${url}`,
    "岗位/链接内容：",
    text
  ]
    .filter(Boolean)
    .join("\n");
}

function scoreJdCandidate(text: string) {
  let score = 0;
  if (/岗位职责|职位描述|工作职责|任职要求|职位要求|岗位要求|加分项|岗位描述/i.test(text)) score += 8;
  if (/岗位[:：]|职位[:：]|Role[:：]|Position[:：]|Job[:：]/i.test(text)) score += 4;
  if (/熟悉|掌握|负责|能力|经验|本科|实习|React|Vue|Java|Python|SQL|算法|客户端|前端|后端/i.test(text)) score += 4;
  if (/1[\.、]|2[\.、]|3[\.、]|[一二三四五六七八九]、|•|-/i.test(text)) score += 2;
  if (text.length >= 160) score += Math.min(text.length / 220, 4);
  if (/面试|测评|笔试|补充材料/i.test(text) && score < 8) score -= 3;
  return score;
}

function inferRoleFromText(text: string) {
  const patterns = [
    /(?:岗位|职位|Role|Position|Job)[:：\s]+([A-Za-z0-9+#/\u4e00-\u9fa5（）()·.\- ]{2,60})/i,
    /招聘\s*([A-Za-z0-9+#/\u4e00-\u9fa5（）()·.\- ]{2,60})(?:实习生|工程师|专员|岗位|职位)/i,
    /([A-Za-z0-9+#/\u4e00-\u9fa5（）()·.\- ]{2,60})(?:岗位职责|职位描述|任职要求|职位要求)/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern)?.[1]?.trim();
    if (match) return cleanupRole(match);
  }
  return "";
}

function inferCompanyFromText(text: string) {
  const match = text.match(/(?:公司|企业|Company|Employer)[:：\s]+([A-Za-z0-9\u4e00-\u9fa5（）()·.\- ]{2,40})/i)?.[1];
  return match ? cleanupRole(match) : "目标公司";
}

function cleanupRole(value: string) {
  return value
    .replace(/[，。,.；;:：].*$/, "")
    .replace(/^(的|你投递的|您投递的)/, "")
    .trim();
}

function normalizeExtractedText(text: string) {
  return text
    .replace(/\r/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractUrls(text: string) {
  return Array.from(text.matchAll(/https?:\/\/[^\s"'<>）)]+/gi)).map((match) => match[0]);
}

function normalizeUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return url.toString();
  } catch {
    return "";
  }
}

async function fetchUrlText(url: string): Promise<{ text: string; finalUrl?: string }> {
  try {
    return await fetchUrlTextDirect(url);
  } catch (directError) {
    try {
      return await fetchUrlTextViaLocalProxy(url);
    } catch (proxyError) {
      throw new Error(
        `浏览器直接读取失败：${errorMessage(directError)}；本地代理读取失败：${errorMessage(proxyError)}`
      );
    }
  }
}

async function fetchUrlTextDirect(url: string): Promise<{ text: string; finalUrl?: string }> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8"
    }
  });
  return responseToText(response);
}

async function fetchUrlTextViaLocalProxy(url: string): Promise<{ text: string; finalUrl?: string }> {
  try {
    return await fetchUrlTextViaProxyEndpoint(`/api/jd-fetch?url=${encodeURIComponent(url)}`);
  } catch (sameOriginError) {
    try {
      return await fetchUrlTextViaProxyEndpoint(
        `http://127.0.0.1:8787/fetch?url=${encodeURIComponent(url)}`
      );
    } catch (directProxyError) {
      throw new Error(
        `同源代理失败：${errorMessage(sameOriginError)}；直连本地代理失败：${errorMessage(directProxyError)}`
      );
    }
  }
}

async function fetchUrlTextViaProxyEndpoint(proxyUrl: string): Promise<{ text: string; finalUrl?: string }> {
  const response = await fetch(proxyUrl);
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${detail.slice(0, 220)}`);
  }
  const data = (await response.json()) as {
    ok: boolean;
    status?: number;
    statusText?: string;
    contentType?: string;
    text?: string;
    error?: string;
    url?: string;
  };
  if (!data.ok) {
    throw new Error(`${data.status ?? ""} ${data.statusText ?? data.error ?? "proxy failed"}`.trim());
  }
  return { ...normalizeUrlText(data.text ?? "", data.contentType ?? ""), finalUrl: data.url };
}

async function responseToText(response: Response): Promise<{ text: string; finalUrl?: string }> {
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  return { ...normalizeUrlText(raw, contentType), finalUrl: response.url };
}

function normalizeUrlText(raw: string, contentType: string) {
  const text = contentType.includes("html") ? stripHtml(raw) : raw;
  return { text: normalizeExtractedText(text).slice(0, 12000) };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function stripHtml(input: string) {
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h1|h2|h3|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+\n/g, "\n");
}

function detectBlockedJobPage(text: string, finalUrl: string) {
  if (/zhipin\.com\/web\/passport\/zp\/security\.html/i.test(finalUrl) || /请稍候\s*-\s*BOSS直聘|安全验证|security/i.test(text)) {
    return "BOSS 直聘把该链接重定向到了安全校验页，不是 JD 正文。请先在 Chrome 中打开该岗位链接并通过校验，然后用插件的“读取当前会话/岗位页”复制 JSON 导入。";
  }
  if (/登录|验证码|人机验证|访问过于频繁|请完成验证/.test(text) && text.length < 3000) {
    return "该链接返回的是登录/验证码/安全验证页面，不是 JD 正文。请用已登录浏览器里的 Chrome 插件读取当前页面。";
  }
  return "";
}

function emptyJdResult(message: string, sourceUrl?: string): InferredJd {
  return {
    toolName: "infer_jd_from_opportunities",
    ok: false,
    targetRole: "",
    company: "",
    jobDescription: "",
    sourceUrl,
    message
  };
}

function inferMimeType(fileName: string) {
  if (/\.pdf$/i.test(fileName)) return "application/pdf";
  if (/\.docx$/i.test(fileName)) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (/\.txt$/i.test(fileName)) return "text/plain";
  if (/\.md$/i.test(fileName)) return "text/markdown";
  if (/\.png$/i.test(fileName)) return "image/png";
  if (/\.jpe?g$/i.test(fileName)) return "image/jpeg";
  if (/\.webp$/i.test(fileName)) return "image/webp";
  return "application/octet-stream";
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

/* ---------- 整合工具：方向分类 + 加权匹配 + 结构化简历 + 校验 ---------- */

export interface TailoredResumeResult {
  direction: JobDirection;
  directionLabel: string;
  confidence: number;
  scoredFacts: ScoredFact[];
  structuredResume: StructuredResume;
  htmlContent: string;
  fileName: string;
  truthCheckPassed: boolean;
  truthCheckSummary: string;
  message: string;
}

export async function tailorResumeTool(
  profile: ResumeProfile,
  jobDescription: string,
  targetRole: string,
  companyHint: string,
  llmSettings?: LlmSettings,
  avatarDataUrl = "",
  name = "",
  school = "",
  major = "",
  degree = "",
  graduationYear = "",
  phone = "",
  email = "",
  extraInstructions = "",
  useSystemTemplate = true
): Promise<TailoredResumeResult> {
  let modelUsageMessage = "未调用模型 API：未开启或配置不完整，已使用本地规则生成";
  const hasLlmSettings = Boolean(llmSettings);
  const llmEnabled = Boolean(llmSettings?.enabled);
  const llmReady = Boolean(llmSettings && isLlmConfigured(llmSettings));

  // Step 1: 分类岗位方向
  const directionResult = classifyDirection(targetRole, jobDescription);

  // Step 2: 提取 JD 结构化要求
  const jdReqs = extractJdRequirements(jobDescription);

  // Step 3: 加权匹配评分
  const scored = scoreFacts(profile.baseFacts, jobDescription, directionResult.primary);

  // Step 4: JD 要求 → 事实映射
  const mappedReqs = mapRequirementsToFacts(jdReqs, profile.baseFacts);

  // Step 5: 构建结构化简历（规则版）
  let structured = buildStructuredResume(
    profile, scored, directionResult.primary, jobDescription,
    targetRole || directionResult.reasons[0] || "目标岗位",
    "校验中...",
    mappedReqs,
    avatarDataUrl,
    name, school, major, degree, graduationYear, phone, email
  );

  let directAiHtml = "";

  // Step 6: 尝试 AI 增强文案或直出 HTML
  if (llmSettings && llmReady) {
    modelUsageMessage = `已请求模型 API：${llmSettings.providerName || llmSettings.model}`;
    const aiReqs: JdReqForAi[] = mappedReqs.map((r) => ({
      requirement: r.raw,
      matchedFacts: r.matchedFacts.map((f) => f.text),
      isMatched: r.matchedFacts.length > 0
    }));

    if (!useSystemTemplate) {
      directAiHtml = await generateFullResumeHtmlWithAi({
        settings: llmSettings,
        profile,
        targetRole: targetRole || "目标岗位",
        directionLabel: directionLabel(directionResult.primary),
        jobDescription,
        extraInstructions
      }) ?? "";
      modelUsageMessage = directAiHtml
        ? `已使用模型 API 直接生成完整 HTML 简历：${llmSettings.providerName || llmSettings.model}`
        : `模型 API 未返回有效 HTML，已回退系统模板：${llmSettings.providerName || llmSettings.model}`;
    }

    const aiResult = useSystemTemplate || !directAiHtml
      ? await generateResumeSectionsWithAi({
          settings: llmSettings,
          profile,
          targetRole: targetRole || "目标岗位",
          directionLabel: directionLabel(directionResult.primary),
          jdRequirements: aiReqs,
          jobDescription,
          extraInstructions
        })
      : null;

    if (aiResult) {
      modelUsageMessage = `已使用模型 API 增强简历文案：${llmSettings.providerName || llmSettings.model}`;
      // 用 AI 生成的内容替换规则版内容
      structured = {
        ...structured,
        summary: aiResult.summary || structured.summary,
        fitCards: aiResult.fitCards.length > 0
          ? aiResult.fitCards
          : structured.fitCards,
        roleHighlights: aiResult.roleHighlights.length > 0
          ? aiResult.roleHighlights
          : structured.roleHighlights,
        sections: {
          ...structured.sections,
          projects: {
            ...structured.sections.projects,
            items: aiResult.projectDescriptions.length > 0
              ? aiResult.projectDescriptions
              : structured.sections.projects.items
          },
          skills: {
            ...structured.sections.skills,
            items: aiResult.skillHighlights
              ? [aiResult.skillHighlights, ...structured.sections.skills.items]
              : structured.sections.skills.items
          }
        },
        missingReqs: aiResult.missingNotes.length > 0
          ? aiResult.missingNotes
          : structured.missingReqs
      };
    } else {
      modelUsageMessage = `模型 API 未返回有效增强内容，已回退本地规则：${llmSettings.providerName || llmSettings.model}`;
    }
  } else if (hasLlmSettings && llmEnabled) {
    modelUsageMessage = "未调用模型 API：API 已启用但 Base URL / API Key / Model 配置不完整，已使用本地规则生成";
  }

  // Step 7: 生成 HTML
  let htmlContent = directAiHtml || renderResumeHtml(structured);

  // Step 8: 真实性校验
  const truthCheck = runTruthCheck(htmlContent, profile);

  // 如果不通过，用校验结果重建
  structured = { ...structured, truthCheckSummary: truthCheck.summary };
  htmlContent = directAiHtml || renderResumeHtml(structured);

  // Step 6: 文件名
  const fileName = buildResumeFileName(structured, "html");

  const topSkillHits = scored.slice(0, 3).flatMap((s) => s.fact.tags).filter((t, i, arr) => arr.indexOf(t) === i);

  return {
    direction: directionResult.primary,
    directionLabel: directionLabel(directionResult.primary),
    confidence: directionResult.confidence,
    scoredFacts: scored,
    structuredResume: structured,
    htmlContent,
    fileName,
    truthCheckPassed: truthCheck.passed,
    truthCheckSummary: truthCheck.summary,
    message: [
      modelUsageMessage,
      `岗位方向：${directionLabel(directionResult.primary)}（置信度 ${Math.round(directionResult.confidence * 100)}%）`,
      `JD 要求：${structured.matchedCount}/${structured.totalReqs} 已匹配`,
      structured.missingReqs.length > 0
        ? `系统提醒：${structured.missingReqs.slice(0, 3).join("；")}`
        : "系统提醒：暂无明显缺口",
      truthCheck.passed ? "真实性校验通过" : `真实性校验：${truthCheck.summary}`,
      `已生成 ${fileName}`
    ].join(" | ")
  };
}
