# 自助求职聚合智能体项目明细

本文档记录当前项目从 0 到 1 的创建内容、主要功能、关键修改、运行方式、验证结果和仍需继续处理的问题。

## 项目目标

构建一个面向个人实习求职的本地优先应用，用于聚合多招聘平台消息、生成人工确认的回复草稿、维护岗位进度、解析已有简历、根据 JD 定制简历，并通过 Agent Runtime 给出下一步建议。

主要目标：

- 聚合牛客、智联、BOSS 直聘、51job、企业官网/ATS 邮件等消息。
- 支持统一收件箱、岗位看板、提醒、回复草稿。
- 支持 OpenAI-compatible API，包括 OpenAI、DeepSeek、自建网关。
- 支持简历文件解析和 JD 自动识别。
- 保持合规边界：不自动投递、不自动发送、不保存平台账号密码、不绕过验证码/风控。

## 技术栈

- 前端：React + TypeScript + Vite
- 桌面壳：Tauri v2 结构已创建
- 本地存储：
  - 浏览器模式：`localStorage`
  - Tauri 设计：SQLite
- 浏览器助手：Chrome MV3 extension
- 文件解析：
  - `txt/md`：浏览器原生文本读取
  - `docx`：`mammoth`
  - `pdf`：`pdfjs-dist`
  - 图片简历：模型视觉能力
- 模型 API：OpenAI-compatible `/chat/completions`
- JD 链接读取：
  - 前端同源 `/api/jd-fetch`
  - Vite proxy 转发到本地 Node JD proxy
  - 本地 Chrome/Edge 渲染 fallback

## 目录结构概览

```text
.
├─ src/
│  ├─ App.tsx
│  ├─ styles.css
│  ├─ agent/
│  │  ├─ runtime.ts
│  │  ├─ llmClient.ts
│  │  └─ resumeTools.ts
│  ├─ domain/
│  │  ├─ assistant.ts
│  │  ├─ ids.ts
│  │  ├─ intent.ts
│  │  ├─ mailParser.ts
│  │  ├─ normalization.ts
│  │  └─ types.ts
│  └─ storage/
│     └─ repository.ts
├─ extension/
│  ├─ manifest.json
│  ├─ content.js
│  ├─ popup.html
│  ├─ popup.js
│  ├─ popup.css
│  └─ README.md
├─ scripts/
│  ├─ dev-with-proxy.mjs
│  ├─ jd-proxy.mjs
│  └─ pack-extension.mjs
├─ src-tauri/
├─ tests/
├─ README.md
├─ PROJECT_HISTORY.md
└─ package.json
```

## 已实现功能

### 1. 主应用工作台

入口文件：

- `src/App.tsx`
- `src/styles.css`

页面：

- Agent 控制台
- 统一收件箱
- 岗位看板
- 简历智能体
- 导入消息
- 设置与提醒

### 2. 统一收件箱

统一收件箱将不同来源的消息统一为：

- `Opportunity`
- `Conversation`
- `Message`
- `Reminder`

核心文件：

- `src/domain/types.ts`
- `src/domain/normalization.ts`
- `src/domain/mailParser.ts`
- `src/domain/intent.ts`

支持来源：

- 招聘邮件
- 浏览器助手 JSON
- 手动导入
- 企业 ATS 邮件
- BOSS/牛客/智联/51job 页面可见内容

消息意图识别包括：

- 面试邀约
- 测评/笔试
- 补充材料
- Offer
- 拒信
- 普通沟通

### 3. 左下角统计入口

左下角三个统计已改成可点击入口：

- `待处理`：跳到统一收件箱，并选中未读会话。
- `面试/测评`：跳到岗位看板，并高亮面试、测评、Offer 岗位。
- `岗位`：跳到岗位看板。

### 4. Agent Runtime

核心文件：

- `src/agent/runtime.ts`

Agent 会扫描当前求职状态，生成建议：

- 生成回复草稿
- 创建待办提醒
- 更新岗位状态
- 生成岗位版简历

所有动作都需要用户确认，不会自动发送消息。

