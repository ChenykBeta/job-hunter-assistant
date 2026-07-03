import { mergeBatch } from "../domain/normalization.ts";
import type { AppState, Conversation, NormalizedBatch, Opportunity } from "../domain/types";

export const emptyState: AppState = {
  platformAccounts: [],
  emailAccounts: [],
  opportunities: [],
  conversations: [],
  messages: [],
  reminders: [],
  resumeProfiles: [],
  resumeVersions: [],
  draftReplies: [],
  quickReplyTemplates: [],
  llmSettings: {
    enabled: false,
    providerName: "OpenAI Compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-4o-mini",
    temperature: 0.4
  }
};

const STORAGE_KEY = "job-hub-agent-state-v1";

export interface AppRepository {
  load(): Promise<AppState>;
  save(state: AppState): Promise<void>;
  importBatch(batch: NormalizedBatch): Promise<AppState>;
}

export async function createRepository(): Promise<AppRepository> {
  const invoke = await getTauriInvoke();
  if (invoke) return new TauriRepository(invoke);
  return new BrowserRepository();
}

class BrowserRepository implements AppRepository {
  async load(): Promise<AppState> {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(emptyState);
    try {
      return { ...structuredClone(emptyState), ...JSON.parse(raw) };
    } catch {
      return structuredClone(emptyState);
    }
  }

  async save(state: AppState): Promise<void> {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  async importBatch(batch: NormalizedBatch): Promise<AppState> {
    const current = await this.load();
    const next = applyBatch(current, batch);
    await this.save(next);
    return next;
  }
}

class TauriRepository implements AppRepository {
  constructor(private readonly invoke: Invoke) {}

  async load(): Promise<AppState> {
    return this.invoke<AppState>("load_app_state");
  }

  async save(state: AppState): Promise<void> {
    await this.invoke("save_app_state", { state });
  }

  async importBatch(batch: NormalizedBatch): Promise<AppState> {
    return this.invoke<AppState>("import_batch", { batch });
  }
}

export function applyBatch(current: AppState, batch: NormalizedBatch): AppState {
  return {
    ...current,
    opportunities: mergeOpportunities(current.opportunities, batch.opportunities),
    conversations: mergeConversations(current.conversations, batch.conversations),
    messages: mergeBatch(current.messages, batch.messages).sort((left, right) =>
      left.sentAt.localeCompare(right.sentAt)
    ),
    reminders: mergeBatch(current.reminders, batch.reminders)
  };
}

function mergeOpportunities(current: Opportunity[], incoming: Opportunity[]): Opportunity[] {
  const merged = new Map<string, Opportunity>();
  for (const item of current) merged.set(item.id, item);
  for (const item of incoming) {
    const previous = merged.get(item.id);
    if (!previous) {
      merged.set(item.id, item);
      continue;
    }
    merged.set(item.id, {
      ...previous,
      ...item,
      company: item.company !== "未识别公司" ? item.company : previous.company,
      role: item.role !== "未识别岗位" ? item.role : previous.role,
      status: pickOpportunityStatus(previous, item),
      priority: previous.priority === "high" || item.priority === "high" ? "high" : item.priority,
      updatedAt: previous.updatedAt > item.updatedAt ? previous.updatedAt : item.updatedAt,
      sourceUrl: item.sourceUrl ?? previous.sourceUrl
    });
  }
  return Array.from(merged.values());
}

function mergeConversations(current: Conversation[], incoming: Conversation[]): Conversation[] {
  const merged = new Map<string, Conversation>();
  for (const item of current) merged.set(item.id, item);
  for (const item of incoming) {
    const previous = merged.get(item.id);
    if (!previous) {
      merged.set(item.id, item);
      continue;
    }
    merged.set(item.id, {
      ...previous,
      ...item,
      contactName: item.contactName !== "招聘方" ? item.contactName : previous.contactName,
      unreadCount: previous.unreadCount + item.unreadCount,
      lastMessageAt: previous.lastMessageAt > item.lastMessageAt ? previous.lastMessageAt : item.lastMessageAt
    });
  }
  return Array.from(merged.values());
}

function pickOpportunityStatus(previous: Opportunity, incoming: Opportunity): Opportunity["status"] {
  const priority: Record<Opportunity["status"], number> = {
    watching: 0,
    applied: 1,
    in_conversation: 2,
    assessment: 3,
    interview: 4,
    offer: 5,
    rejected: 6,
    archived: 7
  };
  return priority[incoming.status] >= priority[previous.status] ? incoming.status : previous.status;
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

async function getTauriInvoke(): Promise<Invoke | null> {
  const hasTauri = "__TAURI_INTERNALS__" in globalThis || "__TAURI__" in globalThis;
  if (!hasTauri) return null;

  try {
    const module = await import("@tauri-apps/api/core");
    return module.invoke as Invoke;
  } catch {
    return null;
  }
}
