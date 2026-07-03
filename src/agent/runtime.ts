import { tailorResume } from "../domain/assistant.ts";
import { isoNow, stableId } from "../domain/ids.ts";
import { statusFromIntent } from "../domain/intent.ts";
import type {
  AppState,
  Conversation,
  Message,
  Opportunity,
  Reminder,
  ResumeProfile,
  ResumeVersion
} from "../domain/types.ts";

export type AgentProposalKind =
  | "create_reminder"
  | "update_status"
  | "tailor_resume";

export interface AgentProposal {
  id: string;
  kind: AgentProposalKind;
  title: string;
  targetLabel: string;
  rationale: string;
  preview: string;
  confidence: "high" | "medium" | "low";
  requiresReview: boolean;
  target: {
    conversationId?: string;
    opportunityId?: string;
    messageId?: string;
    resumeId?: string;
  };
}

export interface AgentExecutionResult {
  state: AppState;
  message: string;
  selectedConversationId?: string;
  resumeVersion?: ResumeVersion;
}

export function inspectAgentState(state: AppState): AgentProposal[] {
  const opportunitiesById = new Map(
    state.opportunities.map((opportunity) => [opportunity.id, opportunity])
  );
  const messagesByConversation = groupMessagesByConversation(state.messages);
  const profile = state.resumeProfiles[0];
  const proposals: AgentProposal[] = [];

  for (const conversation of state.conversations) {
    const opportunity = opportunitiesById.get(conversation.opportunityId);
    const messages = messagesByConversation.get(conversation.id) ?? [];
    const latestInbound = [...messages].reverse().find((message) => message.direction === "inbound");
    if (!opportunity || !latestInbound) continue;

    if (shouldCreateReminder(state, latestInbound)) {
      const reminder = buildReminder(opportunity, latestInbound);
      proposals.push({
        id: stableId("agent", ["create_reminder", latestInbound.id]),
        kind: "create_reminder",
        title: "创建待办提醒",
        targetLabel: `${opportunity.company} · ${opportunity.role}`,
        rationale: "这条消息包含需要及时处理的招聘流程节点。",
        preview: `${reminder.title}\n${new Date(reminder.dueAt).toLocaleString()}`,
        confidence: "high",
        requiresReview: false,
        target: {
          conversationId: conversation.id,
          opportunityId: opportunity.id,
          messageId: latestInbound.id
        }
      });
    }

    const inferredStatus = statusFromIntent(latestInbound.intent);
    if (shouldUpdateStatus(opportunity, inferredStatus)) {
      proposals.push({
        id: stableId("agent", ["update_status", opportunity.id, latestInbound.id, inferredStatus]),
        kind: "update_status",
        title: "更新岗位状态",
        targetLabel: `${opportunity.company} · ${opportunity.role}`,
        rationale: "最新消息和当前岗位阶段不一致。",
        preview: `状态：${opportunity.status} -> ${inferredStatus}`,
        confidence: "medium",
        requiresReview: false,
        target: {
          conversationId: conversation.id,
          opportunityId: opportunity.id,
          messageId: latestInbound.id
        }
      });
    }

    if (profile && shouldTailorResume(state, profile, opportunity, latestInbound)) {
      proposals.push({
        id: stableId("agent", ["tailor_resume", profile.id, opportunity.id, latestInbound.id]),
        kind: "tailor_resume",
        title: "生成岗位版简历",
        targetLabel: `${opportunity.company} · ${opportunity.role}`,
        rationale: "岗位已进入沟通/测评/面试阶段，可以提前准备定制简历。",
        preview: latestInbound.body.slice(0, 260),
        confidence: "low",
        requiresReview: true,
        target: {
          conversationId: conversation.id,
          opportunityId: opportunity.id,
          messageId: latestInbound.id,
          resumeId: profile.id
        }
      });
    }
  }

  return proposals.sort(compareProposals).slice(0, 12);
}