### 5. 回复生成

核心文件：

- `src/domain/assistant.ts`
- `src/agent/llmClient.ts`

未配置模型 API 时，使用本地规则模板。

配置模型 API 后，优先使用 OpenAI-compatible API 生成更自然的回复。

已加入敏感风险提示：

- 薪资
- 具体时间
- 入职日期

### 6. OpenAI / DeepSeek / 自定义 API 支持

核心文件：

- `src/agent/llmClient.ts`

设置入口：

- `设置与提醒 -> 模型 API`

字段：

- 服务名称
- Base URL
- API Key
- Model
- Temperature

支持：

- OpenAI：`https://api.openai.com/v1`
- DeepSeek：`https://api.deepseek.com`
- 自建 OpenAI-compatible 网关

接口：

```text
POST /chat/completions
GET /models
```

### 7. 自动识别模型列表

在设置页填写 `Base URL` 和 `API Key` 后，点击“检测可用模型”，会请求：

```text
GET {Base URL}/models
Authorization: Bearer {API Key}
```

成功后自动显示模型下拉框。

失败时保留手动输入模型名。

### 8. 简历智能体

核心文件：

- `src/agent/resumeTools.ts`
- `src/domain/assistant.ts`
- `src/agent/llmClient.ts`

能力：

- 解析已有简历文件
- 保存基础简历事实
- 自动识别 JD
- 根据 JD 和真实简历事实生成定制版本
- 不编造经历、技能、公司、项目指标

支持简历格式：

- `txt`
- `md`
- `docx`
- `pdf`
- `png/jpg/jpeg/webp/bmp`

说明：

- `.docx` 使用 `mammoth` 解析。
- `.pdf` 使用 `pdfjs-dist` 解析。
- 图片简历需要模型 API 支持图片输入。
- 老式 `.doc` 暂不支持。

### 9. JD 自动识别

核心 tool：

```ts
inferJdFromOpportunitiesTool()
inferJdFromUrlTool()
```

来源：

- 当前选中的岗位会话
- 所有已有招聘消息
- 消息中的 URL
- 岗位 `sourceUrl`
- 手动输入的 JD 链接

识别逻辑：

- 查找 `岗位职责 / 职位描述 / 任职要求 / 职位要求 / 岗位要求 / 加分项` 等信号。
- 普通面试通知不会被误判成 JD。
- 目标岗位优先从原始 JD 正文中提取。

已修复问题：

- 默认目标岗位不再硬编码为“前端开发实习生”。
- 普通面试通知不再误识别为 JD。

### 10. JD 链接读取

为解决浏览器 CORS，新增本地 JD proxy。

文件：

- `scripts/jd-proxy.mjs`
- `scripts/dev-with-proxy.mjs`
- `vite.config.ts`

运行：

```bash
npm run dev
```

会同时启动：

```text
前端：http://127.0.0.1:1420
JD 代理：http://127.0.0.1:8787
```

前端请求：

```text
/api/jd-fetch?url=...
```

Vite 转发到：

```text
http://127.0.0.1:8787/fetch?url=...
```

JD 代理策略：

1. Node 直接请求链接。
2. 如果被 CORS 拦截，前端改走同源代理。
3. 如果目标站点返回安全验证页，尝试启动本地 Chrome/Edge 渲染页面。
4. 使用 Chrome DevTools Protocol 读取已渲染 DOM。
5. 尝试复用已打开的同岗位页面。

已做修复：

- 解决 Windows 下 `spawn EINVAL`。
- 避免重复启动 8787 代理导致端口冲突。
- Vite 同源代理 `/api/jd-fetch`。
- 本地代理 CORS 放开本机开发源。
- JD proxy 加硬超时，避免请求卡死。
- 使用 `ws` 库连接 Chrome DevTools Protocol。
- 优先复用已打开的 `job_detail` 页面。
- 多个 BOSS 候选页逐个尝试。
- 读取前 `Page.bringToFront`。

### 11. Chrome MV3 助手

目录：

- `extension/`

功能：

