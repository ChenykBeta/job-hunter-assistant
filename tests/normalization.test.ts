import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConnectorPayload } from "../src/domain/normalization.ts";

test("normalizes browser extension payload", () => {
  const batch = normalizeConnectorPayload({
    source: "browser_extension",
    platform: "boss",
    company: "某科技公司",
    role: "前端开发实习生",
    contactName: "HR",
    capturedAt: "2026-06-23T08:00:00.000Z",
    messages: [{ body: "同学你好，方便参加视频面试吗？" }]
  });

  assert.equal(batch.opportunities[0].platform, "boss");
  assert.equal(batch.opportunities[0].status, "interview");
  assert.equal(batch.conversations[0].unreadCount, 1);
  assert.equal(batch.messages[0].source, "browser_extension");
});

test("deduplicates records by stable id", () => {
  const first = normalizeConnectorPayload({
    source: "browser_extension",
    platform: "nowcoder",
    company: "A 公司",
    role: "客户端实习生",
    messages: [{ body: "请完成测评" }]
  });
  const second = normalizeConnectorPayload({
    source: "browser_extension",
    platform: "nowcoder",
    company: "A 公司",
    role: "客户端实习生",
    messages: [{ body: "请完成测评" }]
  });

  assert.equal(first.opportunities[0].id, second.opportunities[0].id);
  assert.equal(first.conversations[0].id, second.conversations[0].id);
});

test("aggregates same company and role across different sources", () => {
  const fromBoss = normalizeConnectorPayload({
    source: "browser_extension",
    platform: "boss",
    company: "莉莉丝游戏",
    role: "客户端开发实习生",
    url: "https://www.zhipin.com/job/1",
    contactName: "徐一帆",
    messages: [{ body: "请参加笔试" }]
  });
  const fromEmail = normalizeConnectorPayload({
    source: "email",
    platform: "ats",
    company: "莉莉丝游戏",
    role: "客户端开发实习生",
    url: "mailto:hr@lilith.com",
    contactName: "莉莉丝校园招聘",
    messages: [{ body: "莉莉丝游戏邀请您参加笔试" }]
  });

  assert.equal(fromBoss.opportunities[0].id, fromEmail.opportunities[0].id);
  assert.equal(fromBoss.conversations[0].id, fromEmail.conversations[0].id);
});
