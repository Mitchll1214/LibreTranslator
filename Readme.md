# Mitchll LibreTranslator

<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Mitchll LibreTranslator——零 API key 的免费在线翻译，部署即用，无需任何密钥">
</p>

**零 API key 的免费在线翻译**。部署到 Cloudflare Pages 即可使用，默认后端为 bilibili Index-Translate 免费公开 API，无需注册、无需任何密钥。

## 功能

- **40+ 语言互译**，自动检测源语言
- **流式翻译**：译文逐字上屏，长文按段落切块并保持结构
- **实时翻译**：输入防抖 700ms 自动翻译，或 Ctrl+Enter 手动翻译
- **点词释义**：光标停在单词上即可查看单译（结果走缓存，不重复消耗配额）
- **语音朗读**、**一键复制**、**翻译历史**（localStorage 保留最近 50 条）
- **明暗主题**自适应系统
- **可选访问密码**：页面级 + 接口级双重防护
- **多语言 UI**：中文 / English / Deutsch

## 工作原理

```
浏览器 (你的站点 /)
   │  只请求本站 /api/translate（SSE 流式），永不接触上游地址
   ▼
CF Pages Function (functions/api/translate.js)
   │  prompt 构造 + 长文切块 + 结果缓存 + 引擎降级
   ▼
bilibili Index-Translate (/v1/chat/completions)
   └─ 失败时 → Google gtx 免费端点 → 自定义 DeepLX 端点链
```

- **无需 API key**：Index-Translate 与 Google gtx 均为公开免费端点
- **接口不暴露**：前端只调用同域 `/api/translate`，上游细节对浏览器完全隐藏
- **多引擎降级**：主引擎失败/限流时自动切换，全部失败才报错

## 接口用法

### 请求

```http
POST /api/translate
Content-Type: application/json
X-Auth-Password: <配置了 DEEPLX_ACCESS_PASSWORD 时必填>

{
  "text": "Hello world",
  "source_lang": "AUTO",
  "target_lang": "ZH",
  "stream": false
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `text` | ✅ | 待翻译文本，上限 60000 字符 |
| `source_lang` | ❌ | 默认 `AUTO`，取值见下方语言代码 |
| `target_lang` | ❌ | 默认 `ZH` |
| `model` | ❌ | `index-mt-2b` / `index-mt-9b` / `index-mt-35b`，默认 `index-mt-9b` |
| `stream` | ❌ | `true` 返回 SSE 流 |
| `engine` | ❌ | `index` / `google` / `custom`，覆盖服务端默认 |
| `glossary` | ❌ | 术语表，`"碳纤维:carbon fiber, 抗裂缝:crack resistance"` |
| `instruction` | ❌ | 附加约束，注入 prompt |
| `no_cache` | ❌ | `true` 跳过结果缓存 |

### 非流式响应

```json
{
  "code": 200,
  "data": "你好，世界",
  "detected_language": "EN",
  "engine": "index",
  "model": "Index-Translate-9B",
  "cached": false,
  "elapsed_ms": 412,
  "chunks": 1,
  "usage": { "prompt_tokens": 41, "completion_tokens": 11, "total_tokens": 52 }
}
```

### 流式响应（`stream: true`）

```
data: {"type":"start","chunks":1,"model":"Index-Translate-9B"}

data: {"delta":"你好"}

data: {"delta":"，世界"}

