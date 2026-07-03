# BOSS 直聘爬虫与求职助手迭代记录

本文档记录截至目前围绕“自助求职 app”完成的主要改动、测试结果、已知问题和后续建议。

## 2026-07-01 最新补充：同步提速、BOSS 调试端口修复、Outlook 桌面端邮件定位

### 目标

用户连续反馈三个关键问题：

1. 同步太慢，尤其是邮箱 IMAP 扫描和 AI 分析会拖住整个“同步消息”按钮。
2. BOSS 诊断显示：

```text
debug_port_unavailable
缓存消息 0
岗位链接 0
```

3. 邮件“打开来源”只打开邮箱网页版，用户希望使用 Outlook 桌面端定位原邮件，同时保持“不自动回复、不自动发送”的边界。

### 已完成：邮箱与总同步提速

在 `scripts/jd-proxy.mjs` 中将邮箱默认扫描范围从偏全量扫描改为日常快速同步：

```text
JD_EMAIL_SYNC_LOOKBACK_DAYS=30
JD_EMAIL_SYNC_MAX_MESSAGES=300
JD_EMAIL_SYNC_MAX_MESSAGES_PER_MAILBOX=120
JD_EMAIL_SYNC_MAX_MAILBOXES=3
```

原先默认值过大：

```text
365 天 / 2500 封 / 每文件夹 600 封 / 8 个文件夹
```

这会导致 IMAP 扫描、正文解析、招聘候选过滤和 AI 分析全部变慢。

在 `src/agent/emailSync.ts` 中完成：

- 新增邮箱账号同步并发上限：

```text
EMAIL_ACCOUNT_SYNC_CONCURRENCY = 3
```

- 新增候选邮件分析并发上限：

```text
EMAIL_ANALYSIS_CONCURRENCY = 4
```

- 多邮箱账号不再串行等待。
- 同一邮箱返回的候选邮件不再逐封等待 AI/规则分析。
- 最终仍集中按消息 `id` 去重后写入本地状态，避免并发导致重复消息。

在 `src/App.tsx` 中完成：

- 自动同步从“先平台/BOSS，再邮箱”改为并行：

```text
syncAllPlatforms(...)
syncEmailAccounts(...)
```

- 手动“同步消息”同样改为并行。
- 新增 `mergeSyncedStates(...)` 和 `mergeById(...)`，把平台同步结果和邮箱同步结果合并为一份状态。
- 同步提示文案改为“正在并行同步招聘平台和邮箱消息...”。

### 已完成：BOSS 监听 debug_port_unavailable 修复

问题根因：

- 之前 `/crawler/boss/open-chat` 的普通聊天窗口逻辑会调用：

```text
closeBossDebugBrowserIfAny()
```

- 该函数会查找监听 `9224` 端口的 Edge/Chrome/Brave 进程并强制关闭。
- 这意味着用户点击“BOSS 专用窗口打开消息”时，可能把后台 BOSS 消息监听依赖的调试窗口直接关掉。
- 结果就是诊断面板显示：

```text
debug_port_unavailable
缓存消息 0
岗位链接 0
```

已修复：

- `/crawler/boss/open-chat` 不再调用 `closeBossDebugBrowserIfAny()`。
- BOSS 手动消息窗口启动时也带上：

```text
--remote-debugging-port=9224
--remote-allow-origins=*
```

- `/crawler/boss/open-user-url` 打开 BOSS 岗位详情时也带同一个调试端口。
- 点击“开启消息监听”时，代理会先 `ensureBossCrawlerWindow(...)`，等待调试端口就绪，再异步触发后台刷新。

新的预期行为：

- 打开 BOSS 聊天页/岗位详情页不会再把后台监听端口杀掉。
- 如果 BOSS 诊断仍显示 `debug_port_unavailable`，优先重新点击“登录 BOSS 账号（爬虫窗口）”，完成登录并保持窗口打开。

### 已完成：Outlook 桌面端打开邮件来源

用户要求邮件来源不只打开 QQ/邮箱网页版，而是用 Outlook 桌面端定位原邮件。

在 `src/App.tsx` 中完成：

- `selectConversationSource(...)` 返回对应的 `message`。
- 邮件来源分支不再只执行：

```ts
window.open(url, "_blank", "noopener,noreferrer")
```

- 新增：

```text
openEmailSourceInOutlook(...)
```

- 点击邮件“打开来源”或“发送”时：
  1. 先复制快捷回复/AI 回复草稿到系统剪贴板。
  2. 调用本地代理 `/email/open-outlook-source`。
  3. 代理失败时再回退打开原网页来源链接。

在 `scripts/jd-proxy.mjs` 中新增接口：

```text
POST /email/open-outlook-source
```

新增函数：

```text
openEmailSourceInOutlook(context)
```

实现方式：

- Windows 下通过 Outlook COM：

```powershell
New-Object -ComObject Outlook.Application
```

- 读取本机 Outlook MAPI Stores。
- 遍历文件夹和近期邮件。
- 根据以下信息打分：
  - 邮件主题
  - 发件人姓名/邮箱
  - 收件时间
- 分数达到阈值后调用：

```powershell
$bestItem.Display($false)
```

- 如果传入 `draft`，代理端也会执行一次：

```powershell
Set-Clipboard -Value $draft
```

功能边界：

- 只打开匹配邮件窗口。
- 不自动点击“回复”。
- 不自动粘贴到 Outlook。
- 不自动发送。
- 如果 Outlook 未安装、未登录、该邮箱未添加到 Outlook、或邮件尚未同步到本地，会返回失败并由前端回退网页来源。

已知限制：

- IMAP 同步拿不到 Outlook 桌面内部的永久 `EntryID`。
- 因此当前不是按永久 ID 直开，而是按“主题 + 发件人 + 时间”进行本地打分搜索。
- QQ 邮箱网页版没有稳定可公开拼接的单封邮件深链；如果用户希望 QQ 邮箱也由桌面端定位，需要先把 QQ 邮箱添加到 Outlook 桌面端并完成同步。

