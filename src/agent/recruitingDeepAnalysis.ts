import { stableId } from "../domain/ids.ts";
import { assessRecruitingMessageQuality } from "../domain/recruitingQuality.ts";
import type {
  AppState,
  MessageIntent,
  NormalizedBatch,
  Opportunity,
  Reminder
} from "../domain/types.ts";
import {
  analyzeRecruitingMessageWithAi,
  isLlmConfigured,
  type RecruitingMessageAnalysis
} from "./llmClient.ts";

export interface DeepAnalysisResult {
  batch: NormalizedBatch | null;
  usedAi: boolean;
  analysis?: RecruitingMessageAnalysis;
}

export async function refineBatchWithDeepRecruitingAnalysis({
  batch,
  text,
  state,
  platform
}: {
  batch: NormalizedBatch;
  text: string;
  state: AppState;
  platform: string;
}): Promise<DeepAnalysisResult> {
  if (!isLlmConfigured(state.llmSettings)) return { batch, usedAi: false };

  const opportunity = batch.opportunities[0];
  const latestMessage = batch.messages.at(-1);
  const localQuality = assessRecruitingMessageQuality({
    text,
    platform: opportunity?.platform,
    company: opportunity?.company,
    role: opportunity?.role
  });

  const analysis = await analyzeRecruitingMessageWithAi({
    settings: state.llmSettings,
    text,
    platform,
    company: opportunity?.company,
    role: opportunity?.role,
    localIntent: latestMessage?.intent,
    localStatus: opportunity?.status,
    localQuality
  });

  if (!analysis) return { batch, usedAi: false };
  if (!analysis.valid) return { batch: null, usedAi: true, analysis };

  return {
    batch: applyDeepAnalysisToBatch(batch, analysis),
    usedAi: true,
    analysis
  };
}

function applyDeepAnalysisToBatch(
  batch: NormalizedBatch,
  analysis: RecruitingMessageAnalysis
): NormalizedBatch {
  const latestMessage = batch.messages.at(-1);
  const updatedOpportunities = batch.opportunities.map((opportunity) => ({
    ...opportunity,
    company: pickEntity(analysis.company, opportunity.company, "未识别公司"),
    role: pickEntity(analysis.role, opportunity.role, "未识别岗位"),
    status: analysis.status,
    priority: isHighPriority(analysis.intent, analysis.status) ? "high" as const : opportunity.priority
  }));

  const updatedMessages = batch.messages.map((message) => ({
    ...message,
    intent: analysis.intent
  }));

  return {
    opportunities: updatedOpportunities,
    conversations: batch.conversations,
    messages: updatedMessages,
    reminders: buildDeepAnalysisReminders(batch, updatedOpportunities[0], latestMessage?.id, analysis.intent)
  };
}

function buildDeepAnalysisReminders(
  batch: NormalizedBatch,
  opportunity: Opportunity | undefined,
  latestMessageId: string | undefined,
  intent: MessageIntent
): Reminder[] {
  if (!opportunity || !latestMessageId) return [];
  if (intent === "general" || intent === "rejection") return [];

  const latestAt = batch.messages.at(-1)?.sentAt ?? opportunity.updatedAt;
  const dueAt = new Date(latestAt);
  dueAt.setHours(dueAt.getHours() + (intent === "interview_invite" ? 4 : 12));
  const conversationId = batch.conversations[0]?.id ?? opportunity.id;

  return [{
    id: stableId("rem", [conversationId, intent, latestAt]),
    sourceType: "message",
    sourceId: latestMessageId,
    title: `${opportunity.company} ${opportunity.role}: ${reminderTitle(intent)}`,
    dueAt: dueAt.toISOString(),
    priority: isHighPriority(intent, opportunity.status) ? "high" : "normal",
    done: false
  }];
}

function pickEntity(candidate: string, fallback: string, placeholder: string): string {
  const cleaned = candidate.replace(/\s+/g, " ").trim();
  if (cleaned && !isPlaceholderEntity(cleaned)) return cleaned;
  return fallback || placeholder;
}

function isPlaceholderEntity(value: string): boolean {
  return /^(未识别公司|未识别岗位|招聘方|公司|岗位|职位|招聘要求|部门主管|消息摘要|打开来源)$/i.test(value.trim());
}

function isHighPriority(intent: MessageIntent, status: Opportunity["status"]): boolean {
  return intent === "interview_invite" || intent === "assessment" || intent === "offer" ||
    status === "interview" || status === "assessment" || status === "offer";
}

function reminderTitle(intent: MessageIntent): string {
  switch (intent) {
    case "interview_invite":
      return "确认面试时间";
    case "assessment":
      return "完成测评/笔试";
    case "material_request":
      return "补充材料";
    case "offer":
      return "处理 Offer 沟通";
    default:
      return "回复招聘消息";
  }
}
