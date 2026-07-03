import assert from "node:assert/strict";
import test from "node:test";
import { assessRecruitingMessageQuality } from "../src/domain/recruitingQuality.ts";

test("rejects empty shell recruiting-looking text", () => {
  const quality = assessRecruitingMessageQuality({
    platform: "boss",
    company: "未识别公司",
    role: "招聘要求",
    text: `招聘要求
岗位
职位
打开来源
立即沟通
投递简历`
  });

  assert.equal(quality.valid, false);
  assert.match(quality.reason, /空壳|不足/);
});

test("accepts complete job description content", () => {
  const quality = assessRecruitingMessageQuality({
    platform: "boss",
    company: "柠檬微趣",
    role: "C++开发实习生",
    text: `岗位名称：C++开发实习生
公司：柠檬微趣
职位描述：
1、负责运营系统开发、性能调优和后台服务实现。
任职要求：
1、计算机相关专业，熟悉 C/C++、Linux 和常用数据结构。
2、每周出勤至少 4 天，实习至少三个月。`
  });

  assert.equal(quality.valid, true);
  assert.ok(quality.score >= 3);
});

test("accepts actionable recruiting process notice", () => {
  const quality = assessRecruitingMessageQuality({
    platform: "ats",
    company: "莉莉丝游戏",
    role: "客户端开发实习生",
    text: "莉莉丝游戏邀请你参加客户端开发实习生在线笔试，请在 48 小时内完成测评，试卷链接已发送到邮箱。"
  });

  assert.equal(quality.valid, true);
});

test("accepts concise offer notice without full JD", () => {
  const quality = assessRecruitingMessageQuality({
    platform: "email",
    company: "字节跳动",
    role: "",
    text: "【字节跳动】Offer Letter 发放通知。恭喜你通过招聘流程，请查看附件并确认录用意向。"
  });

  assert.equal(quality.valid, true);
  assert.match(quality.signals.join(" "), /Offer|录用/);
});

test("accepts very short offer subject as a strong recruiting signal", () => {
  const quality = assessRecruitingMessageQuality({
    platform: "email",
    company: "",
    role: "",
    text: "恭喜你已被拟录用，请确认 Offer。"
  });

  assert.equal(quality.valid, true);
  assert.match(quality.signals.join(" "), /Offer|录用/);
});