### 验证状态

在同步提速与 BOSS 监听端口修复后，已成功运行：

```text
node --check scripts\jd-proxy.mjs
npm test
npm run build
```

测试结果：

```text
60/60 passed
```

后续新增 Outlook 桌面端定位接口后，曾尝试再次运行 `node --check` 和 `npm test`，但工具审批因系统内存过载被拒绝，因此该次新增 Outlook COM 链路尚未在本轮工具里完成自动测试。建议用户重启：

```powershell
npm run dev
```

然后用一封已经同步到 Outlook 桌面端的招聘邮件验证“打开来源”。

## 2026-07-01 最新补充：BOSS 消息监听诊断面板

### 本次目标

用户反馈统一收件箱里 BOSS 直聘消息又变成 0，且不确定“监听”到底是否失效。为避免只看前端数量猜问题，本次新增一个可视化诊断入口，把后台 BOSS 缓存状态直接展示出来。

### 已完成改动

在 `src/App.tsx` 中新增：

- `BossMonitorDiagnostic` 诊断数据结构。
- `refreshBossMonitorDiagnostic()`：读取本地代理接口：

```text
http://127.0.0.1:8787/crawler/boss/messages/status?maxEvents=50
```

- `buildBossMonitorDiagnostic(...)`：把代理返回的事件、错误、刷新状态和岗位详情链接归一化。
- `BossMonitorDiagnosticPanel`：在“岗位看板 / BOSS 职位搜索采集”区域展示监听诊断。

诊断面板会显示：

- 监听是否开启。
- 后台刷新是否进行中。
- 当前缓存消息数量。
- 当前缓存中带 `job_detail` 岗位详情链接的消息数量。
- 轮询间隔。
- 最近刷新时间。
- 最近错误。
- 最近 5 条带岗位链接的 BOSS 消息，可直接点击岗位详情链接。

同时在 `src/agent/platformSync.ts` 中调整：

- 统一收件箱读取 BOSS 后台缓存的超时时间从 `1500ms` 放宽到 `6000ms`。
- 触发后台刷新仍保持异步短等待，不让一次同步阻塞很久。
- 目的：避免代理缓存里明明有带岗位详情链接的 BOSS 消息，但前端因为读取缓存超时而显示 BOSS 为 0。

在 `src/styles.css` 中新增：

- `.diagnostic-panel`
- `.diagnostic-grid`
- `.diagnostic-item`
- `.diagnostic-links`
- `.error-text`

### 使用方式

1. 启动应用：

```text
npm run dev
```

2. 进入“岗位看板”。
3. 在 BOSS 控制区点击“刷新诊断”。
4. 重点看两项：

```text
缓存消息
岗位链接
```

如果“缓存消息”为 0，说明后台 BOSS 监听/缓存没有拿到可用聊天事件，问题多半在 BOSS 窗口、登录态、安全验证、调试端口连接或代理进程。

如果“缓存消息”大于 0 但“岗位链接”为 0，说明监听拿到了消息，但没有提取到岗位详情链接，统一收件箱无法稳定直跳岗位详情，需要继续优化事件中的 `sourceUrl` 或消息正文链接提取。

如果“岗位链接”大于 0，但统一收件箱仍显示 BOSS 为 0，则问题在前端同步、归一化、去重或来源筛选逻辑。

## 0. 最新同步：BOSS 打开来源/发送链路改造

更新时间：2026-06-30

本次主要解决用户反馈的现象：

```text
点击发送或打开来源后，BOSS 聊天页刚出现/刚输入搜索词就刷新、跳回新建标签页或 about:blank；
怀疑 BOSS 检测 DevTools / CDP / 自动化控制。
```

### 0.1 关键判断

经过排查，当前交互窗口不是无头浏览器，但此前使用了：

```text
--remote-debugging-port=9224
Chrome DevTools Protocol / CDP
```

这类 DevTools 调试通道本身可能被 BOSS 识别。用户引用的 BOSS 爬虫项目也提到 BOSS 对无头浏览器、DevTools/F12、浏览器指纹和自动化行为非常敏感。因此这轮改造的结论是：

```text
后台同步可以继续低频复用爬虫链路；
但用户点击“打开来源/发送”的交互链路，不应再使用 DevTools/CDP 控制 BOSS 页面。
```

### 0.2 已完成改造

在 `scripts/jd-proxy.mjs` 中完成：

- `/crawler/boss/open-chat` 不再调用 `openOrFocusDebugPage(...)` 控制 BOSS 页面。
- 移除了该路径上的 `forceNavigate: true`，避免每次打开来源时强制刷新聊天页。
- 交互打开 BOSS 时会先尝试关闭旧的 `9224` 调试窗口，避免继续暴露 DevTools 调试端口。
- 新增普通 Edge 打开流程：

```text
openBossManualChatBrowser()
```

- 普通窗口仍复用项目专用 profile：

```text
.boss-crawler-profile
```

- 但普通窗口不再带：

```text
--remote-debugging-port=9224
```

- 新增系统级辅助输入：

```text
runBossSystemChatAssist()
```

当前默认安全行为：

1. 打开/激活普通 Edge BOSS 聊天页。
2. 在屏幕右上角显示临时定位提示，包含公司、HR、岗位摘要和搜索词。
3. 获取屏幕分辨率与 BOSS 窗口矩形，并保存一次调试截图。
4. 不再点击搜索框、不再自动输入搜索词、不再点击搜索结果。
5. 如果本次是“发送”并且已有回复草稿，保持前端复制好的回复内容，不覆盖剪切板。
6. 如果本次只是“打开来源”且没有回复草稿，则把公司/HR 搜索词复制到系统剪切板，方便用户手动粘贴到 BOSS 搜索框。

