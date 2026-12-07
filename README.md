# Mellow Reader

![访问量](https://count.getloli.com/get/@heimenkyou-mellow-reader?theme=moebooru)

AI 预处理沉浸式外语阅读器，支持**日语、英语、韩语**，提供 PC 与移动端（PWA）一致的温润纸张阅读体验。既可独立运行，也可作为插件挂载到 [Villula](https://github.com/heimenkyou/villula) 中使用。

## 为什么做这个工具

传统划词词典不看上下文且查词有延迟；直接让对话 AI 标注生词又会把括号解释塞满正文、打断阅读。  
Mellow 将「AI 语境分析」与「阅读排版」分离：**导入文章后由后台并发预处理，正文保持原汁原味的干净排版**，点击任意生词即可 0ms 弹出 AI 预先生成的释义、读音、声调核与原型。

## 界面预览

<p align="center">
  <img src="docs/screenshots/pdf-sync.jpg" width="840" alt="PDF 原书与 AI 解析正文左右对照、句级定位" />
</p>
<p align="center">
  <sub><b>PDF 原文对照</b>：左侧原书句级高亮定位，右侧英文短语标注与中文译文联动</sub>
</p>

<p align="center">
  <img src="docs/screenshots/reading-ja.jpg" width="580" alt="日语文章：假名注音与上下文查词卡片" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/reading-mobile.png" width="168" alt="移动端：两行顶栏与底部查词浮层" />
</p>
<p align="center">
  <sub><b>日语注音与 0ms 查词</b>（假名、声调核与原型） &nbsp;·&nbsp; <b>移动端适配</b>（手机网页与 Android APK 一致体验）</sub>
</p>

<details>
<summary>展开查看：英语划词查短语 & 首页产品展示</summary>
<br />
<p align="center">
  <img src="docs/screenshots/reading-en.jpg" width="415" alt="英语文章：短语划词与固定搭配标注" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/landing.jpg" width="415" alt="首页产品展示与登录" />
</p>
<p align="center">
  <sub><b>英语阅读</b>（无损划选短语查词） &nbsp;·&nbsp; <b>首页展示</b>（交互预览卡与极简登录）</sub>
</p>
</details>

## 核心特性

- **三语支持与混合降本注音**
  - **日语 (`ja`)**：`SudachiPy`（Mode C）词典级分词与 0 Token 本地假名注音 + AI 稀疏批注（`notes`），片假名外来语上方显示原词。
  - **英语 (`en`)**：按单词与短语保留空格切分，识别短语动词与固定搭配；常规单词由本地 `eng-to-ipa`（CMU 词典）0 Token 补全 IPA 音标，多音词/专有名词/短语由 AI 结合语境补充。
  - **韩语 (`ko`)**：识别纯正韩语汉字词并标注原生汉字（如 `친구 → 親舊`、`엽서 → 葉書`），外来语标注原词。
- **可控的异步解析流与 0 费用离线方案**
  - **三种导入方式**：剪贴板粘贴单篇、批量上传 `.txt / .md`（最多 50 篇草稿）、或上传 **`.pdf / .epub` 整本书**（按目录书签或自定义字数自动拆分为草稿章节，读到哪章再解析哪章）。
  - **12 并发跨段打包解析**：相邻短段落自动合并打包（每批最多 12 句 / 1100 字符），大幅减少请求次数与重复 Prompt Token；完成一批即增量渲染并锚定当前阅读位置，支持随时取消、单段重解析与全文重解析。
  - **网页 AI 离线解析（0 API 费用）**：支持一键导出整篇（或按 15/30 句分批）完整 Prompt，直接粘贴给 ChatGPT / DeepSeek / 通义千问 / Claude 网页版，再把返回的 JSON 粘回即可入库。
- **PDF 原文对照与沉浸式阅读**
  - **PDF 左右分栏双向联动**：导入 `.pdf / .epub` 时保留原文件与段落坐标，阅读时开启 `📄 对照` 即可左书右文对照阅读；点击右侧句子或朗读时左侧自动翻页高亮，点击左侧 PDF 段落也可反向跳转回右侧对应位置。
  - **侧边栏书籍折叠与时间线**：书籍章节收纳在可折叠分组（标题栏吸顶方便随时收起），普通文章按「今天 / 昨天 / 7 天内 / 30 天内 / 更早」分组，仅在真实查词/解析等学习交互时更新排序；支持关闭文章返回「近期阅读」首页。
- **沉浸式交互与语音朗读**
  - **统一句下操作栏**：PC 悬停/点击、移动端手指触碰或轻点即可在预留间距内无抖动展开「朗读 · ✨ 语法解析 · ↻ 重解析本段」。
  - **流式后端 TTS + 全文连读**：`edge-tts`（Edge 神经网络语音）流式合成 + 有道词典语音兜底 + 磁盘 MP3 缓存；支持全文连续朗读、当前句高亮、0.8x–1.5x 倍速、自动预加载与点击任意句跳转。
  - **无损划词与重查**：在已有 AI 短语内部或跨词划选查词时保留原短语注释（关联存入 `subs` / `lookups`）；支持单句查词重查与语法解析重查。
  - **注音/译文/生词本**：日语/韩语注音三态切换（全开 / 仅生词 / 关闭，自动剥离送假名），支持加入生词本、导出 CSV/Anki、标记「我已认识」全局消隐。
- **访问控制与成本透明**
  - 支持**账号密码登录**（`PBKDF2-SHA256` 哈希 + 30 天签名 `HttpOnly` Cookie）与**一键游客登录**，方便分享已导入文章给他人浏览。
  - 未登录首页提供产品交互预览卡片与核心功能展示，搭配点阵底纹与 [SVG 图标](static/icon.svg)。
  - 默认对接阿里百炼 OpenAI 兼容接口（`qwen3.7-flash`），实时统计单篇与全局 Token 及费用；支持在设置页自定义 5 套 AI 提示词模板，通过 `{{FORMAT}}` 占位符锁定 JSON 输出格式。
- **移动端适配与客户端**
  - **移动端响应式**：顶栏自动双行折行保证按钮可达；PDF 对照模式在手机端切换为可「收起 / 展开」的上下分栏。
  - **Android 客户端（`android/`）**：零第三方依赖原生 Java `WebView` 套壳（包名 `cn.luowb.mellow`），支持文件选择导入、导出下载与持久化 Cookie；开屏直达阅读页，长按桌面应用图标可通过快捷方式进入「服务器设置」。
  - **iOS PWA 引导**：在 iOS Safari 下自动提示「添加到主屏幕」，获得接近原生 App 的全屏阅读体验。

## 快速开始

### 1. 依赖要求

声明于 [`pyproject.toml`](pyproject.toml)：

- Python `>=3.11`
- `Flask>=3.1,<4`、`waitress>=3.0`（独立运行生产 WSGI 服务）
- `sudachipy>=0.6`、`sudachidict-core`（日语本地分词与假名注音）
- `edge-tts>=7.0`（Edge 神经网络语音合成）
- `eng-to-ipa>=0.0.2`（英语本地 CMU 词典音标）
- `pymupdf>=1.24`（PDF / EPUB 文本提取、目录拆章与原书页面渲染）

### 2. 方式 A：独立运行（无需 Villula）

使用 `uv` 或 `pip` 安装依赖后，直接运行 [`run.py`](run.py)：

```bash
uv run python run.py --host 127.0.0.1 --port 8000
```

可选参数：`--data-dir ./data`（指定 SQLite 数据库、日志与语音缓存目录）。

### 3. 方式 B：作为 Villula 插件运行

[Villula](https://github.com/heimenkyou/villula) 是一个把多个 Python 小服务合并到单进程运行的插件宿主。在它的配置文件（如 `config/host.toml` 或 `config/local.toml`）中添加插件条目：

```toml
[[plugins]]
path = "plugins/reader"
domains = ["reader.localhost"]
```

检查配置并启动宿主：

```bash
uv run villula check
uv run villula run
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

## 移动端与 Android APK 构建

[`android/`](android/) 是一个零第三方依赖的原生 Java `WebView` 工程（`applicationId` 为 `cn.luowb.mellow`，`minSdk 24` / `compileSdk 34`），默认直接加载已部署服务，不弹出繁琐的服务器配置向导；高阶用户如需切换私有部署地址，可长按桌面应用图标选择 **「服务器设置」**。

如需本地编译 Release APK（仅需 JDK 17 与 Android SDK 34，Gradle 版本由 Wrapper 固定为 8.7；也可直接用 Android Studio 打开 `android/` 目录）：

```bash
cd android
./gradlew assembleRelease
```

编译产物位于 `android/app/build/outputs/apk/release/app-release.apk`。Release 沿用 debug 签名，适合自用与内部分发；正式发布前请换成自有 keystore。

## 目录结构

```text
.
├── run.py               # 独立运行入口（无需 Villula 即可启动）
├── plugin.toml          # Villula 插件清单 (id = "reader", factory = "plugin:create_plugin")
├── pyproject.toml       # 项目与依赖声明
├── LICENSE              # AGPL-3.0 开源协议
├── plugin.py            # 生命周期管理、12 并发跨段批处理队列、7 天轮转日志
├── app.py               # Flask WSGI 路由、REST API、流式 /api/tts 与 PDF 页面渲染
├── book_import.py       # PDF / EPUB 文本提取、目录拆章、页面 JPEG 渲染与句级定位
├── db.py                # SQLite 持久化（文章、书籍分组、词库、熟词、设置、Token 统计）
├── llm.py               # 多语言切分、SudachiPy/IPA 集成、离线 Prompt 导出与费用计算
├── android/             # 零依赖原生 Android WebView 套壳工程 (cn.luowb.mellow)
└── static/
    ├── index.html       # 单页应用入口与登录展示页
    ├── style.css        # 纸张风格排版、点阵背景、PDF 分栏与移动端响应式样式
    ├── icon.svg         # 品牌矢量图标（favicon / PWA）
    ├── manifest.webmanifest
    └── js/              # 零构建原生 ES Modules
        ├── main.js      # 认证鉴权与全局初始化
        ├── state.js     # 全局状态、API 封装与通用工具
        ├── sidebar.js   # 时间线列表、书籍吸顶折叠分组与近期阅读首页
        ├── reader.js    # 增量段落渲染、视口锚定、词块交互与划词查词
        ├── pdf_sync.js  # PDF 分栏对照、高亮叠加与双向跳转
        ├── tts.js       # 后端流式朗读与全文连续播放队列
        ├── sheets.js    # 查词/短语/语法解析底部浮层
        └── modals.js    # 导入、批量/书籍预览、离线 AI、生词本与设置弹窗
```

## 开源协议

本项目基于 [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE) 开源。