- 读取当前招聘平台页面可见会话。
- 复制可导入主应用的 JSON。
- 填入已确认的回复草稿。
- 读取当前岗位详情页文本。

支持平台规则：

- BOSS 直聘：`zhipin.com`
- 牛客：`nowcoder.com`
- 智联招聘：`zhaopin.com`
- 前程无忧：`51job.com`

已新增按钮：

```text
复制当前页面 JD 文本
```

插件打包：

```bash
npm run extension:crx
npm run extension:zip
```

产物：

```text
extension-dist/job-hub-extension.crx
extension-dist/job-hub-extension.zip
```

### 12. Tauri 桌面壳

目录：

- `src-tauri/`

已创建：

- Tauri 配置
- Rust SQLite 后端结构
- `load_app_state`
- `save_app_state`
- `import_batch`

当前本机未安装 Rust/Cargo 时，主要使用浏览器版。

## 运行方式

### 安装依赖

```bash
cd C:\works\自助求职app
npm install
```

### 启动开发环境

```bash
npm run dev
```

启动后访问：

```text
http://127.0.0.1:1420
```

JD proxy 健康检查：

```text
http://127.0.0.1:8787/health
```

### 只启动 Vite

```bash
npm run dev:vite
```

注意：只启动 Vite 时，JD 链接代理可能不可用。

### 单独启动 JD proxy

```bash
npm run jd-proxy
```

### 测试

```bash
npm test
```

当前验证结果：

```text
14/14 passed
```

### 构建

```bash
npm run build
```

当前构建通过，但有 chunk size warning，主要来自 PDF 解析相关依赖。

### 插件打包

```bash
npm run extension:crx
npm run extension:zip
```

## 重要问题记录：BOSS 直聘链接读取

用户测试链接：

```text
https://www.zhipin.com/job_detail/c06a54a90342cb130nB72964FFtQ.html?securityId=...
```

实际返回：

```text
https://www.zhipin.com/web/passport/zp/security.html
请稍候 - BOSS直聘
```

含义：

- 链接本身是 BOSS 岗位详情页。
- 但 Node 直接抓取时，BOSS 返回安全验证页。
- 本地代理自动打开 Chrome/Edge 后，仍可能读到安全验证 DOM，而非 JD 正文。
- 当前实现不能绕过 BOSS 安全验证。

当前已实现的本地解决思路：

- 启动本地 Chrome/Edge。
- 使用持久 profile：

```text
C:\works\自助求职app\.jd-browser-profile
```

- 用户在该浏览器窗口完成验证/登录。
- 再次点击“识别链接”时尝试复用已打开岗位页读取 DOM。

仍存在的问题：

- 某些情况下，用户看到浏览器跳到岗位页，但代理读取到的 DOM 仍是 BOSS 安全验证内容。
- 可能原因包括：
  - 页面正文未真正加载到 DOM。
  - BOSS 对远程调试/自动化会话仍有限制。
  - 页面需要用户交互后才将正文写入 DOM。
  - 当前 CDP 读取目标仍未命中真实正文节点。

后续建议：

1. 增加 JD proxy 调试接口，例如：

```text
/debug/pages
/debug/read-current
```

用于直接返回当前 Chrome 调试端口所有页面标题、URL、正文前 1000 字。

2. 增加“读取当前前台页”按钮，而不是按 URL 匹配。

3. 对 BOSS 页面做专门 DOM selector：

```text
.job-sec-text
.job-detail-section
.job-detail
.job-detail-box
```

4. 如果用户坚持不用插件，可继续增强本地浏览器控制逻辑，但不能绕过验证码/风控。

## 关键修改历史

### 初始化

- 创建 `package.json`
- 创建 Vite React TypeScript 项目
- 创建 `src/`、`extension/`、`src-tauri/`、`tests/`

### 数据模型

新增 `src/domain/types.ts`：

- `Platform`
- `Opportunity`
- `Conversation`
- `Message`
- `Reminder`
- `ResumeProfile`
- `ResumeVersion`
- `DraftReply`
- `LlmSettings`