2026-06-30 追加后，统一收件箱会优先尝试打开岗位详情链接；如果没有岗位详情链接，BOSS 聊天页会传入 `bestEffortSearch=1`，重新启用“尽力搜索并点击首个候选”的兜底路径。

新增辅助函数：

- `closeBossDebugBrowserIfAny()`
- `runPowerShellJson()`
- `showBossSystemAssistToast()`

### 0.2.1 已废弃路径：自动搜索并点击结果

此前曾尝试过“点击搜索框 + 键入搜索内容 + 触发搜索 + 点击第一条结果”的系统级自动化路径。用户后续明确希望去掉“寻找对应 HR 聊天框”的功能，因此该路径不再作为运行路径使用。

历史实现曾保存每一步截图：

```text
01_window_activated.png
02_click_search_box.png
03_after_type_keyword.png
04_press_enter_search.png
05_after_search_results.png
06_click_first_result.png
07_after_result_clicked.png
```

- 截图目录：

```text
C:\works\自助求职app\.boss-vision-debug
```

- 该路径会记录：
  - `screen`
  - `windowRect`
  - `searchPoint`
  - `resultPoint`
  - `screenshots`
  - `searchTrigger`

当前运行路径分两类：没有 `bestEffortSearch=1` 时仍是被动打开模式；统一收件箱打开 BOSS 聊天来源时会传入 `bestEffortSearch=1`，从而执行上述搜索与点击步骤作为兜底。

在 `src/agent/platformSync.ts` 中完成：

- 前端消息提示支持识别：
  - `manualMode`
  - `passiveOpenOnly`
  - `searchKeyword`
  - `keywordCopied`
- 成功提示会显示类似：

```text
已打开BOSS聊天页，未自动点击会话；搜索词「柠檬微趣」已复制，可手动粘贴定位
```

### 0.3 当前交互链路的新边界

点击“发送”时：

- 应用内的快捷回复/AI 回复仍会先复制到系统剪切板。
- BOSS 打开来源链路会收到 `draft` 参数，因此不会再把搜索词写入剪切板。
- 回复内容应继续保留在系统剪切板中，方便用户到 BOSS 输入框手动粘贴。
- 不自动把回复填入 BOSS 消息输入框。
- 不自动发送消息。

点击“打开来源”时：

- 如果消息或岗位中存在 `job_detail` 链接，优先打开 BOSS 岗位详情页。
- 如果没有岗位详情链接，则打开/激活 BOSS 普通聊天窗口。
- 通过右上角临时提示辅助人工确认目标公司、HR 和岗位摘要。
- 当前统一收件箱会启用搜索兜底：输入公司/HR 搜索词，按 Enter，并尽量点击首个结果。
- 如果搜索兜底失败，仍可按右上角提示和剪切板手动定位。

### 0.4 已验证结果

当前搜索兜底模式的返回示例：

```text
company=柠檬微趣
role=游戏客户端开发实习生
summary=测试：请定位柠檬微趣相关 BOSS 会话
```

调用：

```text
http://127.0.0.1:8787/crawler/boss/open-chat
```

返回核心结果：

```json
{
  "manualMode": true,
  "devtoolsAvoided": true,
  "systemInput": true,
  "visualSearched": true,
  "resultClicked": true,
  "searchKeyword": "柠檬微趣",
  "clipboardRestored": true
}
```

同时验证：

```text
http://127.0.0.1:9224/json/list
```

结果为连接关闭，说明本次交互窗口没有继续暴露 DevTools 调试端口。

若未启用 `bestEffortSearch`，被动打开模式仍会返回：

```json
{
  "passiveOpenOnly": true,
  "resultClicked": false,
  "searchKeyword": "柠檬微趣",
  "keywordCopied": true
}
```

### 0.5 当前保留的风险

- 岗位详情直跳不依赖系统级点击坐标。
- 聊天页搜索兜底仍依赖系统级点击坐标，因此只能作为 best-effort。
- 当前默认窗口位置为 `80,60`，大小为 `1280x900`。
- 旧自动搜索路径的坐标环境变量暂时保留，但当前运行路径不使用：

```text
BOSS_MANUAL_WINDOW_LEFT
BOSS_MANUAL_WINDOW_TOP
BOSS_MANUAL_WINDOW_WIDTH
BOSS_MANUAL_WINDOW_HEIGHT
BOSS_MANUAL_SEARCH_X
BOSS_MANUAL_SEARCH_Y
BOSS_MANUAL_RESULT_X
BOSS_MANUAL_RESULT_Y
BOSS_MANUAL_STARTUP_DELAY_MS
```

- 如果 BOSS 页面布局变化，可能需要重新调坐标。
- 如果 BOSS 仍触发安全验证，需要用户先在普通窗口内完成验证。
- 后台消息同步仍可能使用 CDP/爬虫能力，后续可继续把后台同步也拆成更低风险方案。

## 1. 背景目标

本轮工作的核心目标从最初的界面样式排查，逐步调整为：

1. 增加 BOSS 直聘相关爬虫能力。
2. 支持用户登录自己的 BOSS 账号。
3. 采集与用户本人相关的 BOSS 沟通/消息数据，而不是只抓公开职位列表。
4. 将采集到的消息接入现有求职助手的数据流。
5. 避免输出完整原始接口数据，防止敏感字段泄露。
6. 对项目测试、构建和爬虫实际运行进行验证。

## 2. 已完成的主要工作

### 2.1 CSS 问题排查

排查了 `src/styles.css` 中 `.assistant-panel` 的背景色：

```css
.assistant-panel {
  background: #fbfdff;
}
```

结论：这个背景只影响助手面板容器本身。输入框、按钮、消息气泡等子元素有独立的 `background` 样式，所以只改这一处时，视觉变化可能不明显。

### 2.2 BOSS 职位搜索爬虫

