import assert from "node:assert/strict";
import test from "node:test";
import { inferJdFromOpportunitiesTool } from "../src/agent/resumeTools.ts";
import type { AppState } from "../src/domain/types.ts";

function stateWithMessage(body: string): AppState {
  return {
    platformAccounts: [],
    opportunities: [
      {
        id: "opp_1",
        company: "示例公司",
        role: "前端开发实习生",
        platform: "manual",
        status: "applied",
        priority: "normal",
        updatedAt: "2026-06-26T08:00:00.000Z"
      }
    ],
    conversations: [
      {
        id: "conv_1",
        opportunityId: "opp_1",
        platform: "manual",
        contactName: "HR",
        unreadCount: 1,
        lastMessageAt: "2026-06-26T08:00:00.000Z"
      }
    ],
    messages: [
      {
        id: "msg_1",
        conversationId: "conv_1",
        direction: "inbound",
        sender: "HR",
        body,
        sentAt: "2026-06-26T08:00:00.000Z",
        intent: "general",
        source: "manual"
      }
    ],
    reminders: [],
    resumeProfiles: [],
    resumeVersions: [],
    draftReplies: [],
    llmSettings: {
      enabled: false,
      providerName: "OpenAI Compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-4o-mini",
      temperature: 0.4
    }
  };
}

test("does not infer JD from a plain interview notice", async () => {
  const result = await inferJdFromOpportunitiesTool(
    stateWithMessage("岗位：前端开发实习生\nHR 已发来面试邀约，请确认视频面试时间。"),
    "conv_1"
  );

  assert.equal(result.ok, false);
});

test("infers target role from a real JD-like message", async () => {
  const result = await inferJdFromOpportunitiesTool(
    stateWithMessage(
      "岗位：客户端开发实习生\n岗位职责：1. 负责 App 客户端功能开发；2. 协作完成性能优化。\n任职要求：熟悉 Java 或 Kotlin，了解数据结构和操作系统。"
    ),
    "conv_1"
  );

  assert.equal(result.ok, true);
  assert.equal(result.targetRole, "客户端开发实习生");
  assert.match(result.jobDescription, /任职要求/);
});

test("infers JD from a URL inside a message", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      "<html><body><h1>岗位：后端开发实习生</h1><p>岗位职责：1. 负责服务端接口开发。</p><p>任职要求：熟悉 Java、SQL、Linux。</p></body></html>",
      { status: 200, headers: { "Content-Type": "text/html" } }
    );

  try {
    const state = stateWithMessage("这个岗位详情看这里：https://jobs.example.com/123");
    const result = await inferJdFromOpportunitiesTool(state, "conv_1");

    assert.equal(result.ok, true);
    assert.equal(result.targetRole, "后端开发实习生");
    assert.equal(result.sourceUrl, "https://jobs.example.com/123");
    assert.match(result.jobDescription, /服务端接口开发/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("falls back to local JD proxy when direct fetch fails", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("https://jobs.example.com")) {
      throw new TypeError("Failed to fetch");
    }
    assert.ok(url.startsWith("http://127.0.0.1:8787/fetch?url="));
    return new Response(
      JSON.stringify({
        ok: true,
        status: 200,
        contentType: "text/html",
        text:
          "<html><body>岗位：数据分析实习生<br>岗位职责：1. 负责业务数据分析。<br>任职要求：熟悉 SQL、Python。</body></html>"
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const state = stateWithMessage("JD 链接：https://jobs.example.com/data");
    const result = await inferJdFromOpportunitiesTool(state, "conv_1");

    assert.equal(result.ok, true);
    assert.equal(result.targetRole, "数据分析实习生");
    assert.match(result.jobDescription, /业务数据分析/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
