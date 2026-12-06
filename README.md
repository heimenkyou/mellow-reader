# Yomu Reader (MiniHost 插件)

AI 预处理沉浸式外语阅读器，支持**日语、英语、韩语**，提供 PC 与移动端（PWA）一致的干净阅读体验。

## 为什么做这个工具

传统划词词典不看上下文且查词有延迟；直接让对话 AI 标注生词又会把括号解释塞满正文、打断阅读。  
Yomu 将「AI 语境分析」与「阅读排版」分离：**导入文章后由后台并发预处理，正文保持原汁原味的干净排版**，点击任意词元即可 0ms 弹出 AI 预先生成的释义、读音、声调核与原型。

## 核心特性

- **三语支持与精准标注**
  - **日语 (`ja`)**：`SudachiPy`（Mode C）词典级分词与假名注音 + AI 稀疏批注（`notes`），消除纯假名误标与单字拆碎；片假名外来语上方显示原词。
  - **英语 (`en`)**：按单词与短语保留空格切分，识别短语动词（如 `turn it down`）、固定搭配与 IPA 音标。
  - **韩语 (`ko`)**：识别纯正韩语汉字词并标注原生汉字（如 `친구 → 親舊`、`엽서 → 葉書`），外来语标注原词。
- **可控的异步解析流**
  - 导入草稿与解析分离，支持针对单篇修改标注要求（`criteria`）。
  - 每 5 句并发批处理，完成一批即入库显示一批；支持**随时取消**、**单段重新解析**、**重新解析全文**。
- **交互式阅读与兜底**
  - **注音三态切换**：全开 / 仅生词 / 关闭（自动剥离日语送假名）。
  - **整句翻译开关**与**整句语法拆解**（高亮原句片段联动定位，已解析句子标为 `语法 ✓`）。
  - **划词查词兜底**：框选任意片段即时查询并持久化写回文章。
  - **生词本与熟词过滤**：支持加入生词本、导出 CSV/Anki、标记「我已认识」全局消隐。
- **个人隐私与成本透明**
  - 访问口令保护（`PBKDF2-SHA256` 哈希 + 30 天签名 `HttpOnly` Cookie）。
  - 默认对接阿里百炼 OpenAI 兼容接口（`qwen3.7-flash`），实时统计单篇与全局 Token 及费用。
  - 支持在设置页自定义 5 套 AI 提示词模板，通过 `{{FORMAT}}` 占位符锁定 JSON 输出格式。

## 快速开始

### 1. 依赖要求

插件声明于 [`pyproject.toml`](pyproject.toml)：

- Python `>=3.11`
- `Flask>=3.1,<4`
- `sudachipy>=0.6`、`sudachidict-core`（用于日语本地分词与假名注音）

### 2. 在 MiniHost 中启用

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

### 3. 首次使用

1. 打开绑定的域名（如 `http://reader.localhost:8000/`），设置访问口令（至少 4 位）。
2. 打开右上角（移动端在左侧抽屉底部）**设置**，填入你的 OpenAI 兼容 `API Key`（默认地址为 `https://dashscope.aliyuncs.com/compatible-mode/v1`，默认模型为 `qwen3.7-flash`）。
3. 点击 **「+ 导入」** 粘贴外语文章，确认语言后点击 **「开始 AI 解析」**。

## 环境变量（可选默认值）

首次初始化数据库时，[`db.py`](db.py) 会读取以下环境变量作为初始默认值（也可直接在网页设置中修改）：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `READER_API_BASE` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | OpenAI 兼容接口地址 |
| `READER_API_KEY` | `""` | AI 接口密钥 |
| `READER_MODEL` | `qwen3.7-flash` | 默认模型名称 |
| `READER_ACCESS_CODE` | `""` | 预设访问口令 |

## 目录结构

```text
plugins/reader/
├── plugin.toml          # MiniHost 插件清单 (id = "reader", factory = "plugin:create_plugin")
├── pyproject.toml       # 插件依赖声明
├── plugin.py            # 生命周期管理、并发任务队列、7 天轮转文件日志
├── app.py               # Flask WSGI 路由与 REST API
├── db.py                # SQLite 持久化（文章、词库、熟词、设置、Token 统计）
├── llm.py               # 多语言切分、SudachiPy 集成、提示词模板与费用计算
└── static/
    ├── index.html       # 单页应用入口
    ├── style.css        # 纸张风格排版与移动端响应式样式
    ├── app.js           # 交互逻辑、划词查词、Toast/Confirm 组件
    └── manifest.webmanifest
```