在 `crawler/boss_crawler.py` 中加入了公开职位搜索采集能力：

- 支持通过关键词搜索职位。
- 支持低频监听 BOSS 搜索页 API 响应。
- 从职位列表接口中提取：
  - 公司
  - 岗位
  - 招聘人
  - 薪资
  - 地点
  - 学历/经验要求
  - 技能标签
  - 福利信息
- 输出统一的 `RecruitingEvent` 结构。

相关参数：

- `--search-jobs`
- `--keyword`
- `--city`
- `--pages`

### 2.3 Node 代理接口扩展

在 `scripts/jd-proxy.mjs` 中增加了 BOSS 相关接口：

- `/crawler/boss/jobs`：运行 BOSS 职位搜索爬虫。
- `/crawler/boss/open-login-window`：直接打开 Edge 登录窗口，并使用专用用户数据目录。
- `/crawler/boss/open-default`：尝试用系统默认浏览器打开 BOSS 页面。

最终推荐登录方式是 `/crawler/boss/open-login-window`，因为它会使用项目目录下的：

```text
.boss-crawler-profile
```

这个目录保存登录态，后续 Python 爬虫会复用它。

### 2.4 前端集成

在 `src/agent/platformSync.ts` 和 `src/App.tsx` 中加入了前端侧调用能力：

- 打开 BOSS 登录窗口。
- 打开默认浏览器访问 BOSS。
- 按关键词采集 BOSS 职位。
- 将 BOSS 采集结果归一化并合并到应用状态中。

### 2.5 登录方案修正

最开始尝试用 Playwright 的登录窗口让用户扫码，但遇到：

- 窗口太快关闭。
- 页面跳到 `about:blank`。
- Edge/Playwright 偶发 `Target.createTarget` 失败。

后续改为直接启动 Edge：

```text
msedge --user-data-dir=.boss-crawler-profile --new-window https://www.zhipin.com/web/user/?ka=header-login
```

用户已经确认能够登录成功。

### 2.6 BOSS 账号消息采集

在登录成功后，使用同一个 `.boss-crawler-profile` 运行 Python 爬虫访问：

```text
https://www.zhipin.com/web/geek/chat
```

成功监听到 BOSS 沟通列表接口：

```text
https://www.zhipin.com/wapi/zprelation/friend/getGeekFriendList.json
```

并成功抽取过 10 条账号相关消息事件。

提取字段包括：

- 公司
- 岗位/职位
- 联系人
- 最近消息
- 未读数
- 最近时间

### 2.7 敏感数据输出清理

曾经在一次实际爬虫输出中发现 BOSS 原始接口对象很大，并包含敏感字段，例如：

- `securityId`
- `encryptBossId`
- `uid`
- 其他加密 ID 或内部字段

因此已修改爬虫输出策略：

- 不再输出完整 raw API 对象。
- `raw` 字段只保留安全元信息，例如：
  - `strategy`
  - `fieldCount`
  - `pairCount`
  - `rawType`

### 2.8 专门的聊天列表解析器

在 `crawler/boss_crawler.py` 中加入：

- `iter_chat_items()`
- `events_from_chat_payload()`

用于从 BOSS 沟通列表接口中稳定提取业务字段，而不是依赖泛化 JSON flatten。

### 2.9 爬虫稳定性改进

发现 BOSS 聊天列表接口不是每次进入页面都会稳定触发。已加入轻量重试逻辑：

- 首轮未捕获事件时，最多重进/刷新聊天页 2 次。
- 每次重试只做低频等待和滚动。
- 不进行高频请求。

相关元信息会记录：

- `apiHits`
- `responsesSeen`
- `retries`
- `debugUrls`

## 3. 当前测试结果

### 3.1 项目自动化测试

已运行：

```text
npm test
```

结果：

```text
52 passed
0 failed
```

覆盖内容包括：

- Agent 行为
- 简历事实校验
- OpenAI-compatible model list
- 邮件解析
- BOSS 垃圾消息过滤
- 公司/岗位/联系人抽取
- 浏览器扩展 payload 归一化
- 去重/聚合
- JD 推断与本地代理 fallback
- BOSS 后台缓存同步
- BOSS 空壳消息过滤
- offer 邮件识别
- OpenAI-compatible 招聘消息质量鉴别

### 3.2 生产构建

已运行：

```text
npm run build
```

结果：构建成功。

Vite 仅提示部分 chunk 超过 500 KB，这是体积警告，不是构建失败。

### 3.4 BOSS 打开来源/发送链路验证

已运行语法检查：

```text
node --check scripts\jd-proxy.mjs
```

结果：通过。

已运行生产构建：

```text
npm run build
```

结果：通过。

已运行本地服务：

```text
npm run dev
```

当前服务：

```text
Vite: http://127.0.0.1:1420/
JD Proxy: http://127.0.0.1:8787/
```

历史上曾使用“柠檬微趣”样例验证过自动搜索路径。当前统一收件箱会显式传入 `bestEffortSearch=1`，`/crawler/boss/open-chat` 应尽力返回：

```text
manualMode=true
devtoolsAvoided=true
systemInput=true
visualSearched=true
resultClicked=true
```

### 3.3 BOSS 爬虫实际测试

已使用命令等价于：

```text
c:/anaconda3/envs/jobhub_crawler/python.exe crawler/boss_crawler.py --profile .boss-crawler-profile --url https://www.zhipin.com/web/geek/chat --timeout 75 --login-wait 0 --max-events 10 --channel msedge
```

观察结果：

- 登录态有效。
- 曾成功命中 `getGeekFriendList.json`。
- 曾成功抓取 10 条账号相关消息。
- 后续多轮测试中，聊天列表接口偶发没有触发，只捕获到用户信息/标签接口。

因此当前结论是：

```text
账号链路能通，但聊天列表接口监听仍有偶发不稳定。
```

