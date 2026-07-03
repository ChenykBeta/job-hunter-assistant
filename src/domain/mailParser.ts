import { normalizeConnectorPayload } from "./normalization.ts";
import { assessRecruitingMessageQuality } from "./recruitingQuality.ts";
import type { NormalizedBatch, Platform, RawRecruitingEmail } from "./types";

// ── ATS / 招聘平台检测 ──
const ATS_PATTERNS = [
  { name: "Workday", pattern: /workday/i },
  { name: "Greenhouse", pattern: /greenhouse/i },
  { name: "Lever", pattern: /lever/i },
  { name: "Moka", pattern: /moka|mokahr/i },
  { name: "北森", pattern: /beisen|italent|北森/i },
  { name: "牛客", pattern: /nowcoder|牛客/i },
  { name: "智联招聘", pattern: /zhaopin|智联/i },
  { name: "BOSS直聘", pattern: /zhipin|boss直聘|boss/i },
  { name: "前程无忧", pattern: /51job|前程无忧/i },
  { name: "猎聘", pattern: /liepin|猎聘/i },
  { name: "拉勾", pattern: /lagou|拉勾/i },
  { name: "实习僧", pattern: /shixiseng|实习僧/i },
  { name: "脉脉", pattern: /maimai|脉脉/i }
];

// ── BOSS直聘垃圾/推广信息特征 ──
const BOSS_SPAM_SIGNALS = [
  /简历代投/,
  /简历优化/,
  /简历模板/,
  /简历包装/,
  /面试辅导/,
  /内推包过/,
  /付费内推/,
  /快速入职/,
  /代投简历/,
  /职业规划咨询/,
  /求职辅导/,
  /面试技巧培训/,
  /修改简历/,
  /优化简历/
];

// 虚假公司名（BOSS直聘占位符）
const FAKE_COMPANY_NAMES = [
  "从业者", "个人", "未知", "匿名", "求职者", "个人招聘",
  "个人雇主", "招聘者", "HR", "人事", "招聘方", "公司"
];

const SECTION_TITLE_BLACKLIST = [
  "我们是谁", "关于我们", "公司介绍", "公司简介", "企业介绍", "业务介绍",
  "加入我们", "联系我们", "关注我们", "了解更多", "温馨提示", "注意事项",
  "招聘流程", "投递须知", "常见问题", "答疑专区", "申请说明", "邮件说明",
  "消息摘要", "补充材料", "打开来源", "打开来源沟通中", "沟通中"
];

// ── 公开 API ──

export function detectEmailPlatform(email: RawRecruitingEmail): Platform {
  const text = `${email.from} ${email.subject} ${email.body}`;
  if (/nowcoder|牛客/i.test(text)) return "nowcoder";
  if (/liepin|猎聘/i.test(text)) return "email";
  if (/zhaopin|智联/i.test(text)) return "zhaopin";
  if (/51job|前程无忧/i.test(text)) return "51job";
  if (/zhipin|boss直聘|boss/i.test(text)) return "boss";
  if (/lagou|拉勾/i.test(text)) return "email";
  if (/shixiseng|实习僧/i.test(text)) return "shixiseng" as Platform; // 新增
  if (/maimai|脉脉/i.test(text)) return "maimai" as Platform; // 新增
  if (/workday|greenhouse|lever|moka|mokahr|beisen|italent|北森/i.test(text)) return "ats";
  return "email";
}