### 消息归一化

新增：

- `src/domain/normalization.ts`
- `src/domain/mailParser.ts`
- `src/domain/intent.ts`

实现邮件和浏览器 payload 到统一数据结构的转换。

### Agent Runtime

新增：

- `src/agent/runtime.ts`

实现 Agent 建议扫描和执行。

### 模型 API

新增：

- `src/agent/llmClient.ts`

实现：

- `/models` 自动检测模型
- `/chat/completions` 回复生成
- 模型增强简历生成
- 图片简历解析

### 简历工具

新增：

- `src/agent/resumeTools.ts`

实现：

- `parse_resume_file`
- `infer_jd_from_opportunities`
- `infer_jd_from_url`

### JD Proxy

新增：

- `scripts/jd-proxy.mjs`
- `scripts/dev-with-proxy.mjs`

修改：

- `vite.config.ts`
- `package.json`

实现本地 JD 链接读取代理。

### Chrome Extension

新增：

- `extension/manifest.json`
- `extension/content.js`
- `extension/popup.html`
- `extension/popup.js`
- `extension/popup.css`
- `extension/README.md`

后续增强：

- 支持 BOSS 岗位详情页正文 selector。
- 新增“复制当前页面 JD 文本”按钮。

### Extension 打包

新增：

- `scripts/pack-extension.mjs`

命令：

```bash
npm run extension:crx
npm run extension:zip
```

### 测试

当前测试覆盖：

- Agent Runtime
- 回复生成
- 简历定制事实约束
- 邮件解析
- 消息归一化
- 模型列表识别
- JD 自动识别
- URL JD 识别
- 本地代理 fallback

测试文件：

- `tests/agentRuntime.test.ts`
- `tests/assistant.test.ts`
- `tests/mailParser.test.ts`
- `tests/normalization.test.ts`
- `tests/llmClient.test.ts`
- `tests/resumeTools.test.ts`

## 当前依赖

生产依赖：

- `@tauri-apps/api`
- `lucide-react`
- `mammoth`
- `pdfjs-dist`
- `react`
- `react-dom`
- `ws`

开发依赖：

- `@tauri-apps/cli`
- `@types/react`
- `@types/react-dom`
- `@vitejs/plugin-react`
- `typescript`
- `vite`

## 当前已知限制

- BOSS 直聘等平台有安全校验，不能保证纯链接直接读到 JD。
- 本地 JD proxy 不能也不应绕过验证码/风控。
- 需要登录态的页面，Node 代理无法自动拥有用户浏览器 Cookie。
- 图片简历解析依赖支持图片输入的模型。
- `.doc` 暂不支持。
- Tauri 桌面端未在当前机器编译验证，因为缺 Rust/Cargo。
- 构建存在大 chunk warning，主要来自 PDF/Word 解析库。

## 最近一次 BOSS 链接读取问题记录

用户测试的 BOSS 直聘链接：

```text
https://www.zhipin.com/job_detail/c06a54a90342cb130nB72964FFtQ.html?securityId=...
```

当前报错表现：

```text
浏览器直接读取失败：Failed to fetch；
本地代理读取失败：409 Conflict: Blocked by site verification；
最终跳转到 https://www.zhipin.com/web/passport/zp/security.html...
```

这说明代码已经走到了本地 JD proxy 和本地浏览器渲染 fallback，但 BOSS 返回的是安全验证页，而不是岗位详情正文。弹出浏览器窗口是因为代理尝试用本机 Chrome/Edge 渲染目标页面并读取 DOM；如果该窗口仍停留在安全验证页，代理只能读到安全验证页内容，无法得到“岗位职责/任职要求”正文。

当前实现已经做过的处理：

- 先从前端直接 `fetch` 链接，失败后进入本地代理。
- 本地代理用桌面浏览器常见 UA 拉取目标页面。
- 识别到 BOSS 安全页后，尝试启动本地 Chrome/Edge。
- 使用持久化浏览器 profile：`.jd-browser-profile`。
- 使用 Chrome DevTools Protocol 读取页面 DOM。
- 尝试复用已经打开的同一岗位详情页。
- 如果读取到的仍是安全验证页，则返回 `409 Blocked by site verification`。

