import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeRecruitingMessageWithAi,
  assessRecruitingMessageQualityWithAi,
  listAvailableModels
} from "../src/agent/llmClient.ts";

test("lists OpenAI-compatible models from /models", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.example.com/v1/models");
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-key");
    return new Response(
      JSON.stringify({
        data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }, { id: "deepseek-chat" }]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const models = await listAvailableModels({
      baseUrl: "https://api.example.com/v1/",
      apiKey: "test-key"
    });
    assert.deepEqual(models, ["deepseek-chat", "deepseek-reasoner"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("assesses recruiting message quality with OpenAI-compatible API", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.example.com/v1/chat/completions");
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-key");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "deepseek-chat");
    assert.match(body.messages[1].content, /招聘要求/);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                valid: false,
                score: 1,
                reason: "只有招聘标签和按钮文案，没有真实消息正文。",
                requiresAiReview: false,
                signals: ["空壳"]
              })
            }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const quality = await assessRecruitingMessageQualityWithAi({
      settings: {
        enabled: true,
        providerName: "DeepSeek",
        baseUrl: "https://api.example.com/v1",
        apiKey: "test-key",
        model: "deepseek-chat",
        temperature: 0
      },
      platform: "boss",
      company: "未识别公司",
      role: "招聘要求",
      text: "招聘要求\n岗位\n打开来源\n立即沟通",
      localQuality: {
        valid: false,
        score: 2,
        reason: "本地需复核",
        requiresAiReview: true,
        signals: []
      }
    });

    assert.equal(quality?.valid, false);
    assert.equal(quality?.score, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("deep recruiting analysis lets rejection override assessment keywords", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.example.com/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    assert.match(body.messages[1].content, /笔试未通过/);
    return new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              valid: true,
              intent: "rejection",
              status: "rejected",
              company: "莉莉丝游戏",
              role: "客户端开发实习生",
              confidence: 0.93,
              reason: "文本明确说明笔试未通过，属于结果通知。",
              signals: ["笔试未通过", "结果通知"]
            })
          }
        }]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const analysis = await analyzeRecruitingMessageWithAi({
      settings: {
        enabled: true,
        providerName: "DeepSeek",
        baseUrl: "https://api.example.com/v1",
        apiKey: "test-key",
        model: "deepseek-chat",
        temperature: 0
      },
      platform: "email",
      company: "未识别公司",
      role: "未识别岗位",
      localIntent: "assessment",
      localStatus: "assessment",
      text: "莉莉丝游戏客户端开发实习生笔试未通过，感谢参与。"
    });

    assert.equal(analysis?.valid, true);
    assert.equal(analysis?.intent, "rejection");
    assert.equal(analysis?.status, "rejected");
    assert.equal(analysis?.role, "客户端开发实习生");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
