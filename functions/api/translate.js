/**
 * Cloudflare Pages Function — /api/translate
 *
 * 同域翻译代理。默认后端为 bilibili Index-Translate 免费公开 API
 * （OpenAI 兼容 /v1/chat/completions，SSE 流式），失败时自动降级到
 * Google gtx 免费端点，再降级到自定义 DeepLX 兼容端点链。
 *
 * ── 与 Index-Translate 官方调用方式对齐的要点（实测得出） ──────────────
 *  1. 走 /v1/chat/completions，而不是 /translate_stream。
 *     前者可直接控制 prompt、max_tokens 与 SSE 分块，后者只接受
 *     {text, source_lang, target_lang} 且对未知语种静默回退到中文。
 *  2. 必须携带 chat_template_kwargs.enable_thinking = false。
 *     否则模型输出 CoT 思考文本，译文被思考内容挤掉。
 *  3. temperature 固定 0.0（贪心解码），保证同一文本译文稳定、可缓存。
 *  4. prompt 用中文写："请将以下{源语}文本翻译为{目标语}，直接输出翻译结果，
 *     不要进行任何解释。" 与官方 inference/llm/call_api.py::build_prompt 一致。
 *  5. 单请求输入实测上限约 2 万字符（超过返回 400），因此长文按句子边界
 *     切块、限并发翻译后再按段落还原。
 *  6. 上下文 32768 token / 单次输出上限 4096 token，块大小 2800 字符留足余量。
 *
 * ── 接口契约 ────────────────────────────────────────────────────────
 *  请求 POST /api/translate
 *    {
 *      text: string,                 // 必填
 *      source_lang?: 'AUTO'|'ZH'|…,  // 默认 AUTO
 *      target_lang?: 'ZH'|'EN'|…,    // 默认 ZH
 *      model?: 'index-mt-2b'|'index-mt-9b'|'index-mt-35b'|'auto',
 *      engine?: 'index'|'google'|'custom',
 *      stream?: boolean,             // true → text/event-stream
 *      glossary?: string,            // '碳纤维:carbon fiber, 抗裂缝:crack resistance'
 *      instruction?: string,         // 附加约束，注入 prompt
 *      no_cache?: boolean
 *    }
 *
 *  非流式响应 200
 *    { code: 200, data, detected_language, engine, model,
 *      cached, elapsed_ms, chunks, usage }
 *
 *  流式响应 200（text/event-stream）
 *    data: {"delta":"译文片段"}
 *    …
 *    data: {"done":true,"data":"全文","engine":…,"elapsed_ms":…}
 *
 *  错误
 *    { code: 400|401|413|429|502|504, message }
 *
 * ── 环境变量（CF Pages → Settings → Environment variables） ──────────
 *   TRANSLATE_ENGINE          主引擎：index（默认）/ google / custom
 *   INDEX_API_BASE            默认 https://index-translate.bilibili.com
 *   INDEX_MODEL               默认 Index-Translate-9B（index-mt-9b 亦可）
 *   INDEX_API_TOKEN           预留：上游若改为需要 Bearer 时填写
 *   GOOGLE_ENABLED            默认 true，设为 false 关闭 gtx 降级
 *   TRANSLATE_FALLBACK_URLS   逗号分隔的 DeepLX 兼容回退端点
 *   DEEPLX_API_URL            自定义主端点（配置后等价 TRANSLATE_ENGINE=custom）
 *   DEEPLX_API_TOKEN          自定义端点 token
 *   DEEPLX_ACCESS_PASSWORD    前端访问口令（X-Auth-Password）
 *   TRANSLATE_CACHE_TTL       缓存秒数，默认 600，0 关闭
 *   TRANSLATE_ALLOW_ORIGIN    CORS 允许来源，默认 *
 */

/* ════════════════════════════ 常量与配置 ════════════════════════════ */

const DEFAULTS = {
    INDEX_BASE: 'https://index-translate.bilibili.com',
    INDEX_MODEL: 'Index-Translate-9B',
    GOOGLE: 'https://translate.googleapis.com/translate_a/single',
    TIMEOUT_MS: 30000,
    CHUNK_CHARS: 2800,
    CHUNK_CONCURRENCY: 3,
    MAX_INPUT_CHARS: 60000,
    CACHE_TTL_MS: 600000,
    CACHE_MAX: 256,
};

const MODEL_ALIASES = {
    auto: 'Index-Translate-9B',
    'index-mt-2b': 'Index-Translate-2B',
    'index-mt-9b': 'Index-Translate-9B',
    'index-mt-35b': 'Index-Translate-35B-A3B',
    'index-translate-2b': 'Index-Translate-2B',
    'index-translate-9b': 'Index-Translate-9B',
    'index-translate-35b-a3b': 'Index-Translate-35B-A3B',
};

/**
 * 应用语言代码 → { idx: Index 语种码, g: Google 语种码, name: 中文名 }
 * name 直接进 prompt，是翻译质量的关键；idx/g 仅用于各自后端的原生字段。
 */