data: {"done":true,"data":"你好，世界","engine":"index","elapsed_ms":412,"chunks":1}
```

出错时推 `data: {"error":"..."}` 并结束。

### 错误码

| code | 含义 |
| --- | --- |
| `400` | 请求体非法 / 缺 `text` |
| `401` | 访问口令错误 |
| `413` | 文本超过 60000 字符 |
| `502` | 所有引擎均失败 |

502 的 `message` 会**逐个列出每个引擎的失败原因**，例如：

```
所有翻译引擎均失败 → index: Index-Translate-9B: Index-Translate HTTP 503: ...
| Index-Translate-2B: Index-Translate HTTP 503: ... | google: Google 免费端点限流（429）
```

这样一眼就能看出是主引擎挂了、还是只有兜底引擎被限流。

## 排查故障：/api/health

翻译报错时**先打这个端点**，别靠猜：

```bash
curl https://你的域名/api/health
```

```json
{
  "code": 200,
  "ok": true,
  "deep": false,
  "engines": [
    { "name": "index",  "ok": true,  "ms": 320, "models": 10, "model": "Index-Translate-9B", "available": true },
    { "name": "google", "ok": false, "ms": 88,  "status": 429, "error": "Google 免费端点限流（429）— 该出口 IP 请求过多" }
  ],
  "config": { "engine": "index", "model": "Index-Translate-9B", "chunk_chars": 2800, "timeout_ms": 30000, "cache_ttl": 600, "google_enabled": true, "fallback_urls": 0, "password_required": false }
}
```

- **浅探测**（默认）：Index 只拉 `/v1/models`，不消耗推理配额
- **深探测**：`/api/health?deep=1` 会真的翻译一句，验证端到端可用（配了口令时需带 `X-Auth-Password`）

判读方式：

| 现象 | 结论 |
| --- | --- |
| `index.ok=false` 且 `google.ok=false` | 两条链路都断了，`engines[].error` 里是真实原因 |
| `index.ok=true` 但翻译失败 | 问题在 prompt/参数/超时，看 `/api/translate` 返回的 `message` |
| 只有 `google.ok=false`（429） | 兜底被限流，但主引擎正常，不影响使用 |

> **关于 Google 429**：`translate.googleapis.com` 按**出口 IP** 限流。Cloudflare Pages Functions 的所有请求共享少量出口 IP，所以 429 很常见，它只应作为兜底而**不应作为主引擎**。默认配置用 Index-Translate 正是为此。


## 实现要点

这几条是照着 Index-Translate 官方调用方式对齐后定下来的，改动前请留意：

1. **走 `/v1/chat/completions`，不走 `/translate_stream`**
   前者能控制 prompt、`max_tokens` 与 SSE 分块；后者只接受 `{text, source_lang, target_lang}`，
   且对不认识的语种会静默回退到中文（实测 `target_lang=xx` 仍返回中文译文）。

2. **必须带 `chat_template_kwargs.enable_thinking = false`**
   否则模型把 CoT 思考文本一起吐出来，译文被思考内容挤掉。

3. **`temperature` 固定 0.0**
   贪心解码，同一文本译文稳定，缓存才有意义。

4. **prompt 用中文写**
   `请将以下{源语}文本翻译为{目标语}，直接输出翻译结果，不要进行任何解释。`
   与官方 `inference/llm/call_api.py::build_prompt` 保持一致。

5. **单请求输入上限约 2 万字符**（超出上游返回 400）
   因此长文按段落 → 句子切块（默认 2800 字符/块，并发 3），译完按原结构拼回；
   中文/日文/韩文目标不加连接空格，其余语言加空格。

6. **上下文 32768 token、单次输出上限 4096 token**
   块大小留足余量，避免译文被截断。

7. **流式降级有防重复保护**
   一旦某块已经推了部分 delta，就不再换引擎重试，否则同一段文字会重复上屏。

8. **SSE 解析归一化 CRLF**
   反代（nginx / Cloudflare）可能把 `\n` 改写成 `\r\n`，不归一化会解析不到事件。

9. **失败要列出全部引擎的原因**
   早期实现只保留最后一个引擎的错误，导致 Index 挂了 + Google 429 时，
   前端只看到「Google 429」，把真正的根因盖掉了。现在逐条上报。

10. **Index 内部再做一层模型降级**
    9B / 35B 高峰期可能过载，失败后自动换 2B 重试。译文质量略降但请求不失败，
    返回体的 `model` 字段如实反映实际使用的模型。

11. **流式零输出时可安全退回非流式**
    若 SSE 一个字都没推出去就失败（中间层缓冲/截断），改发一次非流式请求，
    前端只是少了逐字动画；若已经推了部分内容，则绝不重试，避免重复上屏。

12. **UA 与官方客户端一致**
    `Index-Translate-Client/1.0`。陌生 UA 可能被上游拒绝或降级。

## 快速开始

### 1. 部署到 Cloudflare Pages

1. Fork / 推送本仓库到 GitHub
2. 登录 [Cloudflare](https://www.cloudflare.com/) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**，选择本仓库
3. 构建设置：
   - **Framework preset**: Create React App
   - **Build command**: `npm run build`
   - **Build directory**: `build`

   > 注：`npm run build` 已在 package.json 中配置 `NODE_OPTIONS=--openssl-legacy-provider`，适配旧版依赖链在现代 Node 下构建；如遇 Node 版本问题可安装 Node 16/18 后重试。
4. **Save and Deploy** —— `functions/` 目录会被自动识别为 Pages Functions

> 无需配置任何环境变量即可使用默认的 Index-Translate 免费翻译。

### 2. 本地开发

```bash
npm install
npm start
```

翻译请求同样走 `/api/translate` 代理。本地开发可运行 `wrangler pages dev`。

### 3. 测试

```bash
npm test          # 全部
npm run test:api      # 代理链路（mock 上游，不联网）
npm run test:stream   # 前端 SSE 解析
npm run test:health   # 健康检查端点
```

测试全部离线运行，不依赖任何第三方包，也不需要真实上游。

## 环境变量（可选）

> ⚠️ **绝不要用 `REACT_APP_` 前缀存放 API key 或密码**——`REACT_APP_` 前缀的变量会被 CRA 内联进前端 JS bundle，任何访客都能在浏览器源码里看到。必须使用下面的非 `REACT_APP_` 名称，它们只存在于服务端。

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `TRANSLATE_ENGINE` | `index` | 主引擎：`index` / `google` / `custom` |
| `INDEX_API_BASE` | `https://index-translate.bilibili.com` | 上游基址 |
| `INDEX_MODEL` | `Index-Translate-9B` | 默认模型，`index-mt-*` 别名亦可 |
| `INDEX_API_TOKEN` | — | 预留：上游若改为需要 Bearer 时填写 |
| `GOOGLE_ENABLED` | `true` | 设为 `false` 关闭 gtx 降级 |
| `TRANSLATE_FALLBACK_URLS` | — | 逗号分隔的 DeepLX 兼容回退端点 |
| `DEEPLX_API_URL` | — | 自定义主端点（配置后等价 `TRANSLATE_ENGINE=custom`） |
| `DEEPLX_API_TOKEN` | — | 自定义端点 token |
| `DEEPLX_ACCESS_PASSWORD` | — | 防滥用访问口令（推荐开启） |
| `TRANSLATE_CACHE_TTL` | `600` | 结果缓存秒数，`0` 关闭 |
| `TRANSLATE_CACHE_MAX` | `256` | 缓存条目上限 |
| `TRANSLATE_CHUNK_CHARS` | `2800` | 长文切块大小 |
| `TRANSLATE_TIMEOUT_MS` | `30000` | 单次上游超时 |
| `TRANSLATE_ALLOW_ORIGIN` | `*` | CORS 允许来源 |
| `REACT_APP_PASSWORD` | — | 页面访问口令（可选，会被内联进前端，仅作弱保护） |

**推荐配置**：`TRANSLATE_ENGINE` 留空（用默认 Index-Translate），同时配置 `DEEPLX_ACCESS_PASSWORD` 与 `REACT_APP_PASSWORD` 为同一个强口令。这样访问者需先通过页面口令门禁，即使 `/api/translate` 被发现，没有口令也无法刷接口。

## 语言代码

前端语言代码（`ZH` / `ZH-HANS` / `ZH-HANT` / `EN-GB` …）在代理内统一映射到各引擎的原生代码：
Index-Translate 用 `zh` / `en` 这类短码，Google 用 `zh-CN` / `en-GB`，中文语种名（`中文` / `繁体中文`）直接进 prompt。
检测到的源语言会回显到输入框头部。

## 许可证

本仓库尚未声明许可证。如需使用、修改或分发，请先联系作者确认授权。
