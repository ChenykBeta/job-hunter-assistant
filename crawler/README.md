# BOSS 直聘 Python 爬虫采集器

该目录是独立爬虫模块，和主应用解耦：

- Python 只负责采集 BOSS 直聘当前登录态可见消息/职位相关信息。
- 输出标准 JSON 到 stdout。
- Node 代理 `/crawler/boss` 调用 Python，并把结果转成统一收件箱数据。
- 不直接写入应用状态，不自动投递，不自动发送消息，不绕过验证码。

## Conda 环境

建议环境名：`jobhub_crawler`

```bat
conda create -y -n jobhub_crawler python=3.10
conda activate jobhub_crawler
python -m pip install --upgrade pip setuptools wheel -i https://pypi.tuna.tsinghua.edu.cn/simple
python -m pip install -r crawler\requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
```

如果要安装 Playwright 自带 Chromium：

```bat
set PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
python -m playwright install chromium
```

如果 Chromium 下载失败，可以先用本机 Edge：爬虫默认 `--channel msedge`。

## 环境检查

启动项目代理后访问：

```text
http://127.0.0.1:8787/crawler/boss/check
```

或命令行：

```bat
conda run -n jobhub_crawler python -c "from playwright.sync_api import sync_playwright; import bs4, lxml, pydantic; print('all ok')"
```

## 手动运行爬虫

```bat
conda run -n jobhub_crawler python crawler\boss_crawler.py --profile .jd-browser-profile --url https://www.zhipin.com/web/geek/chat --timeout 45 --max-events 30 --channel msedge
```

职位搜索列表采集（低频，只读取当前页面可见职位数据）：

```bat
conda run -n jobhub_crawler python crawler\boss_crawler.py --profile .boss-crawler-profile --search-jobs --keyword 大模型开发实习生 --pages 1 --max-events 60 --channel msedge
```

启动项目代理后也可以访问：

```text
http://[IP]:8787/crawler/boss/jobs?keyword=大模型开发实习生&pages=1&maxEvents=60
```

成功时 stdout 最后一行会输出 JSON：

```json
{
  "schemaVersion": 1,
  "crawlerId": "boss_python_playwright",
  "ok": true,
  "events": []
}
```

## 采集策略

1. 打开 BOSS 聊天页。
2. 监听页面响应里的 BOSS API JSON。
3. 从 API 字段中抽取：`brandName/companyName/jobName/bossName/message/content` 等。
4. 如果 API 没有有效结果，读取 DOM 文本兜底。
5. 输出 `RecruitingEvent[]`，由主应用继续做 AI 纠偏、归一化和统一信源聚合。