const LANGS = {
    AUTO: { idx: 'auto', g: 'auto', name: '' },
    ZH: { idx: 'zh', g: 'zh-CN', name: '中文' },
    'ZH-HANS': { idx: 'zh', g: 'zh-CN', name: '简体中文' },
    'ZH-HANT': { idx: 'zh', g: 'zh-TW', name: '繁体中文' },
    EN: { idx: 'en', g: 'en', name: '英语' },
    'EN-GB': { idx: 'en', g: 'en-GB', name: '英式英语' },
    'EN-US': { idx: 'en', g: 'en', name: '美式英语' },
    AR: { idx: 'ar', g: 'ar', name: '阿拉伯语' },
    BG: { idx: 'bul_Cyrl', g: 'bg', name: '保加利亚语' },
    CS: { idx: 'ces_Latn', g: 'cs', name: '捷克语' },
    DA: { idx: 'dan_Latn', g: 'da', name: '丹麦语' },
    DE: { idx: 'de', g: 'de', name: '德语' },
    EL: { idx: 'ell_Grek', g: 'el', name: '希腊语' },
    ES: { idx: 'es', g: 'es', name: '西班牙语' },
    ET: { idx: 'ekk_Latn', g: 'et', name: '爱沙尼亚语' },
    FI: { idx: 'fin_Latn', g: 'fi', name: '芬兰语' },
    FR: { idx: 'fr', g: 'fr', name: '法语' },
    HU: { idx: 'hun_Latn', g: 'hu', name: '匈牙利语' },
    ID: { idx: 'id', g: 'id', name: '印尼语' },
    IT: { idx: 'it', g: 'it', name: '意大利语' },
    JA: { idx: 'ja', g: 'ja', name: '日语' },
    KO: { idx: 'ko', g: 'ko', name: '韩语' },
    LT: { idx: 'lit_Latn', g: 'lt', name: '立陶宛语' },
    LV: { idx: 'lvs_Latn', g: 'lv', name: '拉脱维亚语' },
    NB: { idx: 'nob_Latn', g: 'nb', name: '书面挪威语' },
    NL: { idx: 'nl', g: 'nl', name: '荷兰语' },
    PL: { idx: 'pl', g: 'pl', name: '波兰语' },
    PT: { idx: 'pt', g: 'pt', name: '葡萄牙语' },
    'PT-BR': { idx: 'pt', g: 'pt-BR', name: '巴西葡萄牙语' },
    'PT-PT': { idx: 'pt', g: 'pt-PT', name: '欧洲葡萄牙语' },
    RO: { idx: 'ro', g: 'ro', name: '罗马尼亚语' },
    RU: { idx: 'ru', g: 'ru', name: '俄语' },
    SK: { idx: 'slk_Latn', g: 'sk', name: '斯洛伐克语' },
    SL: { idx: 'slv_Latn', g: 'sl', name: '斯洛文尼亚语' },
    SV: { idx: 'sv', g: 'sv', name: '瑞典语' },
    TR: { idx: 'tr', g: 'tr', name: '土耳其语' },
    UK: { idx: 'ukr_Cyrl', g: 'uk', name: '乌克兰语' },
    HI: { idx: 'hi', g: 'hi', name: '印地语' },
    VI: { idx: 'vi', g: 'vi', name: '越南语' },
    TH: { idx: 'th', g: 'th', name: '泰语' },
    MS: { idx: 'ms', g: 'ms', name: '马来语' },
    FIL: { idx: 'fil', g: 'tl', name: '菲律宾语' },
};

/** Google 回显语种码 → 应用代码（仅用于检测回显） */
const FROM_GOOGLE = {
    'zh-CN': 'ZH', 'zh-TW': 'ZH-HANT', zh: 'ZH',
    'en-GB': 'EN-GB', en: 'EN', 'en-US': 'EN-US',
    'pt-BR': 'PT-BR', 'pt-PT': 'PT-PT', pt: 'PT',
    no: 'NB', nb: 'NB', iw: 'HE', tl: 'FIL', jv: 'JV',
};

/** 目标语为这些语言时，句块拼接不加空格 */
const NO_SPACE_TARGETS = new Set(['ZH', 'ZH-HANS', 'ZH-HANT', 'JA', 'KO']);

/* ════════════════════════════ 小工具 ════════════════════════════ */

function resolveLang(code, fallback) {
    if (!code) return LANGS[fallback];
    const key = String(code).trim().toUpperCase().replace(/_/g, '-');
    return LANGS[key] || LANGS[fallback];
}

function resolveModel(input, env) {
    const raw = String(input || env.INDEX_MODEL || DEFAULTS.INDEX_MODEL).trim();
    return MODEL_ALIASES[raw.toLowerCase()] || raw;
}