export function executeAgentProposal(
  state: AppState,
  proposal: AgentProposal
): AgentExecutionResult {
  const conversation = state.conversations.find(
    (item) => item.id === proposal.target.conversationId
  );
  const opportunity = state.opportunities.find((item) => item.id === proposal.target.opportunityId);
  const messages = conversation
    ? state.messages.filter((message) => message.conversationId === conversation.id)
    : [];
  const latestInbound =
    messages.find((message) => message.id === proposal.target.messageId) ??
    [...messages].reverse().find((message) => message.direction === "inbound");

  switch (proposal.kind) {
    case "create_reminder": {
      if (!opportunity || !latestInbound) return unchanged(state, "未找到提醒来源");
      const reminder = buildReminder(opportunity, latestInbound);
      if (state.reminders.some((item) => item.id === reminder.id)) {
        return unchanged(state, "提醒已存在");
      }
      return {
        state: {
          ...state,
          reminders: [...state.reminders, reminder]
        },
        message: "Agent 已创建待办提醒",
        selectedConversationId: conversation?.id
      };
    }
    case "update_status": {
      if (!opportunity || !latestInbound) return unchanged(state, "未找到岗位状态来源");
      const nextStatus = statusFromIntent(latestInbound.intent);
      return {
        state: {
          ...state,
          opportunities: state.opportunities.map((item) =>
            item.id === opportunity.id
              ? { ...item, status: nextStatus, updatedAt: isoNow() }
              : item
          )
        },
        message: "Agent 已更新岗位状态",
        selectedConversationId: conversation?.id
      };
    }
    case "tailor_resume": {
      if (!opportunity || !latestInbound) return unchanged(state, "未找到岗位上下文");
      const profile = state.resumeProfiles.find((item) => item.id === proposal.target.resumeId);
      if (!profile) return unchanged(state, "未找到基础简历");
      const result = tailorResume(profile, latestInbound.body, opportunity.role);
      return {
        state: {
          ...state,
          resumeVersions: [...state.resumeVersions, result.version]
        },
        message: `Agent 已生成岗位版简历，匹配度 ${result.matchScore}%`,
        selectedConversationId: conversation?.id,
        resumeVersion: result.version
      };
    }
    default:
      return unchanged(state, "未知 Agent 动作");
  }
}

function shouldCreateReminder(state: AppState, latestInbound: Message) {
  if (latestInbound.intent === "general" || latestInbound.intent === "rejection") return false;
  return !state.reminders.some((reminder) => reminder.sourceId === latestInbound.id && !reminder.done);
}

function shouldUpdateStatus(opportunity: Opportunity, inferredStatus: Opportunity["status"]) {
  if (inferredStatus === "applied") return false;
  if (opportunity.status === "offer" || opportunity.status === "rejected") return false;
  return opportunity.status !== inferredStatus;
}

function shouldTailorResume(
  state: AppState,
  profile: ResumeProfile,
  opportunity: Opportunity,
  latestInbound: Message
) {
  if (!["interview", "assessment", "in_conversation"].includes(opportunity.status)) return false;
  if (latestInbound.body.length < 36) return false;
  return !state.resumeVersions.some(
    (version) => version.resumeId === profile.id && version.targetRole === opportunity.role
  );
}

function buildReminder(opportunity: Opportunity, message: Message): Reminder {
  const dueAt = new Date(message.sentAt);
  dueAt.setHours(dueAt.getHours() + (message.intent === "interview_invite" ? 4 : 12));
  return {
    id: stableId("rem", ["agent", message.id]),
    sourceType: "message",
    sourceId: message.id,
    title: `${opportunity.company} ${opportunity.role}: ${reminderTitle(message.intent)}`,
    dueAt: dueAt.toISOString(),
    priority: message.intent === "interview_invite" || message.intent === "assessment" ? "high" : "normal",
    done: false
  };
}

function reminderTitle(intent: Message["intent"]) {
  switch (intent) {
    case "interview_invite":
      return "确认面试安排";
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

function compareProposals(left: AgentProposal, right: AgentProposal) {
  const kindWeight: Record<AgentProposalKind, number> = {
    create_reminder: 3,
    update_status: 2,
    tailor_resume: 1
  };
  const confidenceWeight = { high: 3, medium: 2, low: 1 };
  return (
    kindWeight[right.kind] - kindWeight[left.kind] ||
    confidenceWeight[right.confidence] - confidenceWeight[left.confidence]
  );
}

function groupMessagesByConversation(messages: Message[]) {
  const map = new Map<string, Message[]>();
  for (const message of messages) {
    map.set(message.conversationId, [...(map.get(message.conversationId) ?? []), message]);
  }
  return map;
}

function unchanged(state: AppState, message: string): AgentExecutionResult {
  return { state, message };
}