export function isRecruitingEmail(email: RawRecruitingEmail): boolean {
  const text = stripHtml(`${email.from}\n${email.subject}\n${email.body}`)
    .replace(/\s+/g, " ")
    .slice(0, 6000);

  // 1. 先过滤明确的垃圾/营销邮件
  const negative = /spotify|netflix|steam|github|验证码|verification code|安全提醒|登录提醒|账单|发票|付款|订阅|newsletter|unsubscribe|退订|优惠|促销|广告|活动|营销|快递|物流|订单|invoice|receipt|payment|subscription|password reset/i;

  // 2. 检测是否为 BOSS直聘垃圾推广
  const isBossSpam = detectBossSpam(text);

  // 3. 来自受信平台
  const trustedPlatform = /BOSS直聘|zhipin|牛客|nowcoder|智联|zhaopin|前程无忧|51job|Moka|mokahr|北森|beisen|italent|Workday|Greenhouse|Lever|拉勾|lagou|猎聘|liepin|实习僧|shixiseng|脉脉|maimai/i.test(text);

  // 4. 流程信号
  const processSignal = /面试|笔试|测评|投递|简历|录用|拟录用|录取|聘用|offer\s*(letter)?|入职|入职通知|候选人|求职|招聘流程|申请进展|不合适|已查看|邀约|约面|意向书|三方协议|签约|薪资确认|薪酬确认|congratulations|congrats/i.test(text);

  // 5. 岗位信号
  const jobSignal = /岗位|职位|校招|实习|全职|社招|HR|招聘|简历|申请/i.test(text);

  // 6. JD 明确信号
  const jdSignal = /岗位职责|任职要求|职位描述|工作职责|Job Description|Responsibilities|Qualifications/i.test(text);

  // 如果是 BOSS 垃圾推广，直接排除
  if (isBossSpam) return false;

  if (negative.test(text) && !trustedPlatform && !processSignal && !jdSignal) return false;
  if (!(trustedPlatform || jdSignal || (processSignal && jobSignal))) return false;

  const quality = assessRecruitingMessageQuality({
    text,
    platform: detectEmailPlatform(email),
    company: extractCompany(text, email.from, detectEmailPlatform(email)),
    role: extractRole(text, email.subject)
  });
  return quality.valid || quality.requiresAiReview;
}

export function parseRecruitingEmail(email: RawRecruitingEmail): NormalizedBatch {
  const body = stripHtml(email.body);
  const subject = email.subject.trim();
  const text = `${subject}\n${body}`;
  const platform = detectEmailPlatform({ ...email, body });

  // 完整文本用于提取
  const fullText = `${email.from}\n${text}`;

  const company = extractCompany(fullText, email.from, platform);
  const role = extractRole(fullText, subject);
  const sender = extractSender(email.from, fullText, platform);
  const sourceUrl = email.sourceUrl || `mailto:${email.from.replace(/.*<([^>]+)>.*/, "$1")}?subject=${encodeURIComponent(subject)}`;

  return normalizeConnectorPayload({
    source: "email",
    platform,
    company,
    role,
    url: sourceUrl,
    contactName: sender,
    capturedAt: email.receivedAt,
    messages: [
      {
        id: email.id,
        direction: "inbound",
        sender,
        body: `${subject}\n\n${body}`.trim(),
        sentAt: email.receivedAt,
        sourceUrl
      }
    ]
  });
}