当前没有做、也不应做的事：

- 不绕过验证码。
- 不伪造或窃取用户登录态。
- 不破解平台风控。
- 不自动投递或自动发送消息。

后续要继续解决“尽量不用插件，直接给链接读取”的方向：

1. 增加代理调试输出，把 Chrome 当前页面标题、URL、正文前 1000 字显示在前端，方便确认到底读到了安全页还是岗位页。
2. 增加“读取本地浏览器当前前台页”的按钮：用户自己打开并通过验证后，应用直接读当前已打开页面，而不是重新导航 URL。
3. 增加 BOSS 专用 DOM 规则：优先抓取 `.job-detail-section`、`.job-sec-text`、`.job-detail`、`[class*=job]` 等正文节点。
4. 如果站点允许分享页或移动端公开页，增加公开页面 fallback。
5. 如果仍被平台风控拦截，只能要求用户完成验证后再读取可见页面内容，不能从服务端强行绕过。

## 下一步建议

优先级从高到低：

1. 增加 JD proxy 调试页面和接口，定位 BOSS DOM 读取到底读到了什么。
2. 增加“读取当前本地浏览器前台页 JD”功能，不再依赖 URL 匹配。
3. 将 JD proxy 和模型 API key 管理迁入 Tauri 后端。
4. 增加力扣招聘平台规则。
5. 增加更多真实平台页面 fixture，校验 extension selectors。
6. 优化 PDF/Word 解析库 chunk。
7. 完善简历导出为 PDF/DOCX。

## 2026-06 最新增量：简历智能体、平台同步、邮箱同步与本地隐私

本阶段围绕“真实可用的本地求职智能体”继续增强，重点解决简历生成质量、招聘平台消息同步、邮箱 HR 邮件自动获取、本地账号绑定和数据隐私边界。

### 1. 简历智能体质量重构

涉及文件：

- `src/domain/assistant.ts`
- `src/domain/directionClassifier.ts`
- `src/domain/matchingScorer.ts`
- `src/agent/resumeExporter.ts`
- `src/agent/resumeTools.ts`
- `src/agent/llmClient.ts`
- `src/App.tsx`

主要改动：

- 重写基础简历事实拆分逻辑，避免 PDF/OCR 文本整段被识别成一个事实。
- 增加教育、技能、项目、荣誉等事实分类清洗。
- 过滤手机号、邮箱、学校名、域名等噪声，避免进入技能关键词。
- 增加 OCR/PDF 串联噪声判断，过滤“教育 + 技能 + 荣誉 + 综合优势”混成一行的异常文本。
- 生成前对教育、技能、项目进行去重、降噪和截断。
- 优化岗位方向识别，增加交易系统、后端、Linux、后台、性能调优等强规则，避免被基础简历中的“前端”污染。
- 优化 JD 要求提取，过滤碎片文本，并强化本科、Linux、算法、后端、性能等要求的匹配。

### 2. 简历模板和模型生成能力升级

涉及文件：

- `src/agent/resumeExporter.ts`
- `src/agent/llmClient.ts`
- `src/agent/resumeTools.ts`
- `src/App.tsx`

主要改动：

- 将投递版简历从“分析表/堆 section”改为 A4 两栏正式简历模板。
- 模板结构包括：顶部个人信息、求职意向、头像、三段能力条、教育背景、技术能力、个人摘要、项目经历、岗位相关亮点。
- 支持头像上传并嵌入简历。
- 简历正文不再出现“匹配度 / 待补充 / 缺失 / 真实性校验”等系统诊断信息。
- 系统诊断信息改为显示在应用界面状态栏。
- AI 输出结构从简单字段升级为完整简历蓝图：
  - `summary`
  - `fitCards`
  - `roleHighlights`
  - `projectDescriptions`
  - `skillHighlights`
  - `missingNotes`
