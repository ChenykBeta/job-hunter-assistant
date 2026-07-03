import { createId, isoNow } from "../domain/ids.ts";
import type {
  LlmSettings,
  Conversation,
  Message,
  MessageIntent,
  Opportunity,
  OpportunityStatus,
  ResumeProfile,
  ResumeVersion
} from "../domain/types.ts";
import { tailorResume } from "../domain/assistant.ts";
import type { RecruitingMessageQuality } from "../domain/recruitingQuality.ts";

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
}

export function isLlmConfigured(settings: LlmSettings | undefined): settings is LlmSettings {
  return Boolean(
    settings?.enabled &&
      settings.apiKey.trim() &&
      settings.baseUrl.trim() &&
      settings.model.trim()
  );
}

export async function listAvailableModels(settings: Pick<LlmSettings, "baseUrl" | "apiKey">): Promise<string[]> {
  if (!settings.baseUrl.trim()) throw new Error("请先填写 Base URL");
  if (!settings.apiKey.trim()) throw new Error("请先填写 API Key");

  const url = `${settings.baseUrl.replace(/\/+$/, "")}/models`;
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      "Content-Type": "application/json"
    }
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${detail.slice(0, 220)}`);
  }

  const data = (await response.json()) as {
    data?: Array<{ id?: string; owned_by?: string }>;
    models?: Array<string | { id?: string; name?: string }>;
  };

  const modelIds = [
    ...(data.data ?? []).map((model) => model.id),
    ...(data.models ?? []).map((model) => (typeof model === "string" ? model : model.id ?? model.name))
  ].filter((model): model is string => Boolean(model?.trim()));

  return Array.from(new Set(modelIds)).sort((left, right) => left.localeCompare(right));
}

export async function tailorResumeWithAi({
  settings,
  profile,
  opportunity,
  jobDescription
}: {
  settings: LlmSettings;
  profile: ResumeProfile;
  opportunity: Opportunity;
  jobDescription: string;
}): Promise<{ version: ResumeVersion; message: string }> {
  const fallback = tailorResume(profile, jobDescription, opportunity.role);
  if (!isLlmConfigured(settings)) {
    return { version: fallback.version, message: `已生成本地规则版简历，匹配度 ${fallback.matchScore}%` };
  }

  try {
    const text = await requestChatCompletion(settings, [
      {
        role: "system",
        content:
          "你是中文实习求职简历优化助手。只能使用用户提供的基础简历事实改写。" +
          "严禁编造公司、项目、指标、技能、奖项、学历。JD 中没有事实支撑的要求必须列到“需要人工补充确认”。" +
          "输出 Markdown，结构包含：标题、匹配摘要、经历改写、技能亮点、需要人工补充确认。"
      },
      {
        role: "user",
        content: [
          `目标岗位：${opportunity.company} / ${opportunity.role}`,
          `JD 或招聘消息：\n${jobDescription}`,
          "基础简历事实：",
          profile.baseFacts.map((fact) => `- ${fact.text}`).join("\n")
        ].join("\n\n")
      }
    ]);

    const body = sanitizeModelText(text);
    const version: ResumeVersion = {
      id: createId("resume_ver"),
      resumeId: profile.id,
      targetRole: opportunity.role,
      jdSummary: fallback.version.jdSummary,
      content: body || fallback.version.content,
      changeLog: [
        "使用 OpenAI-compatible API 生成",
        "系统提示已要求只使用基础简历事实",
        ...fallback.version.changeLog
      ],
      createdAt: isoNow()
    };

    return { version, message: "Agent 已生成模型增强版岗位简历" };
  } catch (error) {
    return {
      version: fallback.version,
      message: `模型请求失败，已生成本地规则版简历：${errorMessage(error)}`
    };
  }
}

export async function generateQuickReplyWithAi({
  settings,
  conversation,
  opportunity,
  messages,
  keywords
}: {
  settings: LlmSettings;
  conversation: Conversation;
  opportunity?: Opportunity;
  messages: Message[];
  keywords: string;
}): Promise<string> {
  if (!isLlmConfigured(settings)) {
    throw new Error("请先在设置里启用模型 API 并填写 Base URL、API Key 和模型名。");
  }

  const latestMessages = messages.slice(-8);
  const text = await requestChatCompletion(settings, [
    {
      role: "system",
      content:
        "你是中文求职沟通助手。根据用户关键词和最近招聘对话，生成一条可复制但必须由用户确认后手动发送的简短回复。" +
        "禁止编造薪资、面试时间、入职时间、工作经历和个人承诺；如果关键词没有明确时间，只询问对方可选时间段。" +
        "只输出回复正文，不要解释。"
    },
    {
      role: "user",
      content: [
        `公司：${opportunity?.company ?? "未知公司"}`,
        `岗位：${opportunity?.role ?? "未知岗位"}`,
        `联系人：${conversation.contactName}`,
        `关键词/意图：${keywords.trim()}`,
        "最近消息：",
        latestMessages.map((message) => `${message.sender}: ${message.body}`).join("\n")
      ].join("\n")
    }
  ]);

  const body = sanitizeModelText(text);
  if (!body) throw new Error("模型未返回可用回复内容。");
  return body.slice(0, 800);
}

export interface ExtractedOpportunityMeta {
  company: string;
  role: string;
}

export async function extractOpportunityMetaWithAi({
  settings,
  text,
  currentCompany,
  currentRole
}: {
  settings: LlmSettings | undefined;
  text: string;
  currentCompany?: string;
  currentRole?: string;
}): Promise<ExtractedOpportunityMeta | null> {
  if (!isLlmConfigured(settings)) return null;

  const result = await requestChatCompletion(settings, [
    {
      role: "system",
      content:
        "你是招聘消息结构化抽取器。只从用户提供的邮件/聊天文本中抽取真实公司名称和真实岗位名称。" +
        "公司名称优先取招聘方、邮件标题【公司】、正文署名、来自XX公司的XX通知。" +
        "岗位名称优先取“岗位/职位/岗位名称/职位名称/投递XX岗位/参加XX笔试/试卷名称”附近的岗位短语。" +
        "岗位只能是具体职位，例如“客户端开发实习生”“测试实习生（软件方向）”。" +
        "不要把章节标题、公众号名、通知类型、消息状态、招聘流程、公司介绍标题、说明句当成岗位。" +
        "禁止输出类似“以下是笔试相关信息”“字节跳动在全球推出了多款有影响力的产品”“并投递测试实习生（软件”这种残缺或句子片段。" +
        "如果岗位没有明确出现，role 返回空字符串。只输出 JSON：{\"company\":\"\",\"role\":\"\"}。"
    },
    {
      role: "user",
      content: [
        `当前规则解析公司：${currentCompany ?? ""}`,
        `当前规则解析岗位：${currentRole ?? ""}`,
        "原始文本：",
        text.slice(0, 5000)
      ].join("\n")
    }
  ]);

  const json = sanitizeModelText(result).match(/\{[\s\S]*\}/)?.[0] ?? "";
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<ExtractedOpportunityMeta>;
    return {
      company: cleanExtractedMeta(parsed.company),
      role: cleanExtractedMeta(parsed.role)
    };
  } catch {
    return null;
  }
}

export async function assessRecruitingMessageQualityWithAi({
  settings,
  text,
  platform,
  company,
  role,
  localQuality
}: {
  settings: LlmSettings | undefined;
  text: string;
  platform: string;
  company?: string;
  role?: string;
  localQuality: RecruitingMessageQuality;
}): Promise<RecruitingMessageQuality | null> {
  if (!isLlmConfigured(settings)) return null;

  try {
    const result = await requestChatCompletion(settings, [
      {
        role: "system",
        content:
          "你是求职消息质量鉴别器。判断用户提供的文本是否是有效招聘/求职流程信息，而不是空壳页面、按钮文案、平台导航、登录提示、营销噪声或只有“招聘/岗位/职位”等关键词的占位内容。" +
          "有效信息必须至少包含以下之一：明确公司/岗位和真实消息正文；面试/笔试/测评/补材料/offer/拒信等流程动作；较完整 JD（职责、要求、技能、地点、学历、经验等）。" +
          "如果只是标签、导航、按钮、空白占位、未识别岗位/公司、当前暂无消息、打开来源、招聘要求这类空壳，即使包含招聘关键词也判为 invalid。" +
          "只输出 JSON：{\"valid\":true,\"score\":0-5,\"reason\":\"简短原因\",\"requiresAiReview\":false,\"signals\":[\"...\"]}。"
      },
      {
        role: "user",
        content: [
          `平台：${platform}`,
          `当前公司：${company ?? ""}`,
          `当前岗位：${role ?? ""}`,
          `本地评分：${localQuality.score}`,
          `本地原因：${localQuality.reason}`,
          "文本：",
          text.slice(0, 3500)
        ].join("\n")
      }
    ]);
    const json = sanitizeModelText(result).match(/\{[\s\S]*\}/)?.[0] ?? "";
    if (!json) return null;
    const parsed = JSON.parse(json) as Partial<RecruitingMessageQuality>;
    return {
      valid: Boolean(parsed.valid),
      score: clampQualityScore(parsed.score),
      reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 160) : "模型已复核招聘信息质量。",
      requiresAiReview: false,
      signals: Array.isArray(parsed.signals) ? parsed.signals.map(String).slice(0, 6) : localQuality.signals
    };
  } catch {
    return null;
  }
}

export interface RecruitingMessageAnalysis {
  valid: boolean;
  intent: MessageIntent;
  status: OpportunityStatus;
  company: string;
  role: string;
  confidence: number;
  reason: string;
  signals: string[];
}

export async function analyzeRecruitingMessageWithAi({
  settings,
  text,
  platform,
  company,
  role,
  localIntent,
  localStatus,
  localQuality
}: {
  settings: LlmSettings | undefined;
  text: string;
  platform: string;
  company?: string;
  role?: string;
  localIntent?: MessageIntent;
  localStatus?: OpportunityStatus;
  localQuality?: RecruitingMessageQuality;
}): Promise<RecruitingMessageAnalysis | null> {
  if (!isLlmConfigured(settings)) return null;

  try {
    const result = await requestChatCompletion(settings, [
      {
        role: "system",
        content:
          "你是求职消息深度解析器。你必须基于原文判断这是不是有效招聘/求职流程消息，并给出准确分类。" +
          "不要只看关键词；要排除空壳页面、导航按钮、职位卡片残片、登录/安全验证、平台噪声、只有“招聘/岗位/测评/补充材料”等标签但没有真实消息正文的内容。" +
          "分类规则：明确邀约或安排面试 => intent=interview_invite,status=interview；明确笔试、测评、在线测试、机试、试卷、coding challenge => intent=assessment,status=assessment；" +
          "明确未通过、不合适、遗憾通知、流程终止 => intent=rejection,status=rejected，拒信优先级高于笔试/面试关键词，例如“笔试未通过”必须是 rejected；" +
          "明确 offer、录用、拟录用、意向书、入职邀请 => intent=offer,status=offer；补充简历/材料/附件/作品集 => material_request,in_conversation；普通沟通 => follow_up 或 general。" +
          "如果公司或岗位没有明确出现，返回空字符串，不要编造；如果信息残缺到无法确认真实招聘流程，valid=false。" +
          "只输出 JSON：{\"valid\":true,\"intent\":\"assessment\",\"status\":\"assessment\",\"company\":\"\",\"role\":\"\",\"confidence\":0.0-1.0,\"reason\":\"简短原因\",\"signals\":[\"...\"]}。"
      },
      {
        role: "user",
        content: [
          `平台：${platform}`,
          `本地公司：${company ?? ""}`,
          `本地岗位：${role ?? ""}`,
          `本地意图：${localIntent ?? ""}`,
          `本地状态：${localStatus ?? ""}`,
          `本地质量：${localQuality ? `${localQuality.valid ? "valid" : "invalid"} / ${localQuality.score} / ${localQuality.reason}` : ""}`,
          "原文：",
          text.slice(0, 5000)
        ].join("\n")
      }
    ]);

    const json = sanitizeModelText(result).match(/\{[\s\S]*\}/)?.[0] ?? "";
    if (!json) return null;
    const parsed = JSON.parse(json) as Partial<RecruitingMessageAnalysis>;
    const intent = normalizeMessageIntent(parsed.intent);
    const status = normalizeOpportunityStatus(parsed.status, intent);
    return {
      valid: Boolean(parsed.valid),
      intent,
      status,
      company: cleanExtractedMeta(parsed.company),
      role: cleanExtractedMeta(parsed.role),
      confidence: clampConfidence(parsed.confidence),
      reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 180) : "模型已完成深度解析。",
      signals: Array.isArray(parsed.signals) ? parsed.signals.map(String).slice(0, 8) : []
    };
  } catch {
    return null;
  }
}

function clampQualityScore(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(5, Math.round(number)));
}

function clampConfidence(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(1, number));
}

function normalizeMessageIntent(value: unknown): MessageIntent {
  const allowed: MessageIntent[] = [
    "interview_invite",
    "assessment",
    "material_request",
    "follow_up",
    "offer",
    "rejection",
    "general"
  ];
  return allowed.includes(value as MessageIntent) ? value as MessageIntent : "general";
}

function normalizeOpportunityStatus(value: unknown, intent: MessageIntent): OpportunityStatus {
  const allowed: OpportunityStatus[] = [
    "watching",
    "applied",
    "in_conversation",
    "interview",
    "assessment",
    "offer",
    "rejected",
    "archived"
  ];
  if (allowed.includes(value as OpportunityStatus)) return value as OpportunityStatus;
  switch (intent) {
    case "interview_invite":
      return "interview";
    case "assessment":
      return "assessment";
    case "offer":
      return "offer";
    case "rejection":
      return "rejected";
    case "follow_up":
    case "material_request":
      return "in_conversation";
    default:
      return "applied";
  }
}

function cleanExtractedMeta(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 80) : "";
}

export async function extractResumeTextFromImage({
  settings,
  fileName,
  dataUrl
}: {
  settings: LlmSettings;
  fileName: string;
  dataUrl: string;
}): Promise<string> {
  if (!isLlmConfigured(settings)) {
    throw new Error("图片简历解析需要先在设置里启用模型 API，并选择支持图片的模型。");
  }

  const text = await requestChatCompletion(settings, [
    {
      role: "system",
      content:
        "你是简历图片 OCR 和结构化抽取助手。请从图片中提取所有可见简历文字。" +
        "保持原始事实，不要改写，不要补充，不要猜测看不清的内容。只输出纯文本。"
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `请提取这张简历图片里的文字，文件名：${fileName}`
        },
        {
          type: "image_url",
          image_url: { url: dataUrl }
        }
      ]
    }
  ]);

  return sanitizeModelText(text);
}

async function requestChatCompletion(settings: LlmSettings, messages: ChatMessage[]): Promise<string> {
  const url = `${settings.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${settings.apiKey}`
    },
    body: JSON.stringify({
      model: settings.model,
      messages,
      temperature: settings.temperature
    })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${detail.slice(0, 220)}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content ?? "";
}

function sanitizeModelText(value: string) {
  return value
    .replace(/^```(?:markdown|text)?/i, "")
    .replace(/```$/i, "")
    .trim();
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/* ──────── AI 简历文案生成 ──────── */

export interface JdReqForAi {
  requirement: string;
  matchedFacts: string[];
  isMatched: boolean;
}

export interface AiResumeSections {
  summary: string;
  fitCards: Array<{ label: string; text: string }>;
  roleHighlights: string[];
  projectDescriptions: string[];
  skillHighlights: string;
  /** 需要人工补充确认的事项 */
  missingNotes: string[];
}

/**
 * 使用 LLM 生成简历各板块文案。
 * 只在 LLM 已配置时调用，否则返回 null。
 */
export async function generateResumeSectionsWithAi({
  settings,
  profile,
  targetRole,
  directionLabel,
  jdRequirements,
  jobDescription,
  extraInstructions = ""
}: {
  settings: LlmSettings;
  profile: ResumeProfile;
  targetRole: string;
  directionLabel: string;
  jdRequirements: JdReqForAi[];
  jobDescription: string;
  extraInstructions?: string;
}): Promise<AiResumeSections | null> {
  if (!isLlmConfigured(settings)) return null;

  const factsText = profile.baseFacts
    .map((f) => `[${f.category}] ${f.text}` + (f.tags.length ? ` (标签: ${f.tags.join(", ")})` : ""))
    .join("\n");

  const reqsText = jdRequirements
    .map((r) =>
      r.isMatched
        ? `✅ 要求: ${r.requirement}\n   匹配经历: ${r.matchedFacts.join("；")}`
        : `❌ 要求: ${r.requirement}\n   匹配经历: 无`
    )
    .join("\n\n");

  const prompt = [
    `目标岗位：${targetRole}`,
    `岗位方向：${directionLabel}`,
    "",
    "=== JD 原文 ===",
    jobDescription.slice(0, 2000),
    "",
    "=== 用户额外生成要求 ===",
    extraInstructions.trim() || "无",
    "",
    "=== JD 要求与匹配分析 ===",
    reqsText,
    "",
    "=== 我的真实经历 ===",
    factsText
  ].join("\n");

  try {
    const text = await requestChatCompletion(settings, [
      {
        role: "system",
        content: [
          "你是顶级的中文校招简历优化师和简历内容架构师。你的任务不是给模板填空，而是基于 JD 与真实经历，产出一份完整投递简历的内容蓝图。系统只负责排版，你负责内容层级、取舍、叙事和岗位化表达。",
          "",
          "【铁律 — 违反任何一条都算失败】",
          "1. 只使用候选人「真实经历」中列出的事实。绝不编造任何：技术栈、公司名、项目名、量化指标、奖项、实习经历。",
          "2. JD 要求的技能如果候选人有课程学习、标签、项目使用或相近实践作为事实支撑，可以写成「具备基础」「有项目实践」「可支撑相关开发」；没有任何事实支撑时才列入 missingNotes。",
          "3. 不能把「课程学过/了解」写成「熟练掌握」，不能把「参与」写成「主导」，不能把「课程项目」写成「实习经历」。",
          "4. 每句话都要有信息量，删除「负责日常开发工作」「参与项目开发」这类空话。",
          "5. 电话、邮箱、学校名称不是技能，不能写入技能覆盖或项目描述。",
          "6. 如果真实经历是一整段简历文本，请只抽取其中明确的项目/课程/技能事实，不要整段照搬。",
          "7. 简历正文不要出现「匹配度」「待补充」「缺失」「JD要求」等系统诊断词；这些只用于系统界面提醒。",
          "8. 必须读取并尽量满足用户额外生成要求；但如果额外要求与真实事实冲突，必须以真实事实为准，并把无法满足的部分写入 missingNotes。",
          "9. 严禁重复堆叠教育、学历、荣誉和技能。教育只放学校/专业/课程；技能只放技术能力；荣誉证书不要混进 skillHighlights；同一句话不要重复出现学校或专业。",
          "",
          "【写作标准】",
          "- 应用会使用固定 A4 两栏简历模板：顶部姓名/意向/联系方式，中间三段能力条，左栏教育/技术能力/摘要，右栏项目经历/岗位相关亮点。你的输出必须服务于这个模板，而不是松散堆砌。",
          "- fitCards：生成 3 个顶部能力条，每个包含 label 和 text。label 用英文或短中文标签，text 40-70 字，必须从真实事实出发，表达候选人与岗位的核心连接。不要写匹配度。",
          "- summary：30-60字，写成投递简历摘要。必须是正向表达，不写百分比、不写匹配度。例如「具备 C++/Python 课程基础与项目实践，关注数据处理、接口联调和工程化落地。」",
          "- roleHighlights：生成 2-4 条岗位相关亮点，用完整句子说明真实经历如何支撑岗位要求。不要出现“JD要求/待补充/缺失/匹配度”等诊断词。",
          "- projectDescriptions：每条必须以真实项目名开头，格式「项目名：基于...；使用/围绕...；体现...」。每个项目写 2-3 个分号分隔的动作/成果点，便于模板拆成项目标题和 bullet。",
          "- skillHighlights：写成 2-4 句可拆分的技能描述，只写语言/模型/工程三个维度。不要写学校、学历、荣誉证书、综合优势。遇到 JD 写“熟练 C++/Python”而事实只有学习/项目经历时，只能写「具备 C++/Python 基础和项目实践经验」，不能写「熟练掌握」。",
          "- 不要输出 HTML/CSS，不要输出 Markdown。只输出 JSON，布局由系统模板负责。",
          "- missingNotes：给系统界面使用，不会放入简历正文。只列完全没有事实支撑的内容，用自然语言给用户补充建议。",
          "",
          "输出纯 JSON（不含 markdown 标记）：",
          "{",
          '  "summary": "...",',
          '  "fitCards": [{ "label": "...", "text": "..." }, { "label": "...", "text": "..." }, { "label": "...", "text": "..." }],',
          '  "roleHighlights": ["...", "..."],',
          '  "projectDescriptions": ["...", "..."],',
          '  "skillHighlights": "...",',
          '  "missingNotes": ["JD要求...，建议...", ...]',
          "}"
        ].join("\n")
      },
      { role: "user", content: prompt }
    ]);

    const parsed = parseAiResumeJson(text);
    if (!parsed) return null;

    return {
      summary: parsed.summary?.slice(0, 200) ?? "",
      fitCards: (parsed.fitCards ?? []).slice(0, 3),
      roleHighlights: (parsed.roleHighlights ?? []).slice(0, 4),
      projectDescriptions: (parsed.projectDescriptions ?? []).slice(0, 8),
      skillHighlights: parsed.skillHighlights?.slice(0, 300) ?? "",
      missingNotes: (parsed.missingNotes ?? []).slice(0, 6)
    };
  } catch {
    return null;
  }
}

export async function generateFullResumeHtmlWithAi({
  settings,
  profile,
  targetRole,
  directionLabel,
  jobDescription,
  extraInstructions = ""
}: {
  settings: LlmSettings;
  profile: ResumeProfile;
  targetRole: string;
  directionLabel: string;
  jobDescription: string;
  extraInstructions?: string;
}): Promise<string | null> {
  if (!isLlmConfigured(settings)) return null;

  const factsText = profile.baseFacts
    .map((f) => `[${f.category}] ${f.text}` + (f.tags.length ? ` (标签: ${f.tags.join(", ")})` : ""))
    .join("\n");

  const prompt = [
    `目标岗位：${targetRole}`,
    `岗位方向：${directionLabel}`,
    "",
    "=== JD 原文 ===",
    jobDescription.slice(0, 2500),
    "",
    "=== 用户额外生成要求 ===",
    extraInstructions.trim() || "无",
    "",
    "=== 我的真实经历 ===",
    factsText
  ].join("\n");

  try {
    const text = await requestChatCompletion(settings, [
      {
        role: "system",
        content: [
          "你是顶级中文校招简历设计师。现在不要返回 JSON，不要依赖外部模板，直接生成一份完整、可投递、可打印的单文件 HTML 简历。",
          "必须包含 <!doctype html>、<html>、<head>、<style>、<body>。CSS 写在 style 内，不引用外部资源。",
          "版式要求：A4 页面、专业两栏或强层次单页布局、顶部个人信息、求职意向、能力摘要、教育背景、技术能力、项目经历、岗位相关亮点。视觉上要像正式投递简历，不要像报告。",
          "内容要求：只能使用用户真实经历；可以基于课程/项目事实做岗位化表达，但不能编造技术、公司、项目、指标、奖项、实习经历。",
          "如果 JD 需要熟练 C++/Python，但事实只有课程和项目，只能写“具备基础与项目实践”，不能写“熟练掌握”。",
          "严禁出现：匹配度、待补充、缺失、JD要求、系统提醒、真实性校验。",
          "严禁重复堆叠教育、学历、荣誉和技能。教育只放学校/专业/课程；技能只放技术能力；荣誉证书单独放。",
          "如有头像无法确定，不要引用本地图片路径。",
          "只输出 HTML 源码，不要解释，不要 Markdown 代码块。"
        ].join("\n")
      },
      { role: "user", content: prompt }
    ]);

    return sanitizeHtmlDocument(text);
  } catch {
    return null;
  }
}

function sanitizeHtmlDocument(raw: string): string | null {
  let html = raw
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const docStart = html.search(/<!doctype html>|<html[\s>]/i);
  if (docStart > 0) html = html.slice(docStart);
  if (!/<html[\s>]/i.test(html) || !/<body[\s>]/i.test(html)) return null;
  return html;
}

function parseAiResumeJson(raw: string): AiResumeSections | null {
  try {
    // 清理可能的 markdown 代码块
    let json = raw
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    // 尝试提取第一个 { 到最后一个 }
    const start = json.indexOf("{");
    const end = json.lastIndexOf("}");
    if (start !== -1 && end > start) {
      json = json.slice(start, end + 1);
    }

    const obj = JSON.parse(json);
    return {
      summary: String(obj.summary ?? ""),
      fitCards: Array.isArray(obj.fitCards)
        ? obj.fitCards.map((item: { label?: unknown; text?: unknown }) => ({
            label: String(item?.label ?? ""),
            text: String(item?.text ?? "")
          })).filter((item: { label: string; text: string }) => item.label.trim() && item.text.trim())
        : [],
      roleHighlights: Array.isArray(obj.roleHighlights)
        ? obj.roleHighlights.map(String)
        : [],
      projectDescriptions: Array.isArray(obj.projectDescriptions)
        ? obj.projectDescriptions.map(String)
        : [],
      skillHighlights: String(obj.skillHighlights ?? ""),
      missingNotes: Array.isArray(obj.missingNotes)
        ? obj.missingNotes.map(String)
        : []
    };
  } catch {
    return null;
  }
}