export function stripHtml(input: string): string {
  return input
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// ── BOSS直聘垃圾检测 ──

function detectBossSpam(text: string): boolean {
  // 检测是否包含垃圾推广信号
  const hasSpamSignal = BOSS_SPAM_SIGNALS.some(p => p.test(text));
  if (!hasSpamSignal) return false;

  // 检测公司名是否为虚假占位名
  const companyMatch = text.match(/(?:公司|企业|招聘方|雇主)[:：\s]*([^\n]{2,30})/);
  const companyName = companyMatch?.[1]?.trim() ?? "";

  if (FAKE_COMPANY_NAMES.some(fake => companyName === fake || companyName.includes(fake))) {
    return true;
  }

  // 岗位名是否是多关键词堆砌（超过 20 字且包含多种不相关关键词）
  const roleMatch = text.match(/(?:岗位名称|职位名称|岗位|职位)[:：\s]*([^\n]{2,60})/);
  const roleName = roleMatch?.[1]?.trim() ?? "";
  if (isKeywordStuffedRole(roleName)) return true;

  return hasSpamSignal;
}

/** 检测岗位名是否为关键词堆砌（如"咸阳站找副业政企校招高薪海归驻外测评职Q"） */
function isKeywordStuffedRole(role: string): boolean {
  if (!role || role.length < 8) return false;
  // 包含这些高频关键词组合超过 3 个，且角色名长度 > 15 字
  const keywords = ["校招", "社招", "实习", "全职", "副业", "高薪", "海归", "驻外", "测评", "政企",
    "兼职", "远程", "内推", "急招", "不限", "面议", "双休", "年假", "年终奖"];
  let count = 0;
  for (const kw of keywords) {
    if (role.includes(kw)) count++;
  }
  // 如果角色名超过 15 字且包含 4 个以上不相关关键词，很可能是堆砌
  if (role.length >= 15 && count >= 4) return true;
  // 如果角色名超过 25 字（中文），几乎肯定是堆砌
  if (role.replace(/[A-Za-z0-9+#/（）().\- ]/g, "").length >= 20) return true;
  return false;
}

// ── 发件人姓名提取 ──

function extractSender(from: string, fullText: string, platform: Platform): string {
  // 1. 优先从 quoted name 提取（如 "张三 <zhangsan@company.com>"）
  const quoted = from.match(/^"?([^"<@]+)"?\s*</);
  if (quoted?.[1]) {
    const name = quoted[1].trim();
    // 排除纯邮箱前缀式用户名和平台名（BOSS直聘、智联招聘等）
    const platformNames = ["BOSS直聘", "智联招聘", "前程无忧", "牛客", "猎聘", "拉勾", "实习僧", "脉脉",
      "Moka", "Workday", "Greenhouse", "Lever", "北森"];
    const isPlatformName = platformNames.some(pn => name === pn || name.includes(pn));
    if (!isPlatformName && !/^[a-z0-9._-]+$/i.test(name) && name.length >= 1) {
      return name;
    }
  }

  // 2. 从正文中提取发件人姓名（BOSS直聘等平台名作为发件人的场景）
  const senderPatterns = [
    // "张经理HR" / "李HR" / "王人事"
    /([^\n]{2,6}(?:HR|人事|经理|招聘官|面试官|主管))/,
    // "HR：XXX" / "招聘经理：XXX" / "联系人：XXX"
    /(?:HR|招聘经理|招聘官|面试官|联系人|招聘负责人)[:：\s]*([^\n]{2,10})/,
    // "XXX：你好" / "XXX：您好" 开头
    /^([^\n]{2,8})\s*[:：]\s*(?:你好|您好|同学|你好呀)/m,
    // "XXX 你好" / "XXX 您好"
    /^([^\n]{2,8})\s+(?:你好|您好|同学)/m,
    // "来自XXX" 在 BOSS 消息中
    /来自[:：\s]*([^\n]{2,10})/,
    // "招聘方：XXX"
    /招聘方[:：\s]*([^\n]{2,20})/,
  ];
  for (const p of senderPatterns) {
    const m = fullText.match(p);
    if (m?.[1]) {
      const rawName = m[1].trim();
      // 清理：去掉括号内容、多余空格、尾部头衔
      const name = rawName
        .replace(/[（(].*$/, "")
        .replace(/(HR|人事|招聘经理|招聘官|面试官|主管)$/, "")
        .replace(/[\s,，。.]/g, "")
        .replace(/^(HR|人事|招聘|经理|面试官)/, "");
      if (name.length >= 2 && name.length <= 10 && !/^[a-z0-9._@-]+$/i.test(name)) {
        return name;
      }
    }
  }

  // 3. 从邮件正文签名区提取
  const sigMatch = fullText.match(/(?:此致|敬礼|祝好|谢谢|best regards|sincerely|cheers|发件人)[\s\S]{0,300}$/i);
  if (sigMatch) {
    const chineseNameInSig = sigMatch[0].match(/([\u4e00-\u9fa5]{2,4})\s*(?:HR|人事|招聘|经理|面试官|$)/m);
    if (chineseNameInSig?.[1]) return chineseNameInSig[1].trim();
  }

  // 4. ATS 平台回退
  const ats = ATS_PATTERNS.find((entry) => entry.pattern.test(from));
  if (ats) return ats.name;

  // 5. 从邮箱前缀提取（最后手段）
  const localPart = from.split("@")[0];
  if (localPart) {
    const humanName = localPart.replace(/[._-]+/g, " ").trim();
    if (humanName && !/^[a-z]{1,3}$/i.test(humanName)) return humanName;
  }
  return "招聘通知";
}

// ── 公司名提取 ──

function extractCompany(text: string, from: string, platform: Platform): string {
  const atsCompany = extractAtsCompany(text);
  if (atsCompany) return atsCompany;

  // ── 多模式精确匹配 ──
  const companyPatterns: RegExp[] = [
    // "公司：XXX" / "企业：XXX" / "招聘方：XXX"
    /(?:公司|企业|招聘方|雇主|用人单位|Company|Employer|Organization)[:：\s]+([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,50})/i,
    // "莉莉丝游戏邀请您参加笔试"
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})(?:邀请你|邀请您)参加(?:笔试|测评|考试|面试)/i,
    // "来自北京柠檬微趣科技股份有限公司的应聘反馈通知"
    /来自\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\- ]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))的(?:应聘|投递|面试|笔试|测评|录用|招聘)?/i,
    // "感谢您投递 北京柠檬微趣科技股份有限公司 C++游戏开发实习生 职位"
    /投递\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\- ]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))\s+[^\n]{2,80}?(?:岗位|职位)/i,
    // "【腾讯】面试邀请" / "【字节跳动】投递成功" 这类标题中的公司名
    /【\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,50})\s*】\s*(?:感谢|面试|笔试|测评|投递|申请|招聘|校招|社招|录用|offer|通知)/i,
    // "XXX公司" / "XXX有限公司" / "XXX集团"
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,30}(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据|云计算|人工智能|半导体|医疗|生物|教育|金融|银行|保险|证券|汽车|能源|地产|物流|传媒|文化|咨询))/,
    // "来自XXX" / "From: XXX"
    /(?:来自|From)[:：\s]+([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})/i,
    // "XXX邀请你" / "XXX发来" / "XXX已查看" / "XXX通过"
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})(?:邀请你|邀请您|发来|已查看|通过了|给你发送|通知你)/i,
    // "感谢你投递XXX" / "感谢申请XXX"
    /感谢(?:你|您)(?:投递|申请|应聘)\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})/i,
    // "XXX的面试/笔试/测评/录用"
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})(?:的|)(?:面试|笔试|测评|录用|入职|offer)/i,
    // 邮件主题/正文中的公司型 "【XXX】"，必须包含招聘/校园/公司等公司线索
    /【\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,50}(?:招聘|校园|校招|公司|集团|科技|技术|网络|软件|数据))\s*】/,
    // "XXX 招聘" / "XXX 校招"
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,30})\s*(?:招聘|校招|社招|实习)/,
    // "XX（公司名）" 格式
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})[（(](?:公司|企业|集团)[)）]/
  ];

  for (const pattern of companyPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const raw = match[1].trim();
      const cleaned = cleanupCompanyName(raw);
      if (isValidCompanyName(cleaned)) return cleaned;
    }
  }

  // ── BOSS直聘特殊处理：正文中可能包含真实公司名 ──
  if (platform === "boss") {
    // BOSS直聘消息常有格式 "XXX公司的XXX岗位"
    const bossMatch = text.match(/([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,30})(?:公司|有限公司|集团)/);
    if (bossMatch?.[1]) {
      const cleaned = cleanupCompanyName(bossMatch[1].trim() + (bossMatch[0].includes("有限") ? "有限公司" : bossMatch[0].includes("集团") ? "集团" : "公司"));
      if (isValidCompanyName(cleaned)) return cleaned;
    }
  }

  // ── 从邮箱域名推断 ──
  const domain = from.match(/@([A-Za-z0-9.-]+)/)?.[1]?.split(".")[0];
  const ats = ATS_PATTERNS.find((entry) => entry.pattern.test(from));

  // 排除招聘平台发件域名（zhipin.com, lagou.com 等不是公司）
  if (domain && !ats) {
    const platformDomains = ["zhipin", "lagou", "liepin", "zhaopin", "51job", "nowcoder", "shixiseng", "maimai",
      "gmail", "qq", "163", "126", "sina", "yahoo", "hotmail", "outlook", "foxmail", "yeah", "aliyun", "sohu",
      "mokahr", "greenhouse", "lever", "workday", "beisen", "italent"];
    if (!platformDomains.includes(domain.toLowerCase())) {
      const domainName = cleanupCompanyName(domain);
      if (isValidCompanyName(domainName)) return domainName;
    }
  }

  if (ats) return ats.name;
  return "未识别公司";
}

