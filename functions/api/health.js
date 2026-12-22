/**
 * Cloudflare Pages Function — /api/health
 *
 * 逐个探活翻译引擎，返回每一条链路的真实状态与耗时。
 * 用途：/api/translate 报错时，先打这个端点定位是哪一环断了，
 * 而不是靠猜「到底是 Index 挂了还是 Google 限流」。
 *
 * 请求  GET /api/health
 *        GET /api/health?deep=1   # 额外做一次真实翻译（会消耗上游配额）
 *
 * 响应
 *   {
 *     code: 200,
 *     ok: true,                     // 至少有一个引擎可用
 *     engines: [
 *       { name: 'index', ok: true, status: 200, ms: 320, model: 'Index-Translate-9B' },
 *       { name: 'google', ok: false, status: 429, ms: 88, error: 'Google 免费端点限流（429）' }
 *     ],
 *     config: { engine, model, chunk_chars, timeout_ms, cache_ttl, google_enabled }
 *   }
 *
 * 注意：这里刻意不要求访问口令 —— 它不返回任何译文内容，只暴露
 * 「哪个引擎通/不通」，运维定位需要它，泄露风险可接受。
 * 但深探测（deep=1）会真的打上游，仍按口令保护。
 */

const PROBE_TIMEOUT_MS = 8000;

function resolveModel(input, env) {
    const raw = String(input || env.INDEX_MODEL || 'Index-Translate-9B').trim();
    const aliases = {
        auto: 'Index-Translate-9B',
        'index-mt-2b': 'Index-Translate-2B',
        'index-mt-9b': 'Index-Translate-9B',
        'index-mt-35b': 'Index-Translate-35B-A3B',
        'index-translate-2b': 'Index-Translate-2B',
        'index-translate-9b': 'Index-Translate-9B',
        'index-translate-35b-a3b': 'Index-Translate-35B-A3B',
    };
    return aliases[raw.toLowerCase()] || raw;
}

function indexEndpoint(env) {
    const base = String(env.INDEX_API_BASE || 'https://index-translate.bilibili.com').replace(/\/+$/, '');
    return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

/** 计时包装：无论成败都记录耗时 */
async function timed(name, fn) {
    const startedAt = Date.now();
    try {
        const detail = await fn();
        return { name, ok: true, ms: Date.now() - startedAt, ...detail };
    } catch (e) {
        return {
            name,
            ok: false,
            ms: Date.now() - startedAt,
            error: e && e.message ? e.message : String(e),
            status: e && e.status ? e.status : undefined,
        };
    }
}

/** Index-Translate：轻量探测（拉模型列表，不消耗推理配额） */
async function probeIndex(env) {
    const base = String(env.INDEX_API_BASE || 'https://index-translate.bilibili.com').replace(/\/+$/, '');
    const url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
    const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'LibreTranslator/1.1 (+health)' },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    const data = await res.json();
    const ids = Array.isArray(data && data.data) ? data.data.map((m) => m.id) : [];
    return { models: ids.length, model: resolveModel(null, env), available: ids.includes(resolveModel(null, env)) };
}

/** Index-Translate：真实翻译探测 */
async function probeIndexDeep(env) {
    const model = resolveModel(null, env);
    const res = await fetch(indexEndpoint(env), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'LibreTranslator/1.1 (+health)',
        },
        body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: '请将以下英语文本翻译为中文，直接输出翻译结果，不要进行任何解释。\n\nHello' }],
            temperature: 0.0,
            max_tokens: 32,
            stream: false,
            chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const raw = await res.text();
    if (!res.ok) {
        const err = new Error(`HTTP ${res.status}: ${raw.slice(0, 160)}`);
        err.status = res.status;
        throw err;
    }
    const data = JSON.parse(raw);
    const content = data && data.choices && data.choices[0] && data.choices[0].message
        ? String(data.choices[0].message.content || '').trim()
        : '';
    if (!content) throw new Error('返回空译文');
    return { model, sample: content.slice(0, 40) };
}