/** 目标语是否为空格分词语言 */
function joiner(tgtCode) {
    return NO_SPACE_TARGETS.has(String(tgtCode).toUpperCase()) ? '' : ' ';
}

function baseHeaders(env) {
    return {
        'Access-Control-Allow-Origin': env.TRANSLATE_ALLOW_ORIGIN || '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Auth-Password, X-Request-Id',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
    };
}

function json(obj, status, env) {
    return new Response(JSON.stringify(obj), {
        status: status || 200,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...baseHeaders(env || {}),
        },
    });
}

function sseHeaders(env) {
    return {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...baseHeaders(env || {}),
    };
}

/** 定长比较，避免口令按字节泄露 */
function safeEqual(a, b) {
    const x = String(a || '');
    const y = String(b || '');
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
    return diff === 0;
}

/** 稳定的字符串哈希（FNV-1a 32bit + 长度），仅用于缓存键 */
function hashKey(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36) + '-' + str.length.toString(36);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 429/5xx/超时 → 指数退避重试；4xx（除 429）直接抛出 */
async function withRetry(fn, attempts = 2, baseDelay = 400) {
    let lastError;
    for (let i = 0; i < attempts; i += 1) {
        try {
            return await fn(i);
        } catch (err) {
            lastError = err;
            if (err && err.fatal) break;
            if (i < attempts - 1) await sleep(baseDelay * 2 ** i + Math.random() * 200);
        }
    }
    throw lastError;
}

/* ════════════════════════════ prompt 构造 ════════════════════════════ */

/**
 * 按 Index-Translate 官方 build_prompt 构造中文 prompt。
 * 有约束（术语表 / 附加指令）时走【源文】/【约束要求】结构，
 * 无约束时走最短句式，减少 token 浪费。
 */
function buildPrompt(text, srcName, tgtName, opts = {}) {
    const constraints = [];
    const glossary = String(opts.glossary || '').trim();
    if (glossary) {
        const terms = glossary
            .replace(/，/g, ',')
            .split(',')
            .map((item) => {
                const seg = item.trim();
                if (!seg) return '';
                const m = seg.match(/^(.+?)\s*(?:->|→|:|：)\s*(.+)$/);
                return m ? `${m[1].trim()}→${m[2].trim()}` : seg;
            })
            .filter(Boolean);
        if (terms.length) constraints.push(`【硬性要求】专名/术语对照: ${terms.join('、')}`);
    }
    const instruction = String(opts.instruction || '').trim();
    if (instruction) {
        instruction.split(/\r?\n/).forEach((line) => {
            const clean = line.trim().replace(/^\d+[.、)]\s*/, '');
            if (!clean) return;
            constraints.push(/^【(硬性要求|注意|软性要求)】/.test(clean) ? clean : `【注意】${clean}`);
        });
    }

    const body = text.trim();

    if (!constraints.length) {
        return srcName
            ? `请将以下${srcName}文本翻译为${tgtName}，直接输出翻译结果，不要进行任何解释。\n\n${body}`
            : `请将以下文本翻译为${tgtName}，直接输出翻译结果，不要进行任何解释。\n\n${body}`;
    }

    const header = srcName
        ? `请将以下${srcName}文本翻译成${tgtName}，并且严格遵循所有约束要求。`
        : `请将以下文本翻译成${tgtName}，并且严格遵循所有约束要求。`;
    const reqLines = constraints.map((c, i) => `${i + 1}. ${c}`).join('\n');

    const isJson = body.startsWith('{') && body.endsWith('}');
    const suffix = isJson && constraints.some((c) => /json/i.test(c))
        ? '请以相同的 JSON 格式输出翻译结果，key 保持不变，value 为对应译文。只输出 JSON，不要有任何额外说明。'
        : '只输出译文，不要有任何额外说明。';

    return `${header}\n\n【源文】\n${body}\n\n【约束要求】\n${reqLines}\n\n${suffix}`;
}

/** 去掉模型偶发的 <think> 段落（enable_thinking=false 时通常没有） */
function stripThink(text) {
    let out = String(text || '');
    const close = out.lastIndexOf('</think>');
    if (close >= 0) out = out.slice(close + '</think>'.length);
    return out.replace(/<\/?think>/g, '').trim();
}

/* ════════════════════════════ 长文切块 ════════════════════════════ */

/** 句子级切分，保留分隔符，避免把一句话切成两半 */
function splitSentences(paragraph) {
    const parts = paragraph.match(/[^。！？!?；;\n]+[。！？!?；;\n]*|[。！？!?；;\n]+/g);
    return parts && parts.length ? parts : [paragraph];
}

/**
 * 把长文切成 <= limit 的块。
 * 段落之间用 '\n\n' 保留结构（挂在该段最后一块的 suffix 上）；
 * 超长段落再按句子切，单句仍超限才硬切。
 */