function extractAtsCompany(text: string): string {
  const patterns = [
    /来自\s*([^\n。]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))(?=的(?:应聘|投递|面试|笔试|测评|录用|招聘)?|\s|$)/i,
    /投递\s*([^\n。]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))\s+[^\n。]{2,80}?(?:岗位|职位)/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern)?.[1]?.trim();
    if (match) {
      const cleaned = cleanupCompanyName(match);
      if (isValidCompanyName(cleaned)) return cleaned;
    }
  }
  return "";
}

/** 清洗公司名：去掉后缀干扰词 */
function cleanupCompanyName(name: string): string {
  return name
    .replace(/^[（(][)）]/, "") // 去掉空括号
    .replace(/[，。,.；;:：\n].*$/s, "") // 截断到第一个标点
    .replace(/^(的|你投递的|您投递的|您好|你好|尊敬的)/, "")
    .replace(/(?:校园招聘组|校园招聘|招聘公众号|招聘|校招)$，?/, "")
    .replace(/\s*(?:邀请你|发来|已查看|通过|面试|笔试|测评|录用|入职|通知|消息|提醒|更新|进展)\s*$/, "")
    .trim();
}

/** 检查公司名是否有效（排除虚假/占位名称） */
function isValidCompanyName(name: string): boolean {
  if (!name || name.length < 2) return false;
  if (isSectionTitle(name)) return false;
  // 排除虚假占位名
  if (FAKE_COMPANY_NAMES.some(fake => name === fake)) return false;
  if (/^(了解|关注|查看|点击|登录|前往|咨询|欢迎|感谢|收到|保持|注意|打开|来源)/.test(name)) return false;
  if (/^(以下是|试卷名称|考试链接|TIPS|网址为|务必|考试注意事项)/i.test(name)) return false;
  if (/(希望成为|推出了|成立于|使命为|覆盖|提供多元|鼓励|关注社会|期待你的加入)/.test(name)) return false;
  if (/(资讯|动态|体验|故事|专区|问题|简历|邮件|手机|公众号)$/.test(name)) return false;
  // 排除纯英文短名（通常不是公司名）
  if (/^[a-z]{1,4}$/i.test(name)) return false;
  // 允许纯中文、中英混合、纯英文长名
  return true;
}