/** Google gtx：真实翻译探测（没有更轻的探活方式） */
async function probeGoogle() {
    const body = new URLSearchParams({ client: 'gtx', sl: 'en', tl: 'zh-CN', dt: 't', q: 'hello' });
    const res = await fetch('https://translate.googleapis.com/translate_a/single', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            Accept: 'application/json',
            'User-Agent': 'Mozilla/5.0',
        },
        body,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const raw = await res.text();
    if (!res.ok) {
        const err = new Error(res.status === 429
            ? 'Google 免费端点限流（429）— 该出口 IP 请求过多'
            : `HTTP ${res.status}: ${raw.slice(0, 120)}`);
        err.status = res.status;
        throw err;
    }
    let data;
    try {
        data = JSON.parse(raw);
    } catch (e) {
        throw new Error(`返回非 JSON: ${raw.slice(0, 120)}`);
    }
    const text = Array.isArray(data) && Array.isArray(data[0])
        ? data[0].map((s) => (Array.isArray(s) ? s[0] : '')).join('')
        : '';
    if (!text.trim()) throw new Error('返回空译文');
    return { sample: text.slice(0, 40) };
}

/** 自定义 DeepLX 端点 */
async function probeCustom(url, env) {
    let target;
    try {
        target = new URL(url);
    } catch (e) {
        throw new Error(`地址非法: ${url}`);
    }
    const path = target.pathname.replace(/\/+$/, '');
    target.pathname = path.endsWith('/translate') ? path : `${path}/translate`;
    if (env.DEEPLX_API_TOKEN && !target.searchParams.has('token')) {
        target.searchParams.set('token', env.DEEPLX_API_TOKEN);
    }
    const res = await fetch(target.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello', target_lang: 'ZH' }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const raw = await res.text();
    let data;
    try {
        data = JSON.parse(raw);
    } catch (e) {
        throw new Error(`返回非 JSON（HTTP ${res.status}）: ${raw.slice(0, 120)}`);
    }
    if (data.code !== 200) throw new Error(`code ${data.code}: ${data.message || ''}`);
    return { sample: String(data.data || '').slice(0, 40) };
}

export async function onRequestGet(context) {
    const { request, env = {} } = context;
    const url = new URL(request.url);
    const deep = url.searchParams.get('deep') === '1';

    /* 深探测会真实消耗上游配额，按口令保护 */
    const password = env.DEEPLX_ACCESS_PASSWORD;
    if (deep && password) {
        const provided = request.headers.get('X-Auth-Password') || '';
        if (provided !== password) {
            return Response.json({ code: 401, message: 'Unauthorized.' }, { status: 401 });
        }
    }

    const tasks = [timed('index', () => (deep ? probeIndexDeep(env) : probeIndex(env)))];

    if (env.GOOGLE_ENABLED !== 'false') tasks.push(timed('google', () => probeGoogle()));

    (env.TRANSLATE_FALLBACK_URLS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((u, i) => tasks.push(timed(`custom#${i + 1}`, () => probeCustom(u, env))));

    if (env.DEEPLX_API_URL) {
        tasks.push(timed('custom(primary)', () => probeCustom(env.DEEPLX_API_URL, env)));
    }

    const engines = await Promise.all(tasks);

    return Response.json({
        code: 200,
        ok: engines.some((e) => e.ok),
        deep,
        engines,
        config: {
            engine: env.TRANSLATE_ENGINE || (env.DEEPLX_API_URL ? 'custom' : 'index'),
            model: resolveModel(null, env),
            google_enabled: env.GOOGLE_ENABLED !== 'false',
            chunk_chars: Number(env.TRANSLATE_CHUNK_CHARS) || 2800,
            timeout_ms: Number(env.TRANSLATE_TIMEOUT_MS) || 30000,
            cache_ttl: Number(env.TRANSLATE_CACHE_TTL ?? 600),
            fallback_urls: (env.TRANSLATE_FALLBACK_URLS || '').split(',').filter(Boolean).length,
            password_required: !!password,
        },
    }, { headers: { 'Cache-Control': 'no-store' } });
}
