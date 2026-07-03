# 🤖 自动求职助理 — Job Hub Agent

> **本地优先 · 聚合多平台 · AI 辅助 · 人工决策**

面向个人实习/校招求职的**本地优先智能助理**。它将 BOSS 直聘、牛客、智联、前程无忧等招聘平台消息、邮箱 HR 通知、手动导入内容统一聚合到一个收件箱，提供岗位看板、智能提醒、快捷回复、JD 识别和岗位定制简历生成——**所有数据都在本机处理，不自动投递，不自动发送，不绕过验证码/风控**。

---

## ✨ 功能总览

| 功能 | 说明 |
|------|------|
| 📥 **统一收件箱** | 聚合平台消息、HR 邮件、ATS 通知、手动导入内容，统一管理 |
| 📋 **岗位看板** | 管理岗位状态（待投递/面试/Offer/已拒等）、优先级和进度 |
| 🔔 **智能提醒** | 对面试、测评、补材料等自动生成待办事项 |
| 💬 **快捷回复** | AI 辅助生成 HR 回复草稿，人工确认后再发送 |
| 📄 **简历智能体** | 解析简历文件（PDF/DOCX/TXT/图片），根据 JD 自动生成定制简历 |
| 🔍 **JD 识别** | 从会话、链接、浏览器页面中自动提取岗位需求 |
| 🔗 **多平台同步** | 支持 BOSS 直聘、牛客、智联、前程无忧消息自动同步 |
| 📧 **邮箱同步** | 通过 IMAP 拉取招聘/HR 相关邮件，自动汇入收件箱 |
| 🖥️ **Outlook 集成** | 点击"打开来源"可直接定位到 Outlook 桌面端原邮件 |
| 🏠 **本地优先存储** | 浏览器 `localStorage` / Tauri SQLite，数据不上传云端 |

---

## 🛠️ 技术栈

| 层级 | 技术 |
|------|------|
| **前端** | React 18 + TypeScript + Vite 6 |
| **桌面壳** | Tauri v2（Rust + SQLite） |
| **爬虫** | Python + Playwright（BOSS 直聘消息采集） |
| **本地代理** | Node.js（JD 读取 / 平台同步 / 邮箱 IMAP / Outlook COM） |
| **模型 API** | 兼容 OpenAI API（OpenAI / DeepSeek / 自建网关等） |
| **文件解析** | mammoth（DOCX）、pdfjs-dist（PDF）、模型视觉（图片） |
| **测试** | Node --test（60 项测试全部通过） |
| **打包** | Chrome MV3 扩展 / Tauri 桌面应用 |

---

## 🚀 快速开始

### 前置要求