// ── 岗位名提取 ──

function extractRole(text: string, subject: string): string {
  // 优先级从高到低排列
  const rolePatterns: RegExp[] = [
    // "岗位名称：XXX" / "职位名称：XXX"（BOSS直聘精确格式）
    /(?:岗位名称|职位名称|职位|岗位|Role|Position|Job Title)[:：\s]+([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,80})/i,
    // "邀请你参加莉莉丝【校招储备】客户端开发实习生的在线笔试"
    /参加\s*(?:[A-Za-z0-9\u4e00-\u9fa5（）()·.\-+ ]{2,30})?(?:【[^】]{2,30}】)?\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}?)(?:的)?(?:在线)?(?:笔试|测评|考试)/i,
    // "试卷名称：莉莉丝游戏2027届校招储备-客户端开发实习（在研欧美slg）"
    /试卷名称[:：\s]*[^\n-]{0,40}[-–—]\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})/i,
    // "并投递测试实习生（软件方向）岗位"
    /(?:并)?投递\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}?)(?:岗位|职位)/i,
    // "投递 公司名 C++游戏开发实习生（可转正） 职位"
    /投递\s*[A-Za-z0-9\u4e00-\u9fa5（）()（)·.\- ]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据)\s+([^\n]{2,80}?)(?:岗位|职位)/i,
    // "【XXX】" 只有内容像岗位时才接受，避免把【我们是谁】当岗位
    /【\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}(?:实习生|工程师|经理|专员|总监|主管|助理|顾问|分析师|设计师|运营|开发|测试|产品|前端|后端|算法|数据|架构|运维|安全))\s*】/,
    // "投递的XXX岗位/职位"
    /(?:投递|申请|应聘)的\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})(?:岗位|职位)/,
    // "关于XXX岗位/职位/申请"
    /关于\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})(?:岗位|职位|申请|投递)/,
    // "XXX岗位" / "XXX职位" 后缀
    /([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})(?:岗位|职位)\b/,
    // "XXX（实习/校招/社招）"
    /([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})[（(](?:实习|校招|社招|全职|兼职)[)）]/,
    // "XXX实习生" / "XXX工程师" / "XXX经理"
    /([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}(?:实习生|工程师|经理|专员|总监|主管|助理|顾问|分析师|设计师|运营|开发|测试|产品|前端|后端|算法|数据|架构|运维|安全))/,
    // "面试邀请：XXX" / "面试邀约：XXX"
    /(?:面试邀请|面试邀约|面试通知|笔试通知|测评邀请|录用通知)[:：\s]+([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,80})/,
    // 纯主题行：如果主题行本身看起来像岗位名
    /^([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})$/,
  ];

  // 先尝试从完整文本中匹配
  for (const pattern of rolePatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const raw = match[1].trim();
      const cleaned = cleanupRole(raw);
      if (isValidRole(cleaned)) return cleaned;
    }
  }

  // 如果完整文本没匹配到，单独检查主题行
  if (subject) {
    // 主题行中常见的格式："XXX - 面试邀请"、"关于XXX的通知"
    const subjectPatterns = [
      /^([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})\s*[-–—]\s*(?:面试|笔试|测评|offer|录用|申请|投递|邀请|通知)/i,
      /(?:面试|笔试|测评|offer|录用)\s*[-–—]\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})/i,
      /^([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})\s*的?\s*(?:面试|笔试|测评|offer|申请)/i,
      // 【】中的内容
      /【\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})\s*】/,
    ];
    for (const p of subjectPatterns) {
      const m = subject.match(p);
      if (m?.[1]) {
        const cleaned = cleanupRole(m[1].trim());
        if (isValidRole(cleaned)) return cleaned;
      }
    }
  }

  return "未识别岗位";
}