- Prompt 要求模型不要只填空，而是负责内容层级、取舍、叙事和岗位化表达。
- 新增“给智能体的额外要求”输入框，内容会进入模型 Prompt 并影响生成。
- 新增“使用系统模板排版”开关：
  - 开启：模型生成结构化内容，系统模板负责排版。
  - 关闭：模型直接生成完整 HTML 简历，用于测试模型自身生成能力。
- 生成状态会明确提示本次是否调用模型 API、是否回退本地规则。

### 3. 招聘平台账号本地绑定和自动同步

涉及文件：

- `src/domain/types.ts`
- `src/agent/platformSync.ts`
- `src/App.tsx`
- `scripts/jd-proxy.mjs`
- `src/storage/repository.ts`
- `src-tauri/src/main.rs`

主要改动：

- 平台账号支持本地登记账号标识和备注。
- 设置页新增“招聘平台账号绑定”表单。
- 支持登记：BOSS 直聘、牛客、智联招聘、前程无忧。
- 明确说明：账号信息只保存在本机本程序，不上传云端，不填写平台密码。
- 自动同步定时器：有已登记平台账号时，每 60 秒尝试同步一次。
- 新消息自动归一化并汇入统一收件箱。
- 成功同步但无新消息时，也会更新账号的最后同步时间。
- 修复绑定 BOSS 后反复打开页面的问题：
  - 新增 `/debug/open-url`，绑定时只打开或复用页面，不长轮询读取。
  - `/debug/read-url` 支持按同域名复用已存在页面。
  - 后台读取时不再反复把标签页切到前台。
- 平台同步不再要求当前必须打开对应网站，系统会主动打开对应消息页并复用本机登录会话。

### 4. 邮箱 HR 邮件自动获取

涉及文件：

- `scripts/jd-proxy.mjs`
- `src/agent/emailSync.ts`
- `src/domain/types.ts`
- `src/domain/mailParser.ts`
- `src/App.tsx`
- `src/storage/repository.ts`
- `src-tauri/src/main.rs`
- `package.json`

新增依赖：

- `imapflow`
- `mailparser`

主要改动：

- 新增本地接口 `POST /email/sync`。
- 通过 IMAP 在本机读取邮箱最近 21 天邮件。
- 本地筛选招聘/HR相关邮件关键词：招聘、求职、投递、简历、面试、笔试、测评、offer、岗位、职位、HR、校招、实习，以及 BOSS、牛客、智联、前程无忧、Moka、北森、Workday、Greenhouse、Lever 等。
- 邮件解析后复用 `parseRecruitingEmail()`，自动转为岗位、会话、消息和提醒。
- 新增 `src/agent/emailSync.ts`，负责调用本地邮件同步接口并合并进应用状态。
- 设置页新增“邮箱 HR 邮件同步”配置：
  - 邮箱地址
  - 显示名称
  - IMAP Host
  - Port
  - 用户名
  - 授权码/应用专用密码
  - SSL/TLS
- 邮箱配置只保存在本机本程序。
- 手动“同步消息”和自动同步都会同时同步平台消息和邮箱 HR 邮件。

### 5. 本地隐私与合规边界更新

当前边界：

- 不上传招聘平台账号信息到云端。
- 不上传邮箱账号配置到云端。
- 不要求填写招聘平台密码。
- 邮箱建议填写授权码/应用专用密码，不建议填写网页登录密码。
- 平台同步复用本机浏览器登录会话，不绕过验证码、登录或风控。
- 邮件同步通过本机 `127.0.0.1` 代理执行，解析和筛选均在本机完成。
- 不自动发送 HR 消息。
- 不自动投递岗位。
- 简历生成不编造不存在的经历、公司、项目、指标或技能。

### 6. 最新验证结果

已执行并通过：

```bash
node --check scripts/jd-proxy.mjs
npx tsc --noEmit
npm test
npm run build
```

测试结果：

```text
14/14 passed
```

构建结果：

- 构建成功。
- 仍有 Vite chunk size warning，主要来自 PDF/Word 解析相关依赖。