## 4. 已知问题

### 4.1 about:blank / 窗口关闭

如果 Playwright 控制的窗口关闭或跳到 `about:blank`，当前那一轮爬虫监听会受影响。原因是：

- 监听器挂在 Playwright 当前 `page` 上。
- 页面关闭后，响应事件不会继续触发。
- 页面跳到 `about:blank` 后，也不会再产生 BOSS 的聊天接口响应。

但这不代表登录态丢了。只要 `.boss-crawler-profile` 还在，并且用户登录态没有过期，下次重新打开 BOSS 聊天页仍可复用登录。

### 4.1.1 已做修正：登录窗口与采集窗口解耦

针对“一登录就很快跳到 `about:blank` / Playwright 登录页被关闭”的问题，已做如下调整：

- `/crawler/boss/login` 不再启动 Python Playwright 的 `login-only` 流程。
- `/crawler/boss/login` 与 `/crawler/boss/open-login-window` 统一改为由 Node 直接启动 Edge。
- Edge 使用项目专用 profile：

```text
.boss-crawler-profile
```

- Edge 登录窗口新增调试端口：

```text
--remote-debugging-port=9224
```

- Python 爬虫新增：

```text
--cdp-url http://127.0.0.1:9224
```

- 采集时如果检测到该调试端口可用，Python 会通过 Chrome DevTools Protocol 连接已经打开的 Edge，而不是再用同一个 profile 启动一个新的 Playwright 浏览器。
- 通过 CDP 连接的浏览器在采集结束后不会被爬虫关闭，避免把用户正在登录/已登录的 BOSS 窗口带到 `about:blank` 或直接关闭。

新的推荐流程：

1. 先在前端点击“登录 BOSS 账号（爬虫窗口）”。
2. 在弹出的 Edge 中完成 BOSS 登录，不要关闭窗口。
3. 回到应用点击同步或采集。
4. Python 爬虫会优先复用这个 Edge 登录窗口的调试连接。

### 4.1.2 已做修正：停止三次打开 chat 页面和后台反复同步

用户反馈现象：

```text
打开了三次 chat 界面后关闭，然后同步消息一直同步中；
隔一段时间又打开了三次 chat 界面后关闭。
```

原因分析：

- Python 爬虫原先为了触发 BOSS 聊天列表接口，会在首轮没有抓到事件时最多重新 `goto(chat)` 两次，所以用户看到一次同步中 chat 页被打开约三次。
- 如果没有连接到带调试端口的 BOSS 登录窗口，Node 会退回到 Playwright 持久化 profile 启动模式；这个模式结束时会关闭它自己打开的浏览器窗口。
- 前端自动同步定时器每 60 秒会调用平台同步，导致 BOSS 爬虫被后台再次触发。
- BOSS 专用爬虫失败后，前端还会 fallback 到通用页面读取逻辑，进一步增加打开页面的次数。

已修改：

- BOSS 消息同步失败后，不再 fallback 到通用 `debug/read-url` 页面读取。
- 自动同步定时器不再后台触发 BOSS 爬虫；BOSS 消息同步改为手动点击“同步消息”时执行。
- Node 代理在没有检测到 `9224` 调试端口时，不再偷偷启动 Playwright 浏览器抓 BOSS 消息，而是直接返回错误提示。
- Python 爬虫不再为了重试反复 `goto(chat)`，只在当前页面轻量滚动/按键触发接口。
- 前端对 BOSS 爬虫请求增加 45 秒超时，避免按钮长期停留在“同步中”。

新的行为：

- 没有先打开 BOSS 爬虫登录窗口：同步会快速提示错误，不会反复弹页面。
- 已打开并登录 BOSS 爬虫窗口：同步会复用该窗口监听接口，不主动关闭它。
- 后台自动同步不会再打扰 BOSS 页面。

### 4.1.3 已做修正：同步按钮改为读取后台缓存

用户反馈现象：

```text
同步消息太慢；希望爬虫可以实时在后台跑，点击同步时只检索消息范围。
```

已调整为“后台低频刷新 + 前端快速读缓存”：

- Node 代理进程维护 BOSS 消息内存缓存。
- 后台默认每 45 秒尝试刷新一次 BOSS 聊天消息。
- 刷新前会先检查 `9224` 调试端口，只有 BOSS 爬虫登录窗口打开时才采集。
- `/crawler/boss` 默认不再现场等待 Python 爬虫跑完，而是立即返回当前缓存。
- `/crawler/boss/refresh` 会异步触发一次刷新。
- `/crawler/boss?refresh=1` 可显式等待强制刷新完成。
- 前端 BOSS 同步读取缓存的超时缩短为 5 秒，避免长时间显示“同步中”。
- 打开 BOSS 登录窗口后，代理会延迟触发一次后台刷新。

新的行为：

- 点击“同步消息”主要是把后台已经抓到的缓存合并到统一收件箱。
- 首次登录后需要等一次后台刷新完成，通常几十秒内有缓存。
- 如果 BOSS 登录窗口没开，接口会快速返回提示，不再慢等。
- 可以通过环境变量调整：

```text
BOSS_CRAWLER_POLL_MS=45000
BOSS_CRAWLER_CACHE_TTL_MS=300000
```

### 4.2 聊天列表接口偶发不触发

BOSS 页面有时进入聊天页不会立刻请求 `getGeekFriendList.json`，可能与：

- 前端缓存
- 页面懒加载
- BOSS 自身接口节流
- 页面焦点/滚动行为
- 当前会话状态

有关。

已经加入轻量重试，但还不是 100% 稳定。

### 4.3 Windows 控制台编码问题

测试摘要中曾出现中文乱码或 GBK 编码报错。原因是测试脚本打印子进程输出时受 Windows 默认编码影响。

这不是 BOSS 数据损坏。后续摘要输出应使用 UTF-8 或 ASCII 转义，避免大段原始 JSON 输出。