function chunkText(text, limit) {
    const chunks = [];
    const paragraphs = String(text).split(/\n{2,}/);

    paragraphs.forEach((paragraph, pIdx) => {
        const suffix = pIdx < paragraphs.length - 1 ? '\n\n' : '';
        const firstIndex = chunks.length;

        if (paragraph.length <= limit) {
            chunks.push({ text: paragraph, suffix });
            return;
        }

        let buffer = '';
        const flush = () => {
            if (buffer) {
                chunks.push({ text: buffer, suffix: '' });
                buffer = '';
            }
        };

        splitSentences(paragraph).forEach((piece) => {
            if (piece.length > limit) {
                flush();
                for (let i = 0; i < piece.length; i += limit) {
                    chunks.push({ text: piece.slice(i, i + limit), suffix: '' });
                }
                return;
            }
            if (buffer && buffer.length + piece.length > limit) flush();
            buffer += piece;
        });
        flush();

        /* 段落分隔符只挂在最后一块，避免块间多出空行 */
        if (suffix && chunks.length > firstIndex) {
            chunks[chunks.length - 1].suffix = suffix;
        }
    });

    return chunks.filter((c) => c.text.trim() || c.suffix);
}

/** 限并发 map，保持结果顺序 */
async function mapLimit(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor;
            cursor += 1;
            results[index] = await worker(items[index], index);
        }
    });
    await Promise.all(runners);
    return results;
}

/* ════════════════════════════ 引擎：Index-Translate ════════════════════════════ */

