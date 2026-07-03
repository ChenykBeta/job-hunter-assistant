export type Platform =
  | "boss"
  | "nowcoder"
  | "zhaopin"
  | "51job"
  | "email"
  | "ats"
  | "company_site"
  | "manual";

export type OpportunityStatus =
  | "watching"
  | "applied"
  | "in_conversation"
  | "interview"
  | "assessment"
  | "offer"
  | "rejected"
  | "archived";

export type MessageIntent =
  | "interview_invite"
  | "assessment"
  | "material_request"
  | "follow_up"
  | "offer"
  | "rejection"
  | "general";

export type MessageDirection = "inbound" | "outbound" | "system";
export type ReminderPriority = "low" | "normal" | "high";
export type ReplyTone = "polite" | "concise" | "warm";

export interface LlmSettings {
  enabled: boolean;
  providerName: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
}

export interface PlatformAccount {
  id: string;
  platform: Platform;
  displayName: string;
  accountName?: string;
  localNote?: string;
  authMode: "email" | "browser_session" | "manual";
  lastSyncedAt?: string;
}

export interface EmailAccount {
  id: string;
  displayName: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  secure: boolean;
  username: string;
  password: string;
  lastSyncedAt?: string;
}

export interface Opportunity {
  id: string;
  company: string;
  role: string;
  platform: Platform;
  status: OpportunityStatus;
  sourceUrl?: string;
  priority: ReminderPriority;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  opportunityId: string;
  platform: Platform;
  contactName: string;
  unreadCount: number;
  lastMessageAt: string;
}

export interface Message {
  id: string;
  conversationId: string;
  direction: MessageDirection;
  sender: string;
  body: string;
  sentAt: string;
  intent: MessageIntent;
  source: "email" | "browser_extension" | "manual" | "system";
  sourceUrl?: string;
}

export interface Reminder {
  id: string;
  sourceType: "message" | "opportunity" | "resume" | "manual";
  sourceId: string;
  title: string;
  dueAt: string;
  priority: ReminderPriority;
  done: boolean;
}

export interface ResumeFact {
  id: string;
  category: "education" | "project" | "experience" | "skill" | "award";
  text: string;
  tags: string[];
}

export interface ResumeProfile {
  id: string;
  title: string;
  baseFacts: ResumeFact[];
  createdAt: string;
  updatedAt: string;
}

export interface ResumeVersion {
  id: string;
  resumeId: string;
  targetRole: string;
  jdSummary: string;
  content: string;
  changeLog: string[];
  createdAt: string;
}

export interface DraftReply {
  id: string;
  conversationId: string;
  tone: ReplyTone;
  body: string;
  riskFlags: string[];
  createdAt: string;
  approved: boolean;
}

export interface QuickReplyTemplate {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppState {
  platformAccounts: PlatformAccount[];
  emailAccounts: EmailAccount[];
  opportunities: Opportunity[];
  conversations: Conversation[];
  messages: Message[];
  reminders: Reminder[];
  resumeProfiles: ResumeProfile[];
  resumeVersions: ResumeVersion[];
  draftReplies: DraftReply[];
  quickReplyTemplates: QuickReplyTemplate[];
  llmSettings: LlmSettings;
}

export interface RawConnectorPayload {
  source: "browser_extension" | "email" | "manual";
  platform: Platform;
  company?: string;
  role?: string;
  url?: string;
  contactName?: string;
  capturedAt?: string;
  messages: Array<{
    id?: string;
    direction?: MessageDirection;
    sender?: string;
    body: string;
    sentAt?: string;
    sourceUrl?: string;
  }>;
}

export interface RawRecruitingEmail {
  id?: string;
  from: string;
  subject: string;
  body: string;
  receivedAt?: string;
  sourceUrl?: string;
}

export interface NormalizedBatch {
  opportunities: Opportunity[];
  conversations: Conversation[];
  messages: Message[];
  reminders: Reminder[];
}

export interface TailoredResumeResult {
  version: ResumeVersion;
  matchScore: number;
  matchedRequirements: string[];
  missingRequirements: string[];
}
