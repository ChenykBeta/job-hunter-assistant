import { isRecruitingEmail, parseRecruitingEmail } from "../domain/mailParser.ts";
import { assessRecruitingMessageQuality } from "../domain/recruitingQuality.ts";
import { assessRecruitingMessageQualityWithAi, extractOpportunityMetaWithAi } from "./llmClient.ts";
import { refineBatchWithDeepRecruitingAnalysis } from "./recruitingDeepAnalysis.ts";
import { applyBatch } from "../storage/repository.ts";
import type { AppState, EmailAccount, NormalizedBatch, RawRecruitingEmail } from "../domain/types.ts";

const EMAIL_ACCOUNT_SYNC_CONCURRENCY = 3;
const EMAIL_ANALYSIS_CONCURRENCY = 4;

export interface EmailSyncResult {
  accountId: string;
  accountName: string;
  newMessages: number;
  scannedMessages: number;
  candidateMessages: number;
  returnedEmails: number;
  existingMessages: number;
  filteredMessages: number;
  folders: string[];
  diagnostics?: EmailSyncDiagnostics;
  errors: string[];
}

export interface EmailSyncDiagnostics {
  host?: string;
  port?: number;
  secure?: boolean;
  connectionAttempts?: Array<{
    host?: string;
    port?: number;
    secure?: boolean;
    doSTARTTLS?: boolean;
    ok?: boolean;
    error?: string;
  }>;
  lookbackDays?: number;
  maxMessages?: number;
  maxMessagesPerMailbox?: number;
  maxMailboxes?: number;
  scannedFolders?: number;
  scannedMessages?: number;
  candidateMessages?: number;
  returnedEmails?: number;
  skippedDuplicates?: number;
  folders?: Array<{
    path: string;
    specialUse?: string;
    scanned?: number;
    candidates?: number;
    returned?: number;
    errors?: string[];
  }>;
}

interface EmailSyncResponse {
  ok: boolean;
  emails?: RawRecruitingEmail[];
  diagnostics?: EmailSyncDiagnostics;
  error?: string;
}

export async function syncEmailAccounts(
  accounts: EmailAccount[],
  currentState: AppState
): Promise<{ state: AppState; results: EmailSyncResult[] }> {
  let state = { ...currentState };
  const existingIds = new Set(state.messages.map((message) => message.id));

  const accountOutputs = await mapLimit(accounts, EMAIL_ACCOUNT_SYNC_CONCURRENCY, (account) =>
    fetchAndAnalyzeEmailAccount(account, currentState)
  );
  const results = accountOutputs.map((output) => output.result);

  for (const output of accountOutputs) {
    for (const batch of output.batches) {
      const newBatchMessages = batch.messages.filter((message) => !existingIds.has(message.id));
      if (newBatchMessages.length === 0) {
        output.result.existingMessages += batch.messages.length;
        continue;
      }
      for (const message of newBatchMessages) existingIds.add(message.id);
      state = applyBatch(state, { ...batch, messages: newBatchMessages });
      output.result.newMessages += newBatchMessages.length;
    }
    if (output.connected) {
      state = {
        ...state,
        emailAccounts: state.emailAccounts.map((item) =>
          item.id === output.accountId ? { ...item, lastSyncedAt: new Date().toISOString() } : item
        )
      };
    }
  }

  return { state, results };
}