## 5. 当前建议

1. 登录动作和爬虫动作要分开：
   - 先用专用 Edge 窗口登录。
   - 登录成功后再运行同步/采集。
2. 不建议依赖 Playwright 登录窗口长时间停留。
3. 如果页面跳到 `about:blank` 或关闭：
   - 当前监听会停止或失效。
   - 但登录态通常还保存在 `.boss-crawler-profile`。
   - 重新发起同步即可再次打开页面监听。
4. 下一步应继续增强 BOSS 消息采集稳定性：
   - 更明确地等待聊天列表 DOM 出现。
   - 尝试点击聊天列表区域或切换标签触发接口。
   - 必要时改成从页面已有状态/DOM 中兜底提取。
5. 所有爬虫输出继续保持安全摘要，不输出完整 raw API。

## 6. 2026-06-30 打开来源/发送交互调整

用户曾希望去掉“寻找对应 HR 聊天框”的自动化步骤，恢复为更稳的手动定位模式。随后又提出希望岗位详情能直跳，并尽量保留搜索能力，因此当前策略改为“岗位详情优先，聊天页搜索兜底”。

当前已调整为：

- 点击“打开来源”或“发送”时，优先打开岗位详情链接；没有岗位详情时打开/激活 BOSS 专用聊天页。
- 屏幕右上角显示公司、HR、岗位和最新消息摘要，方便人工定位。
- 如果是点击“发送”，前端会先把统一收件箱里的回复复制到系统剪切板；本地代理不会再用搜索词覆盖剪切板。
- 聊天页路径会尽量输入公司/HR 搜索词、按 Enter，并点击首个搜索结果。
- 前端提示文案不再暴露 DevTools/CDP 这类内部实现细节。
- 当前版本不自动填入聊天输入框、不自动发送消息；搜索定位只作为 best-effort。

当前推荐流程：

1. 在统一收件箱中选中 BOSS 会话。
2. 需要回复时，先编辑快捷回复或 AI 回复。
3. 点击“发送”，等待 BOSS 聊天页打开。
4. 如果进入的是聊天页，等待搜索兜底尝试定位首个候选。
5. 将剪切板中的回复粘贴到输入框，人工确认后发送。

### 6.1 2026-06-30 追加：岗位详情优先直跳 + 搜索兜底恢复

用户提出：如果消息里有岗位详情，应该优先直接跳转岗位详情；如果没有岗位详情，则希望尽量保留搜索定位能力。

当前已调整为：

- 前端打开来源时会优先从以下位置查找 BOSS 岗位详情链接：
  - 最新消息 `sourceUrl`
  - 岗位 `sourceUrl`
  - 消息正文中的 `https://www.zhipin.com/job_detail/...html` 链接
- 如果命中岗位详情链接，则调用 `/crawler/boss/open-user-url`，只打开用户显式选择的 BOSS 页面，不读取、不解析、不爬取页面内容。
- 如果没有岗位详情链接，仍打开 BOSS 聊天页。
- BOSS 聊天页路径会传入 `bestEffortSearch=1` 和 `clickFirstResult=1`，本地代理会尽量完成：
  - 激活 BOSS 窗口
  - 输入公司/HR 搜索词
  - 按 Enter 搜索
  - 点击首个搜索结果
- 搜索兜底失败时不影响主流程；用户仍可通过右上角提示和剪切板手动定位。
- 点击“发送”时仍会优先保留统一收件箱里的回复内容，旧搜索流程会在完成搜索后恢复原剪切板。

### 6.2 2026-07-01 修复：打开来源误传点击事件

用户反馈点击“打开来源”后出现：

```text
value?.replace is not a function
```

原因是 React 按钮的 `onClick={onOpenSource}` 会把点击事件对象传入 `openConversationSource`，该对象随后被误当成 `draftReply` 进入 URL 参数归一化逻辑，导致 `.replace()` 调用失败。

已修复：

- `ConversationPanel` 内的“打开来源”按钮改为 `onClick={() => onOpenSource()}`，不再透传点击事件。
- 父组件传入 `onOpenSource={() => { void openConversationSource(); }}`，确保打开来源是无参调用。
- `openConversationSource` 对入参做类型判断，只有字符串才会作为回复草稿。
- `appendTrimmedParam` 改为防御式处理非字符串值，避免类似事件对象再次导致崩溃。
- 新增测试覆盖“误传非字符串 draftReply 不应崩溃，也不应把 `[object Object]` 拼进 URL”。

## 7. 2026-07-01 测评/笔试栏 AI 深度解析优化

用户反馈：测评/笔试栏里仍会混入“未识别岗位”、消息不完整、无效内容；同时明确的面试、笔试、未通过应该准确分类，不能只靠关键词规则。

已完成：

- 新增 `analyzeRecruitingMessageWithAi`，调用用户在设置里接入的 OpenAI-compatible API，对招聘消息做深度解析。
- 模型返回结构包含：
  - `valid`
  - `intent`
  - `status`
  - `company`
  - `role`
  - `confidence`
  - `reason`
  - `signals`
- 新增 batch 层适配器 `refineBatchWithDeepRecruitingAnalysis`，在消息入库前把模型结果写回：
  - 机会状态 `Opportunity.status`
  - 消息意图 `Message.intent`
  - 公司/岗位
  - 提醒事项
- 邮箱同步已接入深度解析：模型启用时，每封候选招聘邮件入库前都会先走模型判定。
- 平台同步和 BOSS 后台消息缓存也已接入同一套深度解析。
- 模型判定 `valid=false` 时，该消息不会进入统一收件箱和看板。
- 模型判定“笔试未通过/测评未通过/面试未通过”时，拒信优先级高于笔试/面试关键词，会归到 `rejected`，不会误进“测评/笔试”栏。
- 岗位看板新增“AI复核看板”按钮，可对当前已经入库的历史消息重新调用模型 API 复核；模型判无效的会话会被移出，模型判有效的会更新意图、状态、公司、岗位和提醒。
- 如果模型不可用或请求失败，系统仍保留原本本地规则兜底。
- 新增测试覆盖“笔试未通过”应被模型归类为 `rejection/rejected`。