/** 清洗岗位名 */
function cleanupRole(role: string): string {
  return role
    .replace(/[，。,.；;:：\n].*$/s, "") // 截断到第一个无关标点
    .replace(/^(的|你投递的|您投递的|您好|你好|尊敬的|岗位|职位)/, "")
    .replace(/\s*(?:岗位|职位|面试|笔试|测评|邀请|通知|申请|投递)\s*$/, "")
    .replace(/^[（(][)）]$/, "") // 空括号
    .trim();
}

/** 检查岗位名是否有效 */
function isValidRole(role: string): boolean {
  if (!role || role.length < 2) return false;
  if (isSectionTitle(role)) return false;
  if (/(投递成功通知|成功通知|投递通知|申请通知|招聘通知|校园招聘投递成功|校园招聘)$/.test(role)) return false;
  if (/^(感谢|收到|保持|注意|关注|了解|打开|来源|我们)/.test(role)) return false;
  if (/(希望成为|推出了|成立于|使命为|覆盖|提供多元|鼓励|关注社会|期待你的加入)/.test(role)) return false;
  // 排除关键词堆砌（垃圾信息）
  if (isKeywordStuffedRole(role)) return false;
  // 排除纯标点
  if (/^[，。,.；;:：\s]+$/.test(role)) return false;
  // 排除"未识别"占位
  if (role === "未识别岗位" || role === "未识别") return false;
  return true;
}

function isSectionTitle(value: string): boolean {
  const normalized = value.replace(/[【】\[\]（）()\s:：，。,.；;]/g, "").trim();
  if (!normalized) return true;
  if (SECTION_TITLE_BLACKLIST.some((title) => normalized === title || normalized.includes(title))) return true;
  return /^(第[一二三四五六七八九十0-9]+部分|[一二三四五六七八九十0-9]+、)/.test(normalized);
}

// ── 导出的共享工具函数（供 platformSync.ts 等模块复用） ──

/**
 * 从任意文本中提取公司名（不需要 email from 字段）
 * 适用于浏览器页面抓取的文本
 */
export function extractCompanyFromText(text: string): string {
  const atsCompany = extractAtsCompany(text);
  if (atsCompany) return atsCompany;

  const companyPatterns: RegExp[] = [
    /(?:公司|企业|招聘方|雇主|用人单位|Company|Employer|Organization)[:：\s]+([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,50})/i,
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})(?:邀请你|邀请您)参加(?:笔试|测评|考试|面试)/i,
    /来自\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\- ]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))的(?:应聘|投递|面试|笔试|测评|录用|招聘)?/i,
    /投递\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\- ]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))\s+[^\n]{2,80}?(?:岗位|职位)/i,
    /【\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,50})\s*】\s*(?:感谢|面试|笔试|测评|投递|申请|招聘|校招|社招|录用|offer|通知)/i,
    /【\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,50}(?:招聘|校园|校招|公司|集团|科技|技术|网络|软件|数据))\s*】/,
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,30}(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据))/,
    /(?:来自|From)[:：\s]+([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})/i,
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})(?:邀请你|邀请您|发来|已查看|通过了|给你发送|通知你)/i,
    /感谢(?:你|您)(?:投递|申请|应聘)\s*([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})/i,
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})(?:的|)(?:面试|笔试|测评|录用|入职|offer)/i,
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,30})\s*(?:招聘|校招|社招|实习)/,
    /([A-Za-z0-9\u4e00-\u9fa5（）()（)·.\-+ ]{2,40})[（(](?:公司|企业|集团)[)）]/,
  ];

  for (const pattern of companyPatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const raw = match[1].trim();
      const cleaned = cleanupCompanyName(raw);
      if (isValidCompanyName(cleaned)) return cleaned;
    }
  }
  return "";
}

