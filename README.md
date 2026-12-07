# Yomu Reader

AI 预处理沉浸式外语阅读器，支持**日语、英语、韩语**，提供 PC 与移动端（PWA）一致的干净阅读体验。既可独立运行，也可作为插件挂载到 [MiniHost](https://github.com/heimenkyou/minihost) 中使用。

## 为什么做这个工具

传统划词词典不看上下文且查词有延迟；直接让对话 AI 标注生词又会把括号解释塞满正文、打断阅读。  
Yomu 将「AI 语境分析」与「阅读排版」分离：**导入文章后由后台并发预处理，正文保持原汁原味的干净排版**，点击任意生词即可 0ms 弹出 AI 预先生成的释义、读音、声调核与原型。

## 核心特性

- **三语支持与混合降本注音**
  - **日语 (`ja`)**：`SudachiPy`（Mode C）词典级分词与 0 Token 本地假名注音 + AI 稀疏批注（`notes`），片假名外来语上方显示原词。
  - **英语 (`en`)**：按单词与短语保留空格切分，识别短语动词与固定搭配；常规单词由本地 `eng-to-ipa`（CMU 词典）0 Token 补全 IPA 音标，多音词/专有名词/短语由 AI 结合语境补充。
  - **韩语 (`ko`)**：识别纯正韩语汉字词并标注原生汉字（如 `친구 → 親舊`、`엽서 → 葉書`），外来语标注原词。
- **可控的异步解析流**
  - 极简「粘贴即导入」：支持剪贴板一键粘贴、自动识别语种，支持「开始解析并阅读」或「仅保存草稿」。
  - 每 5 句并发批处理，完成一批即入库显示一批；支持**随时取消**、**单段重新解析**、**重新解析全文**（按最新断句规则重切），以及查看/复制文章原文。
- **沉浸式交互与语音朗读**
  - **统一句下操作栏**：PC 悬停/点击、移动端手指触碰或轻点即可在预留间距内无抖动展开「朗读 · ✨ 语法解析 · ↻ 重解析本段」。
  - **流式后端 TTS + 全文连读**：`edge-tts`（Edge 神经网络语音）流式合成 + 有道词典语音兜底 + 磁盘 MP3 缓存；支持全文连续朗读、当前句高亮、0.8x–1.5x 倍速、自动预加载与点击任意句跳转。
  - **无损划词与重查**：在已有 AI 短语内部或跨词划选查词时保留原短语注释（关联存入 `subs` / `lookups`）；支持单句查词重查与语法解析重查。
  - **注音/译文/生词本**：日语/韩语注音三态切换（全开 / 仅生词 / 关闭，自动剥离送假名），支持加入生词本、导出 CSV/Anki、标记「我已认识」全局消隐。
- **访问控制与成本透明**
  - 支持**账号密码登录**（`PBKDF2-SHA256` 哈希 + 30 天签名 `HttpOnly` Cookie）与**一键游客登录**，方便分享已导入文章给他人浏览。
  - 默认对接阿里百炼 OpenAI 兼容接口（`qwen3.7-flash`），实时统计单篇与全局 Token 及费用；支持在设置页自定义 5 套 AI 提示词模板，通过 `{{FORMAT}}` 占位符锁定 JSON 输出格式。

## 快速开始

### 1. 依赖要求

声明于 [`pyproject.toml`](pyproject.toml)：

- Python `>=3.11`
- `Flask>=3.1,<4`
- `sudachipy>=0.6`、`sudachidict-core`（日语本地分词与假名注音）
- `edge-tts>=7.0`（Edge 神经网络语音合成）
- `eng-to-ipa>=0.0.2`（英语本地 CMU 词典音标）

### 2. 方式 A：独立运行（无需 MiniHost）

使用 `uv` 或 `pip` 安装依赖后，直接运行 [`run.py`](run.py)：

```bash
uv run python run.py --host 127.0.0.1 --port 8000
```

可选参数：`--data-dir ./data`（指定 SQLite 数据库、日志与语音缓存目录）。

### 3. 方式 B：作为 MiniHost 插件运行

在 MiniHost 配置文件（如 `config/host.toml` 或 `config/local.toml`）中添加插件条目：

```toml
[[plugins]]
path = "plugins/reader"
domains = ["reader.localhost"]
```

检查配置并启动宿主：

```bash
uv run minihost check
uv run minihost run
```

### 4. 首次使用

1. 打开页面（如 `http://127.0.0.1:8000/` 或 `http://reader.localhost:8000/`），创建管理员账号或点击「游客登录」。
2. 打开右上角（移动端在左侧抽屉底部）**设置**，填入你的 OpenAI 兼容 `API Key`（默认地址为 `https://dashscope.aliyuncs.com/compatible-mode/v1`，默认模型为 `qwen3.7-flash`）。
3. 点击 **「+ 导入」** 粘贴外语文章，点击 **「开始解析并阅读」** 即可。

## 环境变量（可选默认值）

首次初始化数据库时，[`db.py`](db.py) 会读取以下环境变量作为初始默认值（也可直接在网页设置中修改）：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `READER_API_BASE` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | OpenAI 兼容接口地址 |
| `READER_API_KEY` | `""` | AI 接口密钥 |
| `READER_MODEL` | `qwen3.7-flash` | 默认模型名称 |
| `READER_ACCESS_CODE` | `""` | 预设管理员密码 |

## 目录结构

```text
.
├── run.py               # 独立运行入口（无需 MiniHost 即可启动）
├── plugin.toml          # MiniHost 插件清单 (id = "reader", factory = "plugin:create_plugin")
├── pyproject.toml       # 项目与依赖声明
├── plugin.py            # 生命周期管理、并发任务队列、7 天轮转文件日志
├── app.py               # Flask WSGI 路由、REST API 与流式 /api/tts
├── db.py                # SQLite 持久化（文章、词库、熟词、设置、Token 统计）
├── llm.py               # 多语言切分、SudachiPy/IPA 集成、提示词模板与费用计算
└── static/
    ├── index.html       # 单页应用入口
    ├── style.css        # 纸张风格排版与移动端响应式样式
    ├── app.js           # 交互逻辑、全文朗读、划词查词、Toast/Confirm 组件
    └── manifest.webmanifest
```
