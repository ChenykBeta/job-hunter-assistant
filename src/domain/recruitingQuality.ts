import type { Platform } from "./types.ts";

export interface RecruitingMessageQuality {
  valid: boolean;
  score: number;
  reason: string;
  requiresAiReview: boolean;
  signals: string[];
}

const EMPTY_SHELL_RE = /^(招聘|岗位|职位|招聘要求|职位描述|岗位职责|任职要求|消息摘要|补充材料|打开来源|立即沟通|投递简历|申请职位|暂无消息|暂无联系人|未识别岗位|未识别公司)$/;
const UI_NOISE_RE = /微信扫码分享|举报|分享|收藏|立即沟通|投递简历|申请职位|下载APP|扫码|登录|注册|查看更多|展开|收起|安全验证|验证码|人机验证|请先登录|登录状态已失效|打开来源|补充材料|部门主管|招聘要求/g;
const OFFER_RE = /offer\s*(letter)?|录用|拟录用|录取|聘用|发放意向|意向书|入职通知|入职邀请|薪资确认|薪酬确认|三方协议|签约|恭喜.{0,12}(通过|加入|录用)|congratulations|congrats/i;
const PROCESS_RE = /面试|笔试|测评|试卷|投递|简历|录用|拟录用|录取|聘用|offer|入职|候选人|申请进展|不合适|已查看|邀约|约面|补充材料|背调|签约|三方协议/i;
const ACTION_RE = /请|需要|确认|完成|参加|回复|提供|发送|提交|预约|选择|点击|查看|沟通|安排|时间|截止|链接|附件|二维码|邮箱|电话|微信/i;
const JD_RE = /岗位职责|任职要求|职位描述|工作职责|职责|要求|经验|学历|专业|技能|熟悉|掌握|负责|参与|优先|加分|Responsibilities|Qualifications/i;
const COMPANY_RE = /公司[:：]|企业[:：]|招聘方[:：]|brandName|companyName|有限公司|股份有限公司|集团|科技|网络|软件|技术|信息|数据/i;
const ROLE_RE = /岗位名称[:：]|职位名称[:：]|岗位[:：]|职位[:：]|jobName|positionName|实习生|工程师|开发|测试|产品|运营|算法|前端|后端|客户端|经理|专员/i;

export function assessRecruitingMessageQuality({
  text,
  platform,
  company = "",
  role = ""
}: {
  text: string;
  platform?: Platform;
  company?: string;
  role?: string;
}): RecruitingMessageQuality {
  const normalized = text.replace(/\s+/g, " ").trim();
  const lines = text
    .split(/\r?\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const meaningfulLines = lines.filter((line) => !isEmptyShellLine(line));
  const noiseMatches = normalized.match(UI_NOISE_RE)?.length ?? 0;
  const contentChars = meaningfulLines.join("").length;
  const hasOfferSignal = OFFER_RE.test(normalized);
  const signals: string[] = [];
  let score = 0;

  if (contentChars >= 80) {
    score += 2;
    signals.push("正文长度足够");
  } else if (contentChars >= 35) {
    score += 1;
    signals.push("正文有少量内容");
  }

  const hasCompany = Boolean(company && !isPlaceholder(company)) || COMPANY_RE.test(normalized);
  const hasRole = Boolean(role && !isPlaceholder(role)) || ROLE_RE.test(normalized);
  if (hasCompany) {
    score += 1;
    signals.push("公司线索");
  }
  if (hasRole) {
    score += 1;
    signals.push("岗位线索");
  }
  if (JD_RE.test(normalized)) {
    score += 2;
    signals.push("JD正文线索");
  }
  if (PROCESS_RE.test(normalized) && ACTION_RE.test(normalized)) {
    score += 2;
    signals.push("招聘流程/待办线索");
  } else if (PROCESS_RE.test(normalized)) {
    score += 1;
    signals.push("招聘流程关键词");
  }
  if (hasOfferSignal) {
    score += 3;
    signals.push("Offer/录用强信号");
  }

  if (platform === "boss" && /最近消息[:：]/.test(normalized) && contentChars >= 40) {
    score += 1;
    signals.push("BOSS会话摘要");
  }

  if (noiseMatches >= 8) score -= 2;
  if (meaningfulLines.length <= 2 && contentChars < 70) score -= 2;
  if (!hasCompany && !hasRole && !JD_RE.test(normalized) && !PROCESS_RE.test(normalized)) score -= 2;

  const keywordOnly = /^[\s招聘岗位职位公司企业HR面试笔试测评简历投递申请邀约通知:：|｜·\-_/]+$/i.test(normalized);
  const shellLike =
    !normalized ||
    keywordOnly ||
    (contentChars < 30 && !hasOfferSignal) ||
    (meaningfulLines.length <= 1 && !ACTION_RE.test(normalized) && !hasOfferSignal) ||
    (hasOnlyLabels(meaningfulLines) && !JD_RE.test(normalized) && !ACTION_RE.test(normalized) && !hasOfferSignal);

  if (shellLike) {
    return {
      valid: false,
      score: Math.min(score, 1),
      reason: "内容像空壳：只有标签、按钮或过短文本，没有可执行招聘信息。",
      requiresAiReview: false,
      signals
    };
  }

  const valid = score >= 3 || (hasOfferSignal && contentChars >= 8);
  return {
    valid,
    score,
    reason: valid ? "招聘信息内容较完整。" : "招聘关键词存在，但正文信息不足。",
    requiresAiReview: score >= 2 && score < 4,
    signals
  };
}

function isEmptyShellLine(line: string): boolean {
  const trimmed = line.trim();
  return EMPTY_SHELL_RE.test(trimmed) || UI_NOISE_RE.test(trimmed);
}

function hasOnlyLabels(lines: string[]): boolean {
  if (lines.length === 0) return true;
  return lines.every((line) => EMPTY_SHELL_RE.test(line) || /^[^:：]{1,8}[:：]\s*$/.test(line));
}

function isPlaceholder(value: string): boolean {
  return /^(未识别公司|未识别岗位|招聘方|公司|岗位|职位|招聘要求|部门主管|消息摘要|打开来源)$/i.test(value.trim());
}