/**
 * 从任意文本中提取岗位名（不需要 email subject 字段）
 */
export function extractRoleFromText(text: string): string {
  const rolePatterns: RegExp[] = [
    /(?:岗位名称|职位名称|职位|岗位|Role|Position|Job Title)[:：\s]+([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,80})/i,
    /参加\s*(?:[A-Za-z0-9\u4e00-\u9fa5（）()·.\-+ ]{2,30})?(?:【[^】]{2,30}】)?\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}?)(?:的)?(?:在线)?(?:笔试|测评|考试)/i,
    /试卷名称[:：\s]*[^\n-]{0,40}[-–—]\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})/i,
    /(?:并)?投递\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}?)(?:岗位|职位)/i,
    /投递\s*[A-Za-z0-9\u4e00-\u9fa5（）()（)·.\- ]{2,80}?(?:股份有限公司|有限公司|公司|集团|科技|网络|软件|技术|信息|数据)\s+([^\n]{2,80}?)(?:岗位|职位)/i,
    /【\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}(?:实习生|工程师|经理|专员|总监|主管|助理|顾问|分析师|设计师|运营|开发|测试|产品|前端|后端|算法|数据|架构|运维|安全))\s*】/,
    /(?:投递|申请|应聘)的\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})(?:岗位|职位)/,
    /关于\s*([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})(?:岗位|职位|申请|投递)/,
    /([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})(?:岗位|职位)\b/,
    /([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60})[（(](?:实习|校招|社招|全职|兼职)[)）]/,
    /([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,60}(?:实习生|工程师|经理|专员|总监|主管|助理|顾问|分析师|设计师|运营|开发|测试|产品|前端|后端|算法|数据|架构|运维|安全))/,
    /(?:面试邀请|面试邀约|面试通知|笔试通知|测评邀请|录用通知)[:：\s]+([A-Za-z0-9+#/（()）()·.\- \u4e00-\u9fa5]{2,80})/,
  ];

  for (const pattern of rolePatterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const raw = match[1].trim();
      const cleaned = cleanupRole(raw);
      if (isValidRole(cleaned)) return cleaned;
    }
  }
  return "";
}

/**
 * 从任意文本中提取联系人姓名
 */
export function extractContactNameFromText(text: string): string {
  const senderPatterns = [
    /([^\n]{2,6}(?:HR|人事|经理|招聘官|面试官|主管))/,
    /(?:HR|招聘经理|招聘官|面试官|联系人|招聘负责人)[:：\s]*([^\n]{2,10})/,
    /^([^\n]{2,8})\s*[:：]\s*(?:你好|您好|同学|你好呀)/m,
    /^([^\n]{2,8})\s+(?:你好|您好|同学)/m,
    /来自[:：\s]*([^\n]{2,10})/,
    /招聘方[:：\s]*([^\n]{2,20})/,
  ];
  for (const p of senderPatterns) {
    const m = text.match(p);
    if (m?.[1]) {
      const rawName = m[1].trim();
      const name = rawName
        .replace(/[（(].*$/, "")
        .replace(/(HR|人事|招聘经理|招聘官|面试官|主管)$/, "")
        .replace(/[\s,，。.]/g, "")
        .replace(/^(HR|人事|招聘|经理|面试官)/, "");
      if (name.length >= 2 && name.length <= 10 && !/^[a-z0-9._@-]+$/i.test(name)) {
        return name;
      }
    }
  }
  return "";
}

/**
 * 检测文本是否为 BOSS直聘垃圾推广信息
 */
export function isBossSpamText(text: string): boolean {
  return detectBossSpam(text);
}

/**
 * 检测岗位名是否为关键词堆砌
 */
export { isKeywordStuffedRole };

/**
 * 虚假公司名列表
 */
export { FAKE_COMPANY_NAMES };