- [Node.js](https://nodejs.org/) ≥ 18
- [Python](https://www.python.org/) 3.10+（爬虫模块需要）
- （可选）[Rust](https://www.rust-lang.org/) 工具链（Tauri 桌面模式需要）

### 安装

```bash
# 1. 进入项目目录
cd job-hub-agent

# 2. 安装前端依赖
npm install

# 3. 配置 Python 爬虫环境（推荐 conda）
conda create -y -n jobhub_crawler python=3.10
conda activate jobhub_crawler
pip install -r crawler/requirements.txt
# 安装 Playwright 浏览器
playwright install chromium
```

### 启动开发环境

```bash
# 同时启动前端 + 本地代理（推荐）
npm run dev
```

启动后访问：

- **前端界面**：`http://127.0.0.1:1420`
- **本地代理**：`http://127.0.0.1:8787`

### 其他启动方式

```bash
# 仅启动前端（无代理功能）
npm run dev:vite

# 仅启动本地代理
npm run jd-proxy

# Tauri 桌面模式
npm run tauri:dev

# 运行测试
npm test
```

---

## 📖 使用指南

### 1️⃣ 配置模型 API

进入 **设置与提醒 → 模型 API**，填写：

- **Base URL**：`https://api.openai.com/v1` 或 `https://api.deepseek.com`
- **API Key**：你的 API 密钥
- **Model**：如 `gpt-4o`、`deepseek-chat`
- **Temperature**：建议 0.7

支持所有兼容 OpenAI Chat Completions API 的服务。

### 2️⃣ 绑定招聘平台

进入 **设置与提醒 → 招聘平台账号绑定**，支持：

- BOSS 直聘
- 牛客
- 智联招聘
- 前程无忧

绑定后系统会每 60 秒自动同步平台消息到统一收件箱。

### 3️⃣ 配置邮箱同步

进入 **设置与提醒 → 邮箱 HR 邮件同步**，填写 IMAP 配置：

| 邮箱 | IMAP Host | Port | SSL |
|------|-----------|------|-----|
| QQ邮箱 | `imap.qq.com` | 993 | ✅ |
| 163邮箱 | `imap.163.com` | 993 | ✅ |
| Gmail | `imap.gmail.com` | 993 | ✅ |

> ⚠️ **建议使用邮箱的"授权码/应用专用密码"**，不要填写网页登录密码。

### 4️⃣ 使用简历智能体

进入 **简历智能体**，即可：

1. **上传简历**：支持 `txt`、`md`、`docx`、`pdf`、`png/jpg` 格式
2. **导入 JD**：手动粘贴 / 自动从会话识别 / 从链接抓取
3. **生成定制简历**：AI 根据 JD 自动筛选匹配经历，生成岗位定制版本
4. **下载 HTML 简历**：可打印或导出

### 5️⃣ 管理求职进度

- **统一收件箱**：查看所有平台汇聚的消息，生成回复草稿
- **岗位看板**：追踪岗位状态（待投递 → 沟通中 → 面试 → Offer/已拒）
- **智能提醒**：自动识别面试邀约、测评通知、补充材料等

---

## 🔒 隐私与安全

**核心原则：数据只在本地处理，绝不上传云端。**

| 维度 | 策略 |
|------|------|
| 🏠 **数据存储** | 浏览器模式用 `localStorage`，Tauri 用本机 SQLite |
| 🔑 **账号安全** | 不保存招聘平台密码，邮箱使用授权码 |
| 🚫 **不自动操作** | 不自动投递、不自动发送消息、不绕过验证码/风控 |
| 📋 **简历真实** | AI 不编造不存在的经历、技能或项目 |
| 🔌 **本地代理** | JD 读取、平台同步、IMAP 同步均通过本机代理完成 |

---

## 📁 项目结构

```
job-hub-agent/
├── src/                      # 前端源码 (React + TypeScript)
│   ├── App.tsx               # 主应用组件
│   ├── styles.css            # 全局样式
│   ├── main.tsx              # 入口文件
│   ├── agent/                # AI 智能体模块
│   │   ├── runtime.ts        # 智能体运行时
│   │   ├── llmClient.ts      # LLM API 客户端
│   │   ├── emailSync.ts      # 邮箱同步
│   │   ├── platformSync.ts   # 招聘平台同步
│   │   ├── resumeTools.ts    # 简历工具
│   │   └── recruitingDeepAnalysis.ts  # 深度分析
│   ├── domain/               # 领域模型与逻辑
│   │   ├── types.ts          # 类型定义
│   │   ├── assistant.ts      # 简历定制逻辑
│   │   ├── intent.ts         # 消息意图识别
│   │   ├── mailParser.ts     # 邮件解析
│   │   ├── normalization.ts  # 数据归一化
│   │   └── ...
│   └── storage/              # 本地存储
│       └── repository.ts
├── crawler/                  # Python 爬虫模块
│   ├── boss_crawler.py       # BOSS 直聘消息采集器
│   ├── boss_desktop_agent.py # 桌面端辅助爬虫
│   └── requirements.txt      # Python 依赖
├── scripts/                  # Node.js 工具脚本
│   ├── jd-proxy.mjs          # 本地 JD 读取代理
│   ├── dev-with-proxy.mjs    # 开发服务器+代理
│   └── pack-extension.mjs    # 浏览器扩展打包
├── src-tauri/                # Tauri 桌面应用
│   ├── src/main.rs           # Rust 后端
│   ├── Cargo.toml            # Rust 依赖
│   └── tauri.conf.json       # Tauri 配置
├── tests/                    # 测试文件
├── package.json
├── tsconfig.json
└── vite.config.ts
```

---

## 🧪 测试

```bash
# 运行所有测试
npm test

# 类型检查
npx tsc --noEmit

# 构建
npm run build
```

当前测试状态：**60/60 全部通过** ✅

---

## ⚠️ 已知限制

- BOSS 等平台可能要求重新登录，系统不会绕过验证
- 平台页面 DOM 可能变化，消息抽取需持续维护
- 邮箱需开启 IMAP 并使用授权码
- Outlook 邮件定位依赖本机 Outlook 已登录并同步
- 老式 `.doc` 格式暂不支持
- Tauri 模式需要本机 Rust/Cargo 环境

---

## 📄 许可证

本项目仅供个人学习与研究使用。

---

> **自动求职助理** — 让求职更高效，让决策更从容。 🤖✨
