import type { MessageIntent, OpportunityStatus } from "./types";

const INTENT_PATTERNS: Array<{ intent: MessageIntent; patterns: RegExp[] }> = [
  {
    intent: "interview_invite",
    patterns: [/面试|约面|视频面|电话面|现场面|interview|面谈/i]
  },
  {
    intent: "assessment",
    patterns: [/测评|笔试|在线测试|assessment|test|coding challenge|机试/i]
  },
  {
    intent: "offer",
    patterns: [/offer\s*(letter)?|录用|拟录用|录取|聘用|发放意向|意向书|入职通知|入职邀请|薪资沟通|薪资确认|薪酬确认|三方协议|签约|congratulations|congrats/i]
  },
  {
    intent: "material_request",
    patterns: [/补充|附件|作品集|成绩单|身份证|材料|简历|upload|portfolio|transcript/i]
  },
  {
    intent: "rejection",
    patterns: [/不合适|遗憾|未通过|暂不匹配|拒绝|not selected|unfortunately/i]
  },
  {
    intent: "follow_up",
    patterns: [/还在考虑|方便|确认|回复|沟通|follow up|available/i]
  }
];

export function classifyIntent(text: string): MessageIntent {
  const normalized = text.replace(/\s+/g, " ");
  const match = INTENT_PATTERNS.find((entry) =>
    entry.patterns.some((pattern) => pattern.test(normalized))
  );
  return match?.intent ?? "general";
}

export function statusFromIntent(intent: MessageIntent): OpportunityStatus {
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

export function intentLabel(intent: MessageIntent): string {
  const labels: Record<MessageIntent, string> = {
    interview_invite: "面试邀约",
    assessment: "测评/笔试",
    material_request: "补充材料",
    follow_up: "待沟通",
    offer: "Offer",
    rejection: "结果通知",
    general: "普通消息"
  };
  return labels[intent];
}
