import assert from "node:assert/strict";
import test from "node:test";
import { isRecruitingEmail, parseRecruitingEmail, stripHtml } from "../src/domain/mailParser.ts";

// ── 基础解析 ──

test("parses ATS interview email into normalized opportunity and reminder", () => {
  const batch = parseRecruitingEmail({
    id: "mail_1",
    from: "Moka <notice@mokahr.com>",
    subject: "字节跳动邀请你确认前端开发实习生面试",
    body: "公司：字节跳动\n岗位：前端开发实习生\n请确认视频面试时间。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });

  assert.equal(batch.opportunities[0].company, "字节跳动");
  assert.equal(batch.opportunities[0].role, "前端开发实习生");
  assert.equal(batch.opportunities[0].status, "interview");
  assert.equal(batch.conversations[0].platform, "ats");
  assert.equal(batch.messages[0].intent, "interview_invite");
  assert.match(batch.messages[0].sourceUrl ?? "", /^mailto:/);
  assert.match(batch.opportunities[0].sourceUrl ?? "", /^mailto:/);
  assert.equal(batch.reminders.length, 1);
});

test("uses provider email source URL when available", () => {
  const batch = parseRecruitingEmail({
    id: "mail_2",
    from: "HR <hr@example.com>",
    subject: "Offer Letter 发放通知",
    body: "恭喜你通过招聘流程，请确认录用意向。",
    receivedAt: "2026-06-23T02:00:00.000Z",
    sourceUrl: "https://mail.google.com/mail/u/me@example.com/#search/rfc822msgid%3Aabc"
  });

  assert.equal(batch.messages[0].sourceUrl, "https://mail.google.com/mail/u/me@example.com/#search/rfc822msgid%3Aabc");
  assert.equal(batch.opportunities[0].sourceUrl, "https://mail.google.com/mail/u/me@example.com/#search/rfc822msgid%3Aabc");
});

test("strips basic html email markup", () => {
  const result = stripHtml("<p>岗位：客户端实习生</p><br><strong>请完成测评</strong>");

  assert.match(result, /岗位：客户端实习生/);
  assert.match(result, /请完成测评/);
  assert.doesNotMatch(result, /<strong>/);
});

// ── 垃圾/营销邮件过滤 ──

test("filters unrelated promotional emails", () => {
  assert.equal(
    isRecruitingEmail({
      from: "Spotify <no-reply@spotify.com>",
      subject: "Premium 限时优惠",
      body: "订阅 Spotify Premium，畅听音乐。unsubscribe"
    }),
    false
  );
  assert.equal(
    isRecruitingEmail({
      from: "Moka <notice@mokahr.com>",
      subject: "你收到一个面试邀约",
      body: "岗位：后端开发实习生\n请确认面试时间。"
    }),
    true
  );
});

test("filters BOSS直聘 spam with fake company and keyword-stuffed role", () => {
  const spamEmail = {
    from: "BOSS直聘 <notification@zhipin.com>",
    subject: "你有一条新消息",
    body: `从业者

## 咸阳站找副业政企校招高薪海归驻外测评职Q

打开来源面试

**招聘方**面试邀约
岗位名称：咸阳站找副业政企校招高薪海归驻外测评职Q
公司：从业者
消息摘要：
面试邀请
简历代投
简历优化
简历模板`
  };
  assert.equal(isRecruitingEmail(spamEmail), false);
});

test("filters BOSS直聘 spam with resume optimization service", () => {
  assert.equal(
    isRecruitingEmail({
      from: "BOSS直聘 <service@zhipin.com>",
      subject: "简历优化服务",
      body: "简历代投\n简历优化\n面试辅导\n内推包过"
    }),
    false
  );
});

test("filters recruiting-looking empty shell email", () => {
  assert.equal(
    isRecruitingEmail({
      from: "BOSS直聘 <notification@zhipin.com>",
      subject: "你有一条招聘消息",
      body: "招聘\n岗位\n职位\n打开来源\n立即沟通\n投递简历"
    }),
    false
  );
});

test("accepts concise offer email and marks opportunity as offer", () => {
  const email = {
    from: "ByteDance Recruiting <offer@bytedance.com>",
    subject: "【字节跳动】Offer Letter 发放通知",
    body: "恭喜你通过招聘流程，请查看附件 Offer Letter，并在系统中确认录用意向。",
    receivedAt: "2026-06-30T02:00:00.000Z"
  };

  assert.equal(isRecruitingEmail(email), true);
  const batch = parseRecruitingEmail(email);
  assert.equal(batch.messages[0].intent, "offer");
  assert.equal(batch.opportunities[0].status, "offer");
  assert.equal(batch.opportunities[0].priority, "high");
});

// ── 公司名提取（多种格式） ──

test("extracts company from '公司：XXX' format", () => {
  const batch = parseRecruitingEmail({
    from: "HR <hr@example.com>",
    subject: "面试邀请",
    body: "公司：华为技术有限公司\n岗位：前端开发工程师\n请确认面试时间。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].company, /华为/);
});

test("extracts company from 【XXX】 bracket format", () => {
  const batch = parseRecruitingEmail({
    from: "noreply@mokahr.com",
    subject: "【腾讯】面试邀请 - 后端开发实习生",
    body: "感谢投递腾讯的后端开发实习生岗位。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].company, /腾讯/);
});

test("extracts company from 'XXX有限公司' format", () => {
  const batch = parseRecruitingEmail({
    from: "HR <hr@bytedance.com>",
    subject: "面试通知",
    body: "字节跳动有限公司邀请你参加前端面试。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].company, /字节跳动/);
});

test("extracts company from '来自XXX' format", () => {
  const batch = parseRecruitingEmail({
    from: "recruit@alibaba-inc.com",
    subject: "面试邀请",
    body: "来自阿里巴巴的面试通知\n岗位：算法工程师",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].company, /阿里巴巴/);
});

test("extracts company from '感谢你投递XXX' format", () => {
  const batch = parseRecruitingEmail({
    from: "hr@meituan.com",
    subject: "申请进展更新",
    body: "感谢你投递美团的数据分析实习生岗位，简历已通过筛选。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].company, /美团/);
});

test("extracts company from 'XXX的面试' format", () => {
  const batch = parseRecruitingEmail({
    from: "noreply@xiaomi.com",
    subject: "面试预约",
    body: "小米的面试邀请：请确认你的面试时间。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].company, /小米/);
});

// ── 岗位名提取（多种格式） ──

test("extracts role from '岗位名称：XXX' format (BOSS直聘)", () => {
  const batch = parseRecruitingEmail({
    from: "BOSS直聘 <notification@zhipin.com>",
    subject: "面试邀约",
    body: "公司：阿里巴巴\n岗位名称：Java后端开发工程师\n面试时间：2026-07-01",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.equal(batch.opportunities[0].role, "Java后端开发工程师");
});

test("extracts role from 'XXX实习生' suffix", () => {
  const batch = parseRecruitingEmail({
    from: "HR <hr@company.com>",
    subject: "面试通知",
    body: "恭喜你通过前端开发实习生的简历筛选。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].role, /前端开发实习生/);
});

test("extracts role from subject line 'XXX - 面试邀请'", () => {
  const batch = parseRecruitingEmail({
    from: "noreply@mokahr.com",
    subject: "算法工程师 - 面试邀请",
    body: "请确认你的面试时间。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].role, /算法工程师/);
});

test("extracts role from 【XXX】 bracket in subject", () => {
  const batch = parseRecruitingEmail({
    from: "noreply@zhaopin.com",
    subject: "【数据分析实习生】面试邀约",
    body: "请参加面试。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].role, /数据分析实习生/);
});

test("extracts role from '投递的XXX岗位' format", () => {
  const batch = parseRecruitingEmail({
    from: "hr@tencent.com",
    subject: "岗位申请进展",
    body: "你投递的产品经理岗位已进入面试阶段。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].role, /产品经理/);
});

test("extracts role from '面试邀请：XXX' format", () => {
  const batch = parseRecruitingEmail({
    from: "recruit@huawei.com",
    subject: "面试通知",
    body: "面试邀请：云计算开发工程师\n时间：2026年7月1日",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.match(batch.opportunities[0].role, /云计算开发工程师/);
});

// ── 发件人姓名提取 ──

test("extracts sender name from BOSS直聘 HR format", () => {
  const batch = parseRecruitingEmail({
    from: "BOSS直聘 <notification@zhipin.com>",
    subject: "面试邀约",
    body: "公司：字节跳动\n岗位名称：前端实习生\n张经理HR：你好，收到你的简历了。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.equal(batch.conversations[0].contactName, "张经理");
});

test("extracts sender from email display name", () => {
  const batch = parseRecruitingEmail({
    from: "李HR <lihr@company.com>",
    subject: "面试邀请",
    body: "请确认面试时间。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });
  assert.equal(batch.conversations[0].contactName, "李HR");
});

// ── 关键词堆砌检测 ──

test("detects keyword-stuffed role as spam", () => {
  // 垃圾岗位名：多关键词堆砌
  const spamEmail = {
    from: "spam@zhipin.com",
    subject: "招聘消息",
    body: "岗位名称：校招实习全职高薪海归驻外测评远程兼职\n公司：从业者\n简历代投"
  };
  assert.equal(isRecruitingEmail(spamEmail), false);
});

test("legitimate BOSS直聘 message passes filter", () => {
  const legitEmail = {
    from: "BOSS直聘 <notification@zhipin.com>",
    subject: "面试邀约",
    body: "公司：字节跳动\n岗位名称：前端开发实习生\n张经理邀请你参加面试。"
  };
  assert.equal(isRecruitingEmail(legitEmail), true);
});

test("does not parse company intro section title as role", () => {
  const batch = parseRecruitingEmail({
    from: "字节跳动校园 <campus@bytedance.com>",
    subject: "字节跳动校园招聘投递成功通知",
    body: `Hi，同学
感谢你对字节跳动的关注！我们已经收到你的简历并会认真评估你的简历。
【我们是谁】
字节跳动成立于2012年3月，公司使命为“Inspire Creativity, Enrich Life”。
关注【字节跳动招聘】公众号，了解公司资讯及校招最新动态
字节跳动校园招聘组`,
    receivedAt: "2026-06-23T02:00:00.000Z"
  });

  assert.match(batch.opportunities[0].company, /字节跳动/);
  assert.notEqual(batch.opportunities[0].role, "我们是谁");
  assert.equal(batch.opportunities[0].role, "未识别岗位");
});

test("does not parse byte dance company intro sentences as title parts", () => {
  const batch = parseRecruitingEmail({
    from: "字节跳动校园 <campus@bytedance.com>",
    subject: "字节跳动校园招聘投递成功通知",
    body: `Hi，同学
感谢你对字节跳动的关注！我们已经收到你的简历并会认真评估你的简历。
【我们是谁】
字节跳动成立于2012年3月，公司使命为“Inspire Creativity, Enrich Life”。
字节跳动在全球推出了多款有影响力的产品，包括今日头条、抖音、TikTok、豆包。
字节跳动希望成为一家创新科技公司，在这里，我们为优秀人才提供多元的业务赛道。
关注【字节跳动招聘】公众号，了解公司资讯及校招最新动态
字节跳动期待你的加入，和优秀的人，做有挑战的事！
字节跳动校园招聘组`,
    receivedAt: "2026-06-23T02:00:00.000Z"
  });

  assert.equal(batch.opportunities[0].company, "字节跳动");
  assert.equal(batch.opportunities[0].role, "未识别岗位");
});

test("extracts Moka rejection company and role from feedback notice", () => {
  const batch = parseRecruitingEmail({
    from: "Moka <notice@mokahr.com>",
    subject: "来自北京柠檬微趣科技股份有限公司的应聘反馈通知",
    body: "张三 您好 非常感谢您投递 北京柠檬微趣科技股份有限公司 C++游戏开发实习生（可转正） 职位。 很遗憾，您无法进入后续招聘流程。",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });

  assert.equal(batch.opportunities[0].company, "北京柠檬微趣科技股份有限公司");
  assert.equal(batch.opportunities[0].role, "C++游戏开发实习生（可转正）");
});

test("extracts Lilith written test company and client developer intern role", () => {
  const batch = parseRecruitingEmail({
    from: "莉莉丝游戏 <hr@lilith.com>",
    subject: "莉莉丝游戏邀请您参加笔试",
    body: `亲爱的张三，您好！
非常感谢您关注 莉莉丝游戏 ，恭喜你成功通过简历筛选环节，现邀请你参加莉莉丝【校招储备】客户端开发实习生的在线笔试，请你诚实、认真地作答。以下是笔试相关信息，请您尽快完成：
试卷名称：莉莉丝游戏2027届校招储备-客户端开发实习（在研欧美slg）
【关于我们】
莉莉丝于2013年创立于上海，是集游戏研发与全球发行于一体的游戏公司。`,
    receivedAt: "2026-06-23T02:00:00.000Z"
  });

  assert.equal(batch.opportunities[0].company, "莉莉丝游戏");
  assert.equal(batch.opportunities[0].role, "客户端开发实习生");
});

test("extracts Anker internship rejection company and software test role", () => {
  const batch = parseRecruitingEmail({
    from: '"ANKER" <anker-noreply-hire@mail.feishu.cn>',
    subject: "【安克创新】感谢您参与安克创新实习生招聘",
    body: "Hi，未来创造者张三：感谢您关注安克创新，并投递测试实习生（软件方向）岗位，经过综合评估和慎重考虑，很抱歉地通知您：您的履历与该岗位需求存在一定差异。安克创新校招项目组",
    receivedAt: "2026-06-23T02:00:00.000Z"
  });

  assert.equal(batch.opportunities[0].company, "安克创新");
  assert.equal(batch.opportunities[0].role, "测试实习生（软件方向）");
});