## 8. 2026-07-01 收件箱到简历智能体联动

用户提出：统一收件箱需要能快速跳转岗位详情和快速生成简历；BOSS 爬虫也应尽力带出岗位详情链接，否则简历生成缺少 JD 链接。

已完成：

- BOSS 聊天爬虫新增岗位详情链接提取：
  - 优先读取 `jobUrl/detailUrl/jobDetailUrl/url/href/link` 等直接字段。
  - 如果接口只返回 `encryptJobId`，则构造 `https://www.zhipin.com/job_detail/{encryptJobId}.html`。
  - 如果存在 `securityId/lid`，会拼到查询参数中。
- BOSS 聊天事件的 `sourceUrl` 会优先使用岗位详情链接；没有岗位详情时才回退到聊天/API 来源 URL。
- 消息正文会追加 `岗位链接：...`，便于前端、简历智能体和用户直接识别。
- 统一收件箱详情区新增“生成简历”按钮。
- 点击“生成简历”后会：
  - 自动跳转到“简历智能体”页。
  - 自动填充目标岗位。
  - 自动填充 JD 文本草稿，包含公司、岗位、联系人、岗位链接和最近招聘消息。
  - 自动把可识别的岗位详情/ATS/招聘链接填入 JD 链接框。
  - 如果链接可读，会继续调用现有 JD 链接识别能力补全 JD；如果链接读取失败，会保留收件箱消息作为 JD 草稿。
- 前端不会把邮箱页面、BOSS 聊天页等普通来源页误当成 JD 链接；只有岗位详情、ATS、招聘职位页特征明显的 URL 才会填入 JD 链接框。

说明：历史已经同步进本地状态的旧 BOSS 消息不会自动补出岗位详情链接；需要重新同步一次，且 BOSS 接口实际返回了 `encryptJobId/jobUrl` 等字段时，才会有可直跳的岗位详情链接。

## 9. 2026-07-01 PyAutoGUI 桌面辅助试验版

用户希望先用 PyGUI/PyAutoGUI 路线试一下，避免无头浏览器和 DevTools 自动化造成 BOSS 页面刷新、跳 about:blank 或触发验证。

已完成试验版接入：

- 新增 `crawler/boss_desktop_agent.py`：
  - 使用 PyAutoGUI 操作真实前台浏览器窗口。
  - 激活 BOSS/Edge/Chrome 窗口。
  - 弹出右上角提示：公司、HR、岗位、搜索词、消息摘要。
  - 点击搜索框、粘贴公司/HR 搜索词、按 Enter 搜索。
  - 可选点击首个搜索结果。
  - 每一步都会截图到 `.boss-vision-debug`，便于排查到底点了哪里。
  - 搜索过程会临时占用剪切板，结束后恢复原剪切板；如果统一收件箱里已有回复草稿，最终仍保留回复草稿，方便手动粘贴发送。
- `scripts/jd-proxy.mjs`：
  - `/crawler/boss/open-chat` 默认改为调用 PyAutoGUI 桌面辅助。
  - 新增 `/crawler/boss/desktop/check`，用于检查当前 Python 环境是否安装 `pyautogui`。
  - 保留旧 PowerShell 自动化兜底：设置环境变量 `BOSS_MANUAL_AUTOMATION=powershell` 可切回旧路线。
- `crawler/requirements.txt` 新增：
  - `pyautogui`
  - `Pillow`
- 前端提示优化：
  - 若缺少 PyAutoGUI，会明确提示执行 `python -m pip install -r crawler/requirements.txt`。
  - 成功时提示“已用 PyAutoGUI 搜索 xxx / 已点击首个会话”。

当前定位：

- 这是“前台可视化桌面辅助”，不是后台爬虫。
- 适合打开来源、搜索 HR/公司、复制/保留回复、辅助定位聊天窗口。
- 不适合高速批量采集 JD，也不保证在所有分辨率/DPI 下第一次就点准。
- 坐标可通过环境变量微调：
  - `BOSS_MANUAL_SEARCH_X/Y`
  - `BOSS_MANUAL_RESULT_X/Y`
  - `BOSS_MANUAL_SEARCH_OFFSET_X/Y`
  - `BOSS_MANUAL_RESULT_OFFSET_X/Y`

### 9.1 2026-07-01 HR 优先搜索与结果识别点击

用户进一步要求：不要只搜索公司，也不要盲点第一个结果；应优先搜索 HR 名称，然后在搜索结果中识别“HR 名称 + 公司”的那条会话并点击。

已完成：

- 搜索词优先级改为：
  1. 显式传入的 keyword
  2. HR 名称 `contactName`
  3. 公司名称
  4. 岗位名称
- 新增 `pywinauto` 作为 Windows UI Automation 识别层：
  - 搜索完成后读取前台浏览器窗口的可访问文本。
  - 只扫描 BOSS 左侧结果区域。
  - 按行聚合搜索结果文本。
  - 只有同一行/邻近区域同时包含 HR 名称和公司名称时才点击。
- 如果没有识别到 HR+公司匹配结果：
  - 默认不再点击第一个结果。
  - 会保存 `06_no_matched_result` 截图到 `.boss-vision-debug`。
  - 前端提示“未识别到同时包含 HR 和公司的结果，未自动点击”。
- 预留兜底开关：
  - 设置 `BOSS_MANUAL_CLICK_FIRST_FALLBACK=1` 才会恢复“识别失败后点击第一个结果”的旧行为。
- `/crawler/boss/desktop/check` 会同时检查 `pyautogui` 和 `pywinauto` 是否可用。