async function fetchAndAnalyzeEmailAccount(
  account: EmailAccount,
  state: AppState
): Promise<{ accountId: string; connected: boolean; result: EmailSyncResult; batches: NormalizedBatch[] }> {
  const result: EmailSyncResult = {
    accountId: account.id,
    accountName: account.displayName || account.emailAddress,
    newMessages: 0,
    scannedMessages: 0,
    candidateMessages: 0,
    returnedEmails: 0,
    existingMessages: 0,
    filteredMessages: 0,
    folders: [],
    errors: []
  };

  try {
    const response = await fetch("http://127.0.0.1:8787/email/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(account)
    });
    const data = (await response.json()) as EmailSyncResponse;
    result.diagnostics = data.diagnostics;
    result.scannedMessages = data.diagnostics?.scannedMessages ?? 0;
    result.candidateMessages = data.diagnostics?.candidateMessages ?? 0;
    result.returnedEmails = data.diagnostics?.returnedEmails ?? 0;
    result.folders = data.diagnostics?.folders?.map((folder) => folder.path).filter(Boolean) ?? [];
    if (!response.ok || !data.ok) {
      throw new Error(data.error || `${response.status} ${response.statusText}`);
    }

    const emails = data.emails ?? [];
    result.candidateMessages = data.diagnostics?.candidateMessages ?? emails.length;
    result.returnedEmails = data.diagnostics?.returnedEmails ?? emails.length;
    const analyzed = await mapLimit(emails, EMAIL_ANALYSIS_CONCURRENCY, (email) =>
      analyzeRecruitingEmail(email, state)
    );
    const batches: NormalizedBatch[] = [];
    for (const item of analyzed) {
      if (item.filtered || !item.batch) {
        result.filteredMessages += 1;
        continue;
      }
      batches.push(item.batch);
    }
    return { accountId: account.id, connected: true, result, batches };
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return { accountId: account.id, connected: false, result, batches: [] };
  }
}

async function analyzeRecruitingEmail(
  email: RawRecruitingEmail,
  state: AppState
): Promise<{ filtered: boolean; batch?: NormalizedBatch }> {
  if (!isRecruitingEmail(email)) return { filtered: true };
  let batch = parseRecruitingEmail(email);
  const text = emailAnalysisText(email);
  const deepAnalysis = await refineBatchWithDeepRecruitingAnalysis({
    batch,
    text,
    state,
    platform: batch.opportunities[0]?.platform ?? "email"
  });
  if (deepAnalysis.usedAi) {
    return deepAnalysis.batch ? { filtered: false, batch: deepAnalysis.batch } : { filtered: true };
  }
  batch = await refineBatchMetaWithAi(batch, email, state);
  const qualityOk = await validateEmailBatchQuality(batch, email, state);
  return qualityOk ? { filtered: false, batch } : { filtered: true };
}

async function mapLimit<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(Math.max(concurrency, 1), items.length) }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  });
  await Promise.all(runners);
  return results;
}

function emailAnalysisText(email: RawRecruitingEmail): string {
  return `${email.from}\n${email.subject}\n${email.body}`.slice(0, 5000);
}

async function validateEmailBatchQuality(
  batch: ReturnType<typeof parseRecruitingEmail>,
  email: RawRecruitingEmail,
  state: AppState
): Promise<boolean> {
  const opportunity = batch.opportunities[0];
  const text = emailAnalysisText(email);
  const localQuality = assessRecruitingMessageQuality({
    text,
    platform: opportunity?.platform,
    company: opportunity?.company,
    role: opportunity?.role
  });
  if (!localQuality.valid && !localQuality.requiresAiReview) return false;
  if (!localQuality.requiresAiReview) return true;

  const aiQuality = await assessRecruitingMessageQualityWithAi({
    settings: state.llmSettings,
    platform: opportunity?.platform ?? "email",
    company: opportunity?.company,
    role: opportunity?.role,
    text,
    localQuality
  });
  return (aiQuality ?? localQuality).valid;
}

async function refineBatchMetaWithAi(
  batch: ReturnType<typeof parseRecruitingEmail>,
  email: RawRecruitingEmail,
  state: AppState
): Promise<ReturnType<typeof parseRecruitingEmail>> {
  const opportunity = batch.opportunities[0];
  if (!opportunity) return batch;
  const needsCompany = !opportunity.company || opportunity.company === "未识别公司";
  const needsRole = !opportunity.role || opportunity.role === "未识别岗位";

  try {
    const extracted = await extractOpportunityMetaWithAi({
      settings: state.llmSettings,
      currentCompany: opportunity.company,
      currentRole: opportunity.role,
      text: `${email.from}\n${email.subject}\n${email.body}`
    });
    if (!extracted) return batch;
    const company = extracted.company || (needsCompany ? opportunity.company : opportunity.company);
    const role = extracted.role || (needsRole ? opportunity.role : opportunity.role);
    return {
      ...batch,
      opportunities: batch.opportunities.map((item) => ({ ...item, company, role }))
    };
  } catch {
    return batch;
  }
}
