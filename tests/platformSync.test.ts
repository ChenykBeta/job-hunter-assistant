import assert from "node:assert/strict";
import test from "node:test";
import {
  extractFocusedPageSnapshot,
  isBossJobDetailUrl,
  isMeaningfulBossCrawlerMessage,
  openManagedSourceUrl,
  syncAllPlatforms
} from "../src/agent/platformSync.ts";
import { normalizeConnectorPayload } from "../src/domain/normalization.ts";
import type { AppState } from "../src/domain/types.ts";

const testState: AppState = {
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

test("extracts focused job snapshot instead of full page text", () => {
  const snapshot = extractFocusedPageSnapshot(`微信扫码分享 举报
C++开发实习生
职位描述
C++
STL
Linux开发/部署经验
岗位职责：
1、负责运营系统开发，性能调优等；
2、参与后台技术方案制定和相关实现。
任职要求：
1、国家统招本科及以上学历，计算机相关专业优先；
2、熟练使用 C/C++，精通OOP编程思想；
3、熟悉常用数据结构和算法；
4、熟悉 Linux Shell 环境者优先；
5、提供转正机会，外地同学提供免费住宿。
每周出勤至少4天，实习至少三个月
董女士
刚刚活跃
柠檬微趣
·
hr
立即沟通
投递简历`);

  assert.ok(snapshot);
  assert.equal(snapshot.role, "C++开发实习生");
  assert.equal(snapshot.company, "柠檬微趣");
  assert.equal(snapshot.contactName, "董女士");
  assert.match(snapshot.body, /职位描述/);
  assert.match(snapshot.body, /负责运营系统开发/);
  assert.doesNotMatch(snapshot.body, /微信扫码分享/);
  assert.doesNotMatch(snapshot.body, /刚刚活跃/);
  assert.doesNotMatch(snapshot.body, /立即沟通/);
});

test("filters boss chat quick reply noise and parses contact company line", () => {
  const snapshot = extractFocusedPageSnapshot(`部门主管

招聘要求

打开来源面试

董女士柠檬微趣hr
补充材料
岗位名称：招聘要求
公司：部门主管
HR：董女士柠檬微趣hr
我可以把我的简历发给您看看吗？
您好，请问AI Agent应用开发实习生（上海/苏州）还在招吗？我很感兴趣，希望可以进一步沟通。
VAST是一家全球领先的通用大模型公司，致力自研AI 3D及世界模型的基础上打造大众级3D内容创作工具建立3DUGC内容平台，产品网址：https://www.tripo3d.ai，你的简历非常适合该岗位，是否有兴趣了解呢~
后续会给同学安排简历评估
对方已同意，您的附件简历已发送给对方
感谢投递。综合岗位招聘要求，暂时无法
与您进行过沟通的 Boss 都会在左侧列表中显示`);

  assert.ok(snapshot);
  assert.notEqual(snapshot.role, "招聘要求");
  assert.equal(snapshot.company, "柠檬微趣");
  assert.equal(snapshot.contactName, "董女士");
  assert.match(snapshot.body, /后续会给同学安排简历评估|感谢投递/);
  assert.doesNotMatch(snapshot.body, /我可以把我的简历发给您看看吗/);
  assert.doesNotMatch(snapshot.body, /还在招吗/);
  assert.doesNotMatch(snapshot.body, /与您进行过沟通/);
});

test("extracts focused snapshot from browser API resource fields", () => {
  const snapshot = extractFocusedPageSnapshot(`API：https://www.zhipin.com/wapi/zpgeek/friend/list
brandName：莉莉丝游戏
jobName：客户端开发实习生
bossName：徐一帆
bossTitle：HR
message：邀请你参加在线笔试，请尽快完成。`);

  assert.ok(snapshot);
  assert.equal(snapshot.company, "莉莉丝游戏");
  assert.equal(snapshot.role, "客户端开发实习生");
  assert.equal(snapshot.contactName, "徐一帆");
  assert.match(snapshot.body, /在线笔试/);
});

test("keeps concise BOSS chat messages when crawler provides company or role context", () => {
  assert.equal(isMeaningfulBossCrawlerMessage({
    company: "莉莉丝游戏",
    role: "客户端开发实习生",
    contactName: "徐一帆",
    messageBody: "方便聊聊吗"
  }), true);
});

test("rejects empty BOSS crawler shell text", () => {
  assert.equal(isMeaningfulBossCrawlerMessage({
    company: "部门主管",
    role: "招聘要求",
    messageBody: "打开来源"
  }), false);
});

test("detects BOSS job detail URLs for direct opening", () => {
  assert.equal(isBossJobDetailUrl("https://www.zhipin.com/job_detail/c06a54a90342cb130nB72964FFtQ.html?securityId=abc"), true);
  assert.equal(isBossJobDetailUrl("岗位链接：https://www.zhipin.com/job_detail/c06a54a90342cb130nB72964FFtQ.html?securityId=abc~这是一段说明"), true);
  assert.equal(isBossJobDetailUrl("https://www.zhipin.com/web/geek/chat"), false);
  assert.equal(isBossJobDetailUrl("https://www.zhipin.com/web/geek/job?query=前端实习"), false);
});

test("openManagedSourceUrl opens extracted BOSS job detail URL directly", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  try {
    const result = await openManagedSourceUrl(
      "岗位链接：https://www.zhipin.com/job_detail/c06a54a90342cb130nB72964FFtQ.html?securityId=abc~这是一段说明",
      "boss"
    );
    assert.equal(result.ok, true);
    assert.match(requestedUrl, /\/crawler\/boss\/open-user-url\?/);
    assert.doesNotMatch(requestedUrl, /open-chat/);
    assert.match(decodeURIComponent(requestedUrl), /https:\/\/www\.zhipin\.com\/job_detail\/c06a54a90342cb130nB72964FFtQ\.html\?securityId=abc~/);
    assert.doesNotMatch(decodeURIComponent(requestedUrl), /这是一段说明/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("openManagedSourceUrl passes draft only to BOSS job detail opener", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      ok: true,
      assist: { clickedContinue: true, draftFilled: true }
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  try {
    const result = await openManagedSourceUrl(
      "https://www.zhipin.com/job_detail/c06a54a90342cb130nB72964FFtQ.html?securityId=abc",
      "boss",
      { draftReply: "您好，我对这个岗位很感兴趣。" }
    );
    assert.equal(result.ok, true);
    assert.match(requestedUrl, /\/crawler\/boss\/open-user-url\?/);
    assert.doesNotMatch(requestedUrl, /open-chat/);
    assert.match(decodeURIComponent(requestedUrl), /draft=您好，我对这个岗位很感兴趣。/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("openManagedSourceUrl ignores accidental non-string draft values", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      ok: true,
      assist: { ok: true, manualMode: true, passiveOpenOnly: true }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const result = await openManagedSourceUrl(
      "https://www.zhipin.com/web/geek/chat",
      "boss",
      { draftReply: { type: "click" } } as never
    );
    assert.equal(result.ok, true);
    assert.doesNotMatch(requestedUrl, /\[object%20Object\]|\[object Object\]/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("syncs built-in BOSS crawler even without registered platform account", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/crawler\/boss/);
    return new Response(JSON.stringify({
      ok: true,
      events: [
        {
          eventId: "boss_py_builtin_test",
          company: "字节跳动",
          role: "招聘专员",
          contactName: "张女士",
          messageBody: "公司：字节跳动\n岗位：招聘专员\n联系人：张女士\n最近消息：后续会给同学安排简历评估",
          sourceUrl: "https://www.zhipin.com/wapi/zprelation/friend/getGeekFriendList.json",
          capturedAt: "2026-06-30T03:00:00.000Z"
        }
      ],
      errors: []
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const result = await syncAllPlatforms([], testState);
    assert.equal(result.results[0].platform, "boss");
    assert.equal(result.results[0].newMessages, 1);
    assert.equal(result.state.messages[0].sourceUrl, "https://www.zhipin.com/web/geek/chat");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("BOSS sync preserves job detail link from message body as sourceUrl", async () => {
  const originalFetch = globalThis.fetch;
  const jobUrl = "https://www.zhipin.com/job_detail/f58354e5d25f69790nVy2d61FFFV.html?securityId=abc~~";
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/crawler\/boss\/messages\/status/);
    return new Response(JSON.stringify({
      ok: true,
      events: [
        {
          eventId: "boss_py_link_body_test",
          company: "凯读",
          role: "招聘HR",
          contactName: "王千帆",
          messageBody: `公司：凯读\n岗位：招聘HR\n岗位链接：${jobUrl}\n联系人：王千帆\n最近消息：收到简历 感谢投递`,
          sourceUrl: "https://www.zhipin.com/wapi/zprelation/friend/getGeekFriendList.json",
          capturedAt: "2026-06-29T10:44:00.000Z"
        }
      ],
      errors: []
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const result = await syncAllPlatforms([], testState);
    assert.equal(result.state.messages[0].sourceUrl, jobUrl);
    assert.equal(result.state.opportunities[0].sourceUrl, jobUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("BOSS sync restores linked messages even when cache status is not ok", async () => {
  const originalFetch = globalThis.fetch;
  const jobUrl = "https://www.zhipin.com/job_detail/recover123.html?securityId=linked";
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/crawler\/boss\/messages\/status/);
    return new Response(JSON.stringify({
      ok: false,
      events: [
        {
          eventId: "boss_py_recover_linked",
          company: "凯读",
          role: "招聘HR",
          contactName: "王千帆",
          messageBody: `公司：凯读\n岗位：招聘HR\n岗位链接：${jobUrl}\n联系人：王千帆\n最近消息：收到简历 感谢投递`,
          sourceUrl: "https://www.zhipin.com/wapi/zprelation/friend/getGeekFriendList.json",
          capturedAt: "2026-06-29T10:44:00.000Z"
        }
      ],
      errors: ["cache status stale"]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const result = await syncAllPlatforms([], testState);
    assert.equal(result.results[0].newMessages, 1);
    assert.equal(result.state.messages[0].sourceUrl, jobUrl);
    assert.match(result.state.messages[0].body, /岗位链接/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("BOSS sync keeps history and imports linked duplicate for UI preference", async () => {
  const originalFetch = globalThis.fetch;
  const jobUrl = "https://www.zhipin.com/job_detail/f58354e5d25f69790nVy2d61FFFV.html?securityId=pFwNsvkVsf9wd-s11REC7oesJ3AhWgAd5hF_nt6ke1JsLOgjKcZE8cTftQN0naDogELeXFuO7fpNUYVdLWaz-5RpYYyRUsLik4d7ZCkdXPeI6o3hsKQdPKY6zcWQNuxFEgnjo4T4x69o1bmA2wPCeD3cQm2oTRI3eRkwEg8BR28QyA5zZwxkSU12EAAGYOSsWxsho20eyubBhYmLAsbDNA~~";
  const oldBody = [
    "公司：凯读",
    "岗位：招聘HR",
    "联系人：王千帆",
    "最近消息：收到简历 感谢投递 我们评估下尽快反馈哈",
    "未读数：0"
  ].join("\n");
  const newBody = [
    "公司：凯读",
    "岗位：招聘HR",
    `岗位链接：${jobUrl}`,
    "联系人：王千帆",
    "最近消息：收到简历 感谢投递 我们评估下尽快反馈哈",
    "未读数：0"
  ].join("\n");
  const oldBatch = normalizeConnectorPayload({
    source: "browser_extension",
    platform: "boss",
    company: "凯读",
    role: "招聘HR",
    contactName: "王千帆",
    url: "https://www.zhipin.com/web/geek/chat",
    capturedAt: "2026-06-29T10:44:00.000Z",
    messages: [{
      id: "old_no_link",
      direction: "inbound",
      sender: "王千帆",
      body: oldBody,
      sentAt: "2026-06-29T10:44:00.000Z",
      sourceUrl: "https://www.zhipin.com/web/geek/chat"
    }]
  });
  const oldState: AppState = {
    ...testState,
    opportunities: oldBatch.opportunities,
    conversations: oldBatch.conversations,
    messages: oldBatch.messages
  };

  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/crawler\/boss/);
    return new Response(JSON.stringify({
      ok: true,
      events: [{
        eventId: "new_with_link",
        company: "凯读",
        role: "招聘HR",
        contactName: "王千帆",
        messageBody: newBody,
        sourceUrl: jobUrl,
        capturedAt: "2026-06-29T10:44:00.000Z"
      }],
      errors: []
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const result = await syncAllPlatforms([], oldState);
    assert.equal(result.state.messages.length, 2);
    assert.ok(result.state.messages.some((message) => message.id === "old_no_link"));
    const linkedMessage = result.state.messages.find((message) => message.id === "new_with_link");
    assert.ok(linkedMessage);
    assert.match(linkedMessage.body, /岗位链接/);
    assert.equal(linkedMessage.sourceUrl, jobUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
