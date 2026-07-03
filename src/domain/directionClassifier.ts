/**
 * 岗位方向分类器
 * 根据岗位标题和 JD 内容判断技术方向，决定简历强化重点。
 */

export type JobDirection =
  | "frontend"
  | "backend"
  | "ai_application"
  | "fullstack"
  | "infrastructure"
  | "client"
  | "trading_system";

export interface DirectionResult {
  primary: JobDirection;
  secondary: JobDirection[];
  confidence: number;
  reasons: string[];
}

const DIRECTION_KEYWORDS: Record<JobDirection, string[]> = {
  frontend: [
    "前端", "Web", "React", "Vue", "TypeScript", "JavaScript",
    "页面", "组件", "交互", "可视化", "UI", "CSS", "HTML",
    "浏览器", "响应式", "小程序"
  ],
  backend: [
    "后端", "服务端", "接口", "数据库", "高并发", "稳定性",
    "CRUD", "业务开发", "API", "Spring", "Node", "Go",
    "微服务", "REST"
  ],
  ai_application: [
    "AI应用", "大模型", "LLM", "Agent", "RAG", "Prompt",
    "模型调用", "AI产品", "深度学习", "机器学习", "CV",
    "NLP", "YOLO", "OpenCV", "神经网络", "训练", "推理"
  ],
  fullstack: [
    "全栈", "前后端", "端到端", "产品开发", "部署",
    "工程师", "开发实习生"
  ],
  infrastructure: [
    "分布式", "缓存", "存储", "Redis", "性能", "高可用",
    "基础架构", "中间件", "数据库内核", "分布式系统",
    "系统编程", "底层"
  ],
  client: [
    "客户端", "桌面端", "移动端", "C++客户端", "用户体验",
    "iOS", "Android", "原生", "GUI", "Qt", "Win32"
  ],
  trading_system: [
    "交易系统", "量化", "金融", "交易引擎", "低延迟",
    "高频", "FIX", "证券", "期货", "做市", "风控",
    "行情", "订单", "撮合"
  ]
};

const DIRECTION_TEMPLATES: Record<JobDirection, string> = {
  frontend: "clean_blue_product",
  backend: "engineering_blue",
  ai_application: "ai_gradient_modern",
  fullstack: "ai_product_fullstack",
  infrastructure: "minimal_black_system",
  client: "client_product_blue",
  trading_system: "minimal_black_system"
};

export function classifyDirection(
  title: string,
  jobDescription: string
): DirectionResult {
  const combined = `${title} ${jobDescription}`.toLowerCase();

  // Strong-rule first: prevent resume text like “前端开发实习生” from polluting JD direction.
  if (/交易系统|交易|订单|撮合|行情|金融|量化|风控|低延迟|linux开发|性能调优/i.test(combined)) {
    return {
      primary: "trading_system",
      secondary: ["backend", "infrastructure"],
      confidence: 0.88,
      reasons: ["命中交易/系统/性能相关强信号", "按交易系统开发方向处理"]
    };
  }
  if (/后台|后端|服务端|linux|shell|数据结构|算法|数据库|性能调优|技术方案/i.test(combined)) {
    return {
      primary: "backend",
      secondary: ["infrastructure"],
      confidence: 0.78,
      reasons: ["命中后端/后台/系统基础相关强信号"]
    };
  }

  const scores = new Map<JobDirection, { score: number; matches: string[] }>();

  for (const [direction, keywords] of Object.entries(DIRECTION_KEYWORDS)) {
    const matches: string[] = [];
    let score = 0;
    for (const keyword of keywords) {
      if (combined.includes(keyword.toLowerCase())) {
        matches.push(keyword);
        score += keyword.length >= 4 ? 2 : 1;
      }
    }
    if (matches.length > 0) {
      scores.set(direction as JobDirection, { score, matches });
    }
  }

  if (scores.size === 0) {
    return {
      primary: "fullstack",
      secondary: [],
      confidence: 0.4,
      reasons: ["未匹配到明确方向关键词，默认按全栈方向处理"]
    };
  }

  const ranked = Array.from(scores.entries())
    .sort((a, b) => b[1].score - a[1].score);

  const primary = ranked[0][0];
  const primaryScore = ranked[0][1].score;
  const maxPossible = 20;
  const confidence = Math.min(primaryScore / maxPossible, 0.95);

  const secondary = ranked
    .slice(1)
    .filter(([, detail]) => detail.score >= primaryScore * 0.5)
    .map(([direction]) => direction);

  const reasons = [
    `岗位标题匹配"${title.slice(0, 60)}"`,
    `关键词命中：${ranked[0][1].matches.slice(0, 5).join("、")}`,
    secondary.length > 0
      ? `次要方向：${secondary.join("、")}`
      : ""
  ].filter(Boolean);

  return { primary, secondary, confidence, reasons };
}

export function getTemplateForDirection(direction: JobDirection): string {
  return DIRECTION_TEMPLATES[direction] ?? "clean_professional";
}

export function directionLabel(direction: JobDirection): string {
  const labels: Record<JobDirection, string> = {
    frontend: "前端",
    backend: "后端",
    ai_application: "AI 应用",
    fullstack: "AI 全栈",
    infrastructure: "基础架构",
    client: "客户端",
    trading_system: "交易系统"
  };
  return labels[direction] ?? direction;
}