function indexEndpoint(env) {
    const base = String(env.INDEX_API_BASE || DEFAULTS.INDEX_BASE).replace(/\/+$/, '');
    return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

function indexPayload(prompt, model, stream) {
    return {
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.0,
        max_tokens: 4096,
        stream: !!stream,
        // 关键：关闭思考，否则 CoT 会挤掉译文
        chat_template_kwargs: { enable_thinking: false },
        ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
}

async function indexFetch(env, payload, timeoutMs) {
    const headers = {
        'Content-Type': 'application/json',
        Accept: payload.stream ? 'text/event-stream' : 'application/json',
        /* 与官方客户端一致的 UA：上游对陌生 UA 可能直接拒绝或降级 */
        'User-Agent': 'Index-Translate-Client/1.0',
    };
    const token = env.INDEX_API_TOKEN;
    if (token) headers.Authorization = `Bearer ${token}`;

    const signal = typeof timeoutMs === 'number' ? AbortSignal.timeout(timeoutMs) : timeoutMs;
    return fetch(indexEndpoint(env), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
    });
}

/** 非流式：一次拿完整译文 */
async function indexTranslateOnce(env, prompt, model, timeoutMs) {
    return withRetry(async () => {
        const res = await indexFetch(env, indexPayload(prompt, model, false), timeoutMs);
        const raw = await res.text();

        if (!res.ok) {
            const err = new Error(`Index-Translate HTTP ${res.status}${raw ? ': ' + raw.slice(0, 160) : ''}`);
            err.status = res.status;
            err.fatal = res.status >= 400 && res.status < 500 && res.status !== 429;
            throw err;
        }

        let data;
        try {
            data = JSON.parse(raw);
        } catch (e) {
            throw new Error(`Index-Translate 返回非 JSON（HTTP ${res.status}）: ${raw.slice(0, 120)}`);
        }
        const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
        if (!choice) throw new Error(`Index-Translate 响应缺少 choices: ${raw.slice(0, 120)}`);

        const content = stripThink(choice.message && choice.message.content);
        if (!content) {
            if (choice.finish_reason === 'length') throw new Error('Index-Translate 输出被截断（max_tokens 用尽）');
            throw new Error('Index-Translate 返回空译文');
        }
        return { text: content, usage: data.usage || null, finish: choice.finish_reason };
    }, 2);
}

/** 流式：逐 token 回调 */
async function indexTranslateStream(env, prompt, model, timeoutMs, onDelta) {
    const res = await indexFetch(env, indexPayload(prompt, model, true), timeoutMs);
    if (!res.ok || !res.body) {
        const raw = await res.text().catch(() => '');
        throw new Error(`Index-Translate HTTP ${res.status}${raw ? ': ' + raw.slice(0, 160) : ''}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    let usage = null;
    let sawDelta = false;

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        /* 归一化 CRLF：上游/中间层可能把 SSE 换行改写成 \r\n */
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const event of events) {
            for (const line of event.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const body = trimmed.slice(5).trim();
                if (!body || body === '[DONE]') continue;
                let chunk;
                try {
                    chunk = JSON.parse(body);
                } catch (e) {
                    continue;
                }
                if (chunk && chunk.error) {
                    throw new Error(chunk.error.message || String(chunk.error));
                }
                if (chunk && chunk.usage) usage = chunk.usage;
                const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
                const piece = delta && typeof delta.content === 'string' ? delta.content : '';
                if (piece) {
                    sawDelta = true;
                    full += piece;
                    onDelta(piece);
                }
            }
        }
    }

    if (!sawDelta) {
        // 上游可能直接返回整段非流式 JSON
        const whole = stripThink(full);
        if (whole) {
            onDelta(whole);
            return { text: whole, usage };
        }
        throw new Error('Index-Translate 流式响应为空');
    }
    return { text: stripThink(full), usage };
}

/* ════════════════════════════ 引擎：Google gtx ════════════════════════════ */

async function googleTranslate(payload, env, timeoutMs) {
    const src = resolveLang(payload.source_lang, 'AUTO').g;
    const tgt = resolveLang(payload.target_lang, 'ZH').g;
    const q = String(payload.text || '');

    return withRetry(async () => {
        const body = new URLSearchParams({ client: 'gtx', sl: src, tl: tgt, dt: 't', q });
        const res = await fetch(DEFAULTS.GOOGLE, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                Accept: 'application/json',
                'User-Agent': 'Mozilla/5.0',
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
        });
        const raw = await res.text();
        if (!res.ok) {
            const err = new Error(res.status === 429
                ? 'Google 免费端点限流（429）'
                : `Google 端点错误（HTTP ${res.status}）`);
            err.status = res.status;
            err.fatal = res.status >= 400 && res.status < 500 && res.status !== 429;
            throw err;
        }
        let data;
        try {
            data = JSON.parse(raw);
        } catch (e) {
            throw new Error(`Google 端点返回非 JSON（HTTP ${res.status}）`);
        }
        const segments = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : [];
        const text = segments
            .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
            .join('');
        if (!text.trim() && q.trim()) throw new Error('Google 端点返回空译文');
        const detected = Array.isArray(data) && typeof data[2] === 'string' ? data[2] : '';
        return { text, detected: FROM_GOOGLE[detected] || detected.toUpperCase(), usage: null };
    }, 2);
}

/* ════════════════════════════ 引擎：DeepLX 兼容端点 ════════════════════════════ */

async function customTranslate(payload, env, baseUrl, timeoutMs) {
    const apiBase = baseUrl || env.DEEPLX_API_URL;
    if (!apiBase) throw new Error('自定义端点地址缺失');

    let url;
    try {
        url = new URL(apiBase);
    } catch (e) {
        throw new Error(`自定义端点地址非法: ${apiBase}`);
    }
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/translate') ? path : `${path}/translate`;
    if (env.DEEPLX_API_TOKEN && !url.searchParams.has('token')) {
        url.searchParams.set('token', env.DEEPLX_API_TOKEN);
    }

    const body = { text: payload.text, target_lang: payload.target_lang };
    if (payload.source_lang && payload.source_lang !== 'AUTO') body.source_lang = payload.source_lang;

    return withRetry(async () => {
        const res = await fetch(url.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        const raw = await res.text();
        let data;
        try {
            data = JSON.parse(raw);
        } catch (e) {
            throw new Error(`自定义端点返回非 JSON（HTTP ${res.status}）`);
        }
        if (data.code !== 200) throw new Error(`自定义端点错误: ${data.message || 'code ' + data.code}`);
        return { text: data.data, detected: data.detected_language || '', usage: null };
    }, 2);
}

/* ════════════════════════════ 语言检测（离线启发式） ════════════════════════════ */

const SCRIPTS = [
    { code: 'JA', re: /[\u3040-\u309F\u30A0-\u30FF]/ },
    { code: 'KO', re: /[\uAC00-\uD7AF\u1100-\u11FF]/ },
    { code: 'ZH', re: /[\u4E00-\u9FFF]/ },
    { code: 'RU', re: /[\u0400-\u04FF]/ },
    { code: 'EL', re: /[\u0370-\u03FF]/ },
    { code: 'AR', re: /[\u0600-\u06FF]/ },
    { code: 'TH', re: /[\u0E00-\u0E7F]/ },
    { code: 'HI', re: /[\u0900-\u097F]/ },
];

const LATIN_HINTS = {
    EN: ['the', 'and', 'is', 'of', 'to', 'that', 'this', 'with', 'for', 'you'],
    DE: ['der', 'die', 'und', 'ist', 'nicht', 'mit', 'das', 'ein', 'auch', 'für'],
    FR: ['le', 'la', 'les', 'et', 'est', 'des', 'une', 'pour', 'que', 'dans'],
    ES: ['el', 'la', 'los', 'y', 'es', 'que', 'una', 'para', 'con', 'por'],
    PT: ['o', 'os', 'e', 'é', 'que', 'uma', 'para', 'com', 'não', 'do'],
    IT: ['il', 'la', 'e', 'che', 'di', 'un', 'per', 'con', 'non', 'una'],
    NL: ['de', 'het', 'een', 'en', 'is', 'van', 'dat', 'niet', 'voor', 'met'],
    PL: ['i', 'w', 'nie', 'jest', 'się', 'na', 'do', 'że', 'z', 'to'],
    TR: ['ve', 'bir', 'bu', 'için', 'ile', 'değil', 'olarak', 'çok', 'daha'],
    ID: ['dan', 'yang', 'di', 'ini', 'itu', 'dengan', 'untuk', 'tidak', 'dari'],
    SV: ['och', 'att', 'det', 'som', 'är', 'för', 'med', 'inte', 'på', 'en'],
    DA: ['og', 'at', 'det', 'som', 'er', 'for', 'med', 'ikke', 'på', 'en'],
    NB: ['og', 'at', 'det', 'som', 'er', 'for', 'med', 'ikke', 'på', 'en'],
    FI: ['ja', 'on', 'ei', 'että', 'se', 'oli', 'kun', 'niin', 'myös', 'hän'],
};

function detectLanguage(text) {
    const sample = String(text || '').slice(0, 600);
    if (!sample.trim()) return '';

    for (const s of SCRIPTS) {
        const hits = (sample.match(new RegExp(s.re.source, 'g')) || []).length;
        if (hits >= 2 && hits / sample.length > 0.08) return s.code;
    }

    const words = sample.toLowerCase().match(/[a-zà-ÿœß]+/g) || [];
    if (words.length < 3) return '';
    let best = '';
    let bestScore = 0;
    Object.entries(LATIN_HINTS).forEach(([code, hints]) => {
        const score = words.filter((w) => hints.includes(w)).length / Math.sqrt(words.length);
        if (score > bestScore) {
            bestScore = score;
            best = code;
        }
    });
    return bestScore > 0.35 ? best : '';
}

/* ════════════════════════════ 缓存 ════════════════════════════ */

const CACHE = new Map();

function cacheGet(key, ttl) {
    if (!ttl) return null;
    const hit = CACHE.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > ttl) {
        CACHE.delete(key);
        return null;
    }
    CACHE.delete(key);
    CACHE.set(key, hit); // LRU 提升
    return hit.value;
}

function cacheSet(key, value, max) {
    if (!max) return;
    CACHE.set(key, { at: Date.now(), value });
    while (CACHE.size > max) CACHE.delete(CACHE.keys().next().value);
}

/* ════════════════════════════ 翻译编排 ════════════════════════════ */

/**
 * 构造引擎降级链。条目只有两种形态：
 *   'index' | 'google' | { custom: '<endpoint url>' }
 * 主引擎由请求的 engine 字段或 TRANSLATE_ENGINE 决定，
 * 未显式指定时：配了 DEEPLX_API_URL 就用它，否则用 Index-Translate。
 */
function buildEngines(payload, env) {
    const forced = String(payload.engine || env.TRANSLATE_ENGINE || '').trim().toLowerCase();
    let primary;
    if (forced === 'google') primary = 'google';
    else if (forced === 'custom') primary = env.DEEPLX_API_URL ? { custom: env.DEEPLX_API_URL } : 'index';
    else if (forced === 'index') primary = 'index';
    else primary = env.DEEPLX_API_URL ? { custom: env.DEEPLX_API_URL } : 'index';

    const chain = [primary];
    const hasIndex = primary === 'index';

    if (!hasIndex) chain.push('index');
    if (primary !== 'google' && env.GOOGLE_ENABLED !== 'false') chain.push('google');

    (env.TRANSLATE_FALLBACK_URLS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((url) => chain.push({ custom: url }));

    return chain;
}

/** 单块翻译，按引擎链降级
 *
 * 流式模式下有个坑：若主引擎已经吐出部分 delta 才失败，再切到备用引擎
 * 会把这段文字重复推给前端。所以这里跟踪已推送长度 —— 一旦推过内容，
 * 该块就只认主引擎，失败直接把错误抛给调用方，不再降级。
 *
 * 另一个坑：以前只保留最后一个引擎的错误，导致真正的根因（比如 Index 挂了）
 * 被兜底引擎的错误（比如 Google 429）覆盖，前端只看到假象。现在把所有引擎的
 * 失败原因都收集起来一并上报。 */
async function translateChunk(chunkText, ctx) {
    const { payload, env, model, srcLang, tgtLang, engines, timeoutMs, onDelta } = ctx;
    const prompt = buildPrompt(chunkText, srcLang.name, tgtLang.name, payload);

    const failures = [];
    let emitted = 0;

    for (const engine of engines) {
        const label = typeof engine === 'object' && engine.custom ? 'custom' : engine;
        try {
            if (engine === 'index') {
                /* 包一层：把推送长度回传给本函数的 emitted，
                   否则「已推流就不再降级」的保护会失效 */
                const r = await indexTranslateWithFallback(
                    env,
                    prompt,
                    model,
                    timeoutMs,
                    onDelta
                        ? (piece) => {
                            emitted += piece.length;
                            onDelta(piece);
                        }
                        : null
                );
                return { text: r.text, engine: 'index', usage: r.usage, model: r.model };
            }
            if (engine === 'google') {
                const r = await googleTranslate({ ...payload, text: chunkText }, env, timeoutMs);
                if (onDelta) onDelta(r.text);
                return { text: r.text, engine: 'google', detected: r.detected, usage: null };
            }
            if (engine && typeof engine === 'object' && engine.custom) {
                const r = await customTranslate({ ...payload, text: chunkText }, env, engine.custom, timeoutMs);
                if (onDelta) onDelta(r.text);
                return { text: r.text, engine: 'custom', usage: null };
            }
        } catch (err) {
            failures.push(`${label}: ${err && err.message ? err.message : String(err)}`);
            if (emitted > 0) break; // 已推流，不能换引擎重来
        }
    }

    /* 全部失败：把每个引擎的原因都列出来，别让兜底引擎的错误盖住根因 */
    const detail = failures.length ? failures.join(' | ') : '未配置任何可用引擎';
    const err = new Error(`所有翻译引擎均失败 → ${detail}`);
    err.failures = failures;
    throw err;
}

/** Index 引擎专用：主模型失败时自动换轻量模型再试一次
 *
 * 9B / 35B 在高峰期可能过载或排队超时，2B 通常仍然可用。
 * 译文质量略有下降，但比整个请求失败好得多。 */
async function indexTranslateWithFallback(env, prompt, model, timeoutMs, onDelta) {
    const chain = [model];
    const lighter = model === 'Index-Translate-2B' ? null : 'Index-Translate-2B';
    if (lighter) chain.push(lighter);

    const errors = [];
    let emitted = 0;

    for (const m of chain) {
        try {
            if (onDelta) {
                try {
                    const r = await indexTranslateStream(env, prompt, m, timeoutMs, (piece) => {
                        emitted += piece.length;
                        onDelta(piece);
                    });
                    return { text: r.text, usage: r.usage, model: m };
                } catch (streamErr) {
                    if (emitted > 0) throw streamErr;
                    errors.push(`${m}(stream): ${streamErr.message}`);
                    const r = await indexTranslateOnce(env, prompt, m, timeoutMs);
                    onDelta(r.text);
                    return { text: r.text, usage: r.usage, model: m };
                }
            }
            const r = await indexTranslateOnce(env, prompt, m, timeoutMs);
            return { text: r.text, usage: r.usage, model: m };
        } catch (err) {
            errors.push(`${m}: ${err && err.message ? err.message : String(err)}`);
            if (emitted > 0) break;
        }
    }
    throw new Error(errors.join(' | '));
}

/** 非流式：切块 + 限并发 + 还原结构 */
async function translateBuffered(ctx) {
    const { payload, env, tgtLang } = ctx;
    const text = String(payload.text);
    const limit = Number(env.TRANSLATE_CHUNK_CHARS) || DEFAULTS.CHUNK_CHARS;

    if (text.length <= limit) {
        const r = await translateChunk(text, ctx);
        return {
            data: r.text,
            engine: r.engine,
            model: r.model,
            detected: r.detected || '',
            chunks: 1,
            usage: r.usage,
        };
    }

    const chunks = chunkText(text, limit);
    const sep = joiner(payload.target_lang);
    const results = await mapLimit(chunks, DEFAULTS.CHUNK_CONCURRENCY, (chunk) =>
        translateChunk(chunk.text, ctx)
    );

    const data = results
        .map((r, i) => {
            const suffix = chunks[i].suffix;
            if (suffix.includes('\n')) return r.text.trim() + suffix;
            return r.text.trim() + (i < results.length - 1 ? sep : '');
        })
        .join('');

    return {
        data,
        engine: results[0] && results[0].engine,
        /* 降级过的模型要如实回报，否则界面显示 9B 实际跑的 2B */
        model: (results[0] && results[0].model) || ctx.model,
        detected: (results[0] && results[0].detected) || '',
        chunks: chunks.length,
        usage: results.reduce((acc, r) => {
            if (!r.usage) return acc;
            return {
                prompt_tokens: (acc.prompt_tokens || 0) + (r.usage.prompt_tokens || 0),
                completion_tokens: (acc.completion_tokens || 0) + (r.usage.completion_tokens || 0),
                total_tokens: (acc.total_tokens || 0) + (r.usage.total_tokens || 0),
            };
        }, {}),
    };
}

/** 流式：按块顺序推流 */
function translateStreaming(ctx, env) {
    const encoder = new TextEncoder();
    const startedAt = Date.now();

    return new ReadableStream({
        async start(controller) {
            const send = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
            try {
                const text = String(ctx.payload.text);
                const limit = Number(env.TRANSLATE_CHUNK_CHARS) || DEFAULTS.CHUNK_CHARS;
                const chunks = chunkText(text, limit);
                const sep = joiner(ctx.payload.target_lang);
                /* 源语言已指定时不再猜；AUTO 时才用离线启发式检测 */
                const detected = ctx.payload.source_lang && String(ctx.payload.source_lang).toUpperCase() !== 'AUTO'
                    ? String(ctx.payload.source_lang).toUpperCase()
                    : detectLanguage(text);

                let full = '';
                let engine = '';
                let usedModel = '';

                send({ type: 'start', chunks: chunks.length, model: ctx.model });

                for (let i = 0; i < chunks.length; i += 1) {
                    const chunk = chunks[i];
                    const r = await translateChunk(chunk.text, {
                        ...ctx,
                        onDelta: (piece) => {
                            full += piece;
                            send({ delta: piece });
                        },
                    });
                    engine = engine || r.engine;
                    usedModel = usedModel || r.model || '';

                    const suffix = chunk.suffix;
                    if (suffix.includes('\n')) {
                        full += suffix;
                        send({ delta: suffix });
                    } else if (i < chunks.length - 1 && sep) {
                        full += sep;
                        send({ delta: sep });
                    }
                }

                send({
                    done: true,
                    data: full,
                    engine,
                    /* 降级过的模型如实回报 */
                    model: usedModel || ctx.model,
                    detected_language: detected,
                    elapsed_ms: Date.now() - startedAt,
                    chunks: chunks.length,
                });
            } catch (err) {
                send({ error: err && err.message ? err.message : String(err) });
            } finally {
                controller.close();
            }
        },
    });
}

/* ════════════════════════════ 入口 ════════════════════════════ */

export async function onRequestOptions(context) {
    return new Response(null, { status: 204, headers: baseHeaders(context.env || {}) });
}

export async function onRequestPost(context) {
    const { request, env = {} } = context;
    const startedAt = Date.now();

    try {
        /* 1) 访问口令 */
        const password = env.DEEPLX_ACCESS_PASSWORD;
        if (password && !safeEqual(request.headers.get('X-Auth-Password') || '', password)) {
            return json({ code: 401, message: 'Unauthorized.' }, 401, env);
        }

        /* 2) 解析请求 */
        let payload;
        try {
            payload = await request.json();
        } catch (e) {
            return json({ code: 400, message: '请求体不是合法 JSON。' }, 400, env);
        }
        if (!payload || typeof payload.text !== 'string' || !payload.text.trim()) {
            return json({ code: 400, message: '缺少 text。' }, 400, env);
        }
        if (payload.text.length > DEFAULTS.MAX_INPUT_CHARS) {
            return json({ code: 413, message: `文本超长（上限 ${DEFAULTS.MAX_INPUT_CHARS} 字符）。` }, 413, env);
        }

        /* 3) 参数归一 */
        const srcLang = resolveLang(payload.source_lang, 'AUTO');
        const tgtLang = resolveLang(payload.target_lang, 'ZH');
        const model = resolveModel(payload.model, env);
        const timeoutMs = Number(env.TRANSLATE_TIMEOUT_MS) || DEFAULTS.TIMEOUT_MS;
        const engines = buildEngines(payload, env);

        const ctx = {
            payload,
            env,
            model,
            srcLang,
            tgtLang,
            engines,
            timeoutMs,
        };

        /* 4) 缓存（仅非流式、无附加约束时命中，避免约束结果串味） */
        const cacheTtl = payload.no_cache ? 0 : Number(env.TRANSLATE_CACHE_TTL ?? DEFAULTS.CACHE_TTL_MS / 1000) * 1000;
        const cacheable = !payload.stream && !payload.glossary && !payload.instruction;
        const key = cacheable
            ? hashKey([model, payload.source_lang || 'AUTO', payload.target_lang || 'ZH', payload.text].join('\u0000'))
            : '';
        if (cacheable) {
            const hit = cacheGet(key, cacheTtl);
            if (hit) {
                return json({
                    ...hit,
                    code: 200,
                    cached: true,
                    elapsed_ms: Date.now() - startedAt,
                }, 200, env);
            }
        }

        /* 5) 流式 */
        if (payload.stream) {
            return new Response(translateStreaming(ctx, env), { status: 200, headers: sseHeaders(env) });
        }

        /* 6) 非流式 */
        const result = await translateBuffered(ctx);
        const body = {
            code: 200,
            data: result.data,
            detected_language: result.detected || (payload.source_lang && payload.source_lang !== 'AUTO'
                ? String(payload.source_lang).toUpperCase()
                : detectLanguage(payload.text)),
            engine: result.engine,
            model: result.model || model,
            cached: false,
            elapsed_ms: Date.now() - startedAt,
            chunks: result.chunks,
            usage: result.usage && result.usage.total_tokens ? result.usage : undefined,
        };

        if (cacheable) cacheSet(key, body, Number(env.TRANSLATE_CACHE_MAX) || DEFAULTS.CACHE_MAX);

        return json(body, 200, env);
    } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        console.error('translate proxy error:', msg);
        return json({ code: 502, message: msg }, 502, env);
    }
}

export async function onRequest(context) {
    return json(
        { code: 405, message: 'Method Not Allowed. Use POST /api/translate.' },
        405,
        context.env || {}
    );
}
