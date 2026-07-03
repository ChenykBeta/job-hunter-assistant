/**
 * 岗位方向改写词典
 * 根据岗位方向提供不同的经历表达模板，不编造事实，只改变侧重点。
 */

import type { JobDirection } from "./directionClassifier.ts";

export interface RewritingGuide {
  emphasize: string[];
  availablePhrases: string[];
  templateExpressions: Record<string, string>;
}

const GUIDES: Record<JobDirection, RewritingGuide> = {
  frontend: {
    emphasize: ["页面开发", "组件/模块", "交互反馈", "数据展示", "接口联动", "用户体验"],
    availablePhrases: [
      "参与页面开发，关注页面结构、交互反馈和数据展示。",
      "理解客户端请求、接口字段、异常状态和用户体验之间的关系。",
      "关注组件拆分、状态管理和页面性能表现。"
    ],
    templateExpressions: {
      project_role: "前端开发",
      highlight_1: "页面结构与交互",
      highlight_2: "数据展示与接口联动",
      highlight_3: "用户体验关注"
    }
  },
  backend: {
    emphasize: ["接口设计", "数据处理", "持久化", "异常处理", "稳定性", "工程规范"],
    availablePhrases: [
      "按业务流程拆分数据录入、查询、更新和展示模块。",
      "围绕非法输入、查询为空、文件读写失败等场景补充校验逻辑。",
      "关注数据一致性、查询效率和系统稳定性。"
    ],
    templateExpressions: {
      project_role: "后端开发",
      highlight_1: "数据处理与存储",
      highlight_2: "接口与业务逻辑",
      highlight_3: "异常处理与稳定性"
    }
  },
  ai_application: {
    emphasize: ["数据处理", "模型训练", "效果评估", "软件封装", "AI 产品落地"],
    availablePhrases: [
      "理解数据输入、模型输出、效果评估与结果呈现的应用闭环。",
      "积累将 AI 能力落地为可用软件工具的实践经验。",
      "关注模型选择、参数调优与业务场景的匹配。"
    ],
    templateExpressions: {
      project_role: "AI 应用开发",
      highlight_1: "模型训练与调优",
      highlight_2: "数据处理与评估",
      highlight_3: "AI 产品化落地"
    }
  },
  fullstack: {
    emphasize: ["AI 应用", "前后端联动", "产品交付", "接口联动", "全流程"],
    availablePhrases: [
      "关注 AI 产品从数据处理、模型效果、服务联动到前端体验的完整链路。",
      "具备小程序页面开发、后端服务器配置、接口联动和 AI 项目交付经验。",
      "理解从需求分析、技术方案到最终交付的全流程。"
    ],
    templateExpressions: {
      project_role: "全栈开发",
      highlight_1: "前后端联动",
      highlight_2: "AI 产品落地",
      highlight_3: "项目交付"
    }
  },
  infrastructure: {
    emphasize: ["C++", "数据结构", "查询检索", "文件存储", "异常处理", "稳定性", "系统课程"],
    availablePhrases: [
      "具备 C++、数据结构、计算机组成、并行计算等课程与实践基础。",
      "项目中持续处理边界输入、运行稳定、Bug 修复和联调交付，具备严谨意识。",
      "关注系统性能、内存管理和底层实现细节。"
    ],
    templateExpressions: {
      project_role: "系统开发",
      highlight_1: "数据结构与算法",
      highlight_2: "系统稳定性与异常处理",
      highlight_3: "底层工程能力"
    }
  },
  client: {
    emphasize: ["C++", "小程序", "UI", "软件封装", "交互", "体验", "性能优化"],
    availablePhrases: [
      "参与界面设计、软件封装和联调交付，关注运行稳定性和使用体验。",
      "理解客户端页面结构、接口联动、数据展示和交互反馈。",
      "关注客户端性能优化和用户体验细节。"
    ],
    templateExpressions: {
      project_role: "客户端开发",
      highlight_1: "界面与交互",
      highlight_2: "软件封装与联调",
      highlight_3: "用户体验与性能"
    }
  },
  trading_system: {
    emphasize: ["C++", "数据结构", "系统编程", "性能", "低延迟", "稳定性", "并发", "网络"],
    availablePhrases: [
      "具备 C++、数据结构、操作系统、计算机网络等系统课程基础。",
      "项目中持续处理边界输入、运行稳定、Bug 修复，具备严谨的工程意识。",
      "关注系统性能、延迟优化和代码质量。",
      "具备模块拆分、接口设计和联调交付的实践经验。"
    ],
    templateExpressions: {
      project_role: "交易系统开发",
      highlight_1: "C++ 系统编程基础",
      highlight_2: "性能与稳定性意识",
      highlight_3: "工程交付与协作"
    }
  }
};

/**
 * 获取岗位方向的改写指南
 */
export function getRewritingGuide(direction: JobDirection): RewritingGuide {
  return GUIDES[direction] ?? GUIDES.fullstack;
}

/**
 * 根据方向重写项目描述
 * 不改事实，只换侧重点表达
 */
export function rewriteProjectForDirection(
  factText: string,
  direction: JobDirection,
  tags: string[]
): string {
  const guide = getRewritingGuide(direction);

  // 检查已有标签是否匹配方向关键词
  const relevantTags = tags.filter((tag) =>
    guide.emphasize.some((keyword) =>
      tag.toLowerCase().includes(keyword.toLowerCase()) ||
      keyword.toLowerCase().includes(tag.toLowerCase())
    )
  );

  if (relevantTags.length > 0) {
    // 在事实文本中强化相关标签的表达
    return factText;
  }

  // 没有直接匹配标签时，保持原文
  return factText;
}
