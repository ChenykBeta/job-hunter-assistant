import assert from "node:assert/strict";
import test from "node:test";
import { executeAgentProposal, inspectAgentState } from "../src/agent/runtime.ts";
import type { AppState } from "../src/domain/types.ts";

function baseState(): AppState {
  return {
    platformAccounts: [],
    opportunities: [
      {
        id: "opp_1",
        company: "示例科技",
        role: "前端开发实习生",
        platform: "boss",
        status: "applied",
        priority: "normal",
        updatedAt: "2026-06-24T08:00:00.000Z"
      }
    ],
    conversations: [
      {
        id: "conv_1",
        opportunityId: "opp_1",
        platform: "boss",
        contactName: "HR",
        unreadCount: 1,
        lastMessageAt: "2026-06-24T08:00:00.000Z"
      }
    ],
    messages: [
      {
        id: "msg_1",
        conversationId: "conv_1",
        direction: "inbound",
        sender: "HR",
        body: "同学你好，方便确认一下视频面试时间吗？请准备一个 React 项目介绍。",
        sentAt: "2026-06-24T08:00:00.000Z",
        intent: "interview_invite",
        source: "browser_extension"
      }
    ],
    reminders: [],
    resumeProfiles: [
      {
        id: "resume_1",
        title: "基础简历",
        baseFacts: [
          {
            id: "fact_1",
            category: "project",
            text: "React TypeScript 项目：实现统一收件箱和本地提醒",
            tags: ["react", "typescript"]
          }
        ],
        createdAt: "2026-06-24T08:00:00.000Z",
        updatedAt: "2026-06-24T08:00:00.000Z"
      }
    ],
    resumeVersions: [],
    draftReplies: []
  };
}

test("agent inspects state and proposes next actions", () => {
  const proposals = inspectAgentState(baseState());

  assert.ok(proposals.some((proposal) => proposal.kind === "create_reminder"));
  assert.ok(proposals.some((proposal) => proposal.kind === "update_status"));
  assert.ok(proposals.every((proposal) => proposal.kind !== "reply_draft"));
  assert.ok(proposals.every((proposal) => proposal.preview.length > 0));
});

test("agent executes status update without touching unrelated records", () => {
  const state = baseState();
  const proposal = inspectAgentState(state).find((item) => item.kind === "update_status");
  assert.ok(proposal);

  const result = executeAgentProposal(state, proposal);

  assert.equal(result.state.opportunities[0].status, "interview");
  assert.equal(result.state.messages.length, state.messages.length);
  assert.equal(result.state.conversations.length, state.conversations.length);
});