### 9.2 2026-07-01 修复岗位详情链接直跳被误判无效

用户反馈：点击“打开来源”时提示“BOSS链接无效，无法打开”，但统一收件箱里明明已经提取出了岗位详情链接。

根因：

- `/crawler/boss/open-user-url` 的校验函数 `isBossUserOpenableUrl` 错误调用了不存在的 `isSafeUrl()`。
- 该 ReferenceError 被 `catch` 吞掉后直接返回 `false`，导致所有 BOSS 岗位详情链接都被代理误判为无效。

已修复：

- `scripts/jd-proxy.mjs` 中改为调用已有的 `isAllowedTarget()`。
- `openManagedSourceUrl` 会先清洗/提取干净的 BOSS `job_detail` 链接，再传给 `/crawler/boss/open-user-url`。
- 即使消息正文里是 `岗位链接：https://www.zhipin.com/job_detail/xxx.html?...后面跟中文说明`，也会先截出干净 URL 再直跳。
- 新增测试覆盖：
  - 带中文尾巴的 BOSS 岗位详情链接能被识别。
  - `openManagedSourceUrl` 会走 `/crawler/boss/open-user-url`，不会误走聊天页搜索。

### 9.3 2026-07-01 去除 BOSS 旧无链接重复消息

用户给出实际案例：同一会话里出现两条几乎相同的 BOSS 消息，一条没有岗位链接，一条有 `岗位链接：https://www.zhipin.com/job_detail/...`。

根因：

- 旧版同步入库时，BOSS 消息正文里没有岗位详情链接。
- 新版同步加入岗位链接后，正文发生变化，消息 stable id 也随之变化。
- 因此同一条真实消息会以“无链接旧消息 + 有链接新消息”的形式重复显示。

已修复并二次收紧：

- BOSS 同步会保留历史消息，不再删除旧消息。
- BOSS 展示层增加语义去重：
  - 同一会话
  - 同公司
  - 同岗位
  - 同联系人
  - 同“最近消息”
  会视为同一条展示消息。
- 展示时优先显示：
  1. `sourceUrl` 是 BOSS `job_detail` 的消息
  2. 正文里包含 BOSS `job_detail` 的消息
  3. 普通聊天页来源消息
- 不再在应用启动或保存状态时把重复 BOSS 消息写回删除，避免误伤历史消息。
- 新增测试覆盖“凯读 / 王千帆 / 招聘HR”这类旧无链接消息与新带链接消息共存时，新带链接消息可导入，UI 再优先显示带链接版本。

### 9.4 2026-07-01 BOSS 同步主链路止血提速

用户反馈：同步消息非常慢，而且默认看不到 BOSS 直聘消息。结论是此前改动过度关注“打开来源 / JD 链接 / 桌面辅助”，没有优先稳住 BOSS 同步主链路。

已做快速修复：

- BOSS 同步改为“快读缓存”：
  - 只用 1.5 秒读取 `/crawler/boss/messages/status`。
  - 如果缓存已有消息，立即入库。
  - 如果缓存为空，不再阻塞等待长刷新，而是触发后台刷新后快速返回提示。
- BOSS 同步不再调用 AI 深度解析：
  - 避免短聊天消息被模型误判为无效。
  - 避免模型 API 响应慢拖住 BOSS 同步。
  - 邮箱和普通平台的 AI 深度解析仍保留。
- BOSS `sourceUrl` 保留岗位详情链接：
  - 如果 `event.sourceUrl` 是岗位详情链接，直接保留。
  - 如果 `event.sourceUrl` 是 BOSS 内部 `/wapi/` 接口，但消息正文里有 `岗位链接：https://www.zhipin.com/job_detail/...`，则从正文提取岗位详情链接作为消息和机会的 `sourceUrl`。
  - 只有完全没有岗位详情链接时，才回退到 `https://www.zhipin.com/web/geek/chat`。
- 新增测试覆盖：
  - BOSS 内置账号无需手动配置也会同步。
  - BOSS 正文里的岗位详情链接会被保留到 `message.sourceUrl` 和 `opportunity.sourceUrl`。
  - 旧无链接消息与新带链接消息共存时，不删除历史，只在 UI 优先显示带链接版本。

### 9.5 2026-07-01 BOSS 带岗位链接消息强制恢复

用户明确要求：先不要大回退，优先让“有岗位链接的 BOSS 直聘信息”回来。

已做最小止血：

- `scrapeBossWithPythonCrawler` 增加硬兜底：
  - 只要 BOSS 缓存 `events` 中存在 `job_detail` 链接，即使缓存状态 `ok=false`，也会强制归一化入库。
  - 即使普通消息质量过滤没有通过，只要 `event.sourceUrl` 或 `messageBody` 中有 `https://www.zhipin.com/job_detail/...`，也会生成 BOSS 收件箱消息。
- 入库时会确保正文包含 `岗位链接：...`：
  - 如果原正文没有岗位链接，但 `sourceUrl` 是岗位详情链接，会自动追加一行。
- 新增测试覆盖：
  - `ok=false` 但 `events` 中有岗位详情链接时，仍可恢复 BOSS 消息。
  - 恢复后的 `message.sourceUrl` 必须是岗位详情链接。

## 10. 当前状态一句话总结

项目本体测试和构建都通过；BOSS 登录态方案已经打通；后台消息缓存同步仍有接口触发不稳定风险；用户点击“打开来源/发送”时会优先打开岗位详情，没有岗位详情时再进入 BOSS 聊天页并默认使用 PyAutoGUI 前台辅助搜索 HR，再用 pywinauto 识别 HR+公司匹配结果后点击；邮箱、平台和 BOSS 缓存消息已接入模型 API 深度解析；统一收件箱已支持一键跳转简历智能体并自动填充 JD 草稿和岗位详情链接。
