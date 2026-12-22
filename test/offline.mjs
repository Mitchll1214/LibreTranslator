// 离线自测：用 mock fetch 跑通 /api/translate 的整条链路
// 不联网、不依赖任何包：node test/offline.mjs
import { onRequestPost, onRequestOptions } from '../functions/api/translate.js';

let failures = 0;
const ok = (name) => console.log('  PASS', name);
const bad = (name, detail) => { failures += 1; console.log('  FAIL', name, '->', detail); };
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(name) : bad(name, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`));
const truthy = (name, a) => (a ? ok(name) : bad(name, String(a)));

/* ── mock 上游：记录调用，按 handler 返回 ─────────────────────── */
let calls = [];
function mockFetch(handler) {
    calls = [];
    globalThis.fetch = async (url, init = {}) => {
        let body = null;
        if (typeof init.body === 'string' && init.body.trim().startsWith('{')) {
            body = JSON.parse(init.body);
        } else if (init.body != null) {
            body = { raw: String(init.body) };
        }
        calls.push({ url: String(url), init, body });
        return handler(String(url), init);
    };
}

/* 每个用例用独立文本，避免模块级缓存互相污染 */
let seq = 0;
const uniq = (s) => `${s} #${(seq += 1)}`;

const jsonRes = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

/* 标准 Index-Translate 非流式响应 */
function indexJson(content) {
    return jsonRes({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: 'Index-Translate-9B',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
}

/* 标准 SSE 响应，逐 token 分块 */
function indexSse(pieces) {
    const enc = new TextEncoder();
    const frames = [
        `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '' } }] })}\n\n`,
        ...pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`),
        `data: ${JSON.stringify({ choices: [{ delta: { content: '' }, finish_reason: 'stop' }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
        'data: [DONE]\n\n',
    ];
    return new Response(new ReadableStream({
        start(c) {
            frames.forEach((f) => c.enqueue(enc.encode(f)));
            c.close();
        },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/* Google gtx 的嵌套数组响应：[[[译文, 原文, ...]], null, 'detected'] */
const googleJson = (text, detected) => jsonRes([[[text, '', null, null, 10]], null, detected]);

const req = (body, headers = {}) =>
    new Request('https://x/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });

const readSse = async (res) => {
    const text = await res.text();
    return text.split('\n\n').filter((s) => s.trim()).map((s) => JSON.parse(s.trim().slice(5).trim()));
};

/* ═════════════════════ 用例 ═════════════════════ */
console.log('\n[1] 非流式基本翻译 + prompt 契约');
{
    mockFetch(() => indexJson('你好，世界'));
    const res = await onRequestPost({ request: req({ text: uniq('Hello, world'), target_lang: 'ZH' }), env: {} });
    const body = await res.json();

    eq('HTTP 200', res.status, 200);
    eq('译文', body.data, '你好，世界');
    eq('引擎', body.engine, 'index');
    eq('chunks', body.chunks, 1);
    eq('usage 透传', body.usage.total_tokens, 15);
    truthy('elapsed_ms 存在', typeof body.elapsed_ms === 'number');

    const sent = calls[0].body;
    eq('关闭思考', sent.chat_template_kwargs, { enable_thinking: false });
    eq('温度 0', sent.temperature, 0);
    eq('max_tokens 4096', sent.max_tokens, 4096);
    eq('非流式', sent.stream, false);
    truthy('命中 /v1/chat/completions', calls[0].url.endsWith('/v1/chat/completions'));
    truthy('prompt 用中文指令', sent.messages[0].content.startsWith('请将以下文本翻译为中文'));
    truthy('prompt 含原文', sent.messages[0].content.includes('Hello, world'));
}

console.log('\n[2] 源语言参与 prompt');
{
    mockFetch(() => indexJson('Bonjour'));
    await onRequestPost({ request: req({ text: uniq('Hello'), source_lang: 'EN', target_lang: 'FR' }), env: {} });
    const p = calls[0].body.messages[0].content;
    truthy('写明源语', p.includes('请将以下英语文本翻译为法语'));
}

console.log('\n[3] 术语表 + 附加指令走约束 prompt');
{
    mockFetch(() => indexJson('carbon fiber 的优势在于 crack resistance。'));
    const res = await onRequestPost({
        request: req({
            text: uniq('The benefit of 碳纤维 is 抗裂缝.'),
            target_lang: 'EN',
            glossary: '碳纤维:carbon fiber, 抗裂缝:crack resistance',
            instruction: '保持技术语气',
        }),
        env: {},
    });
    const p = calls[0].body.messages[0].content;
    truthy('有【源文】段', p.includes('【源文】'));
    truthy('有【约束要求】段', p.includes('【约束要求】'));
    truthy('术语转为箭头对', p.includes('碳纤维→carbon fiber') && p.includes('抗裂缝→crack resistance'));
    truthy('指令加【注意】', p.includes('【注意】保持技术语气'));
    eq('约束模式不写缓存', (await res.json()).cached, false);
}

console.log('\n[4] 模型别名映射');
{
    mockFetch(() => indexJson('x'));
    await onRequestPost({ request: req({ text: uniq('a'), model: 'index-mt-35b' }), env: {} });
    eq('index-mt-35b → 35B-A3B', calls[0].body.model, 'Index-Translate-35B-A3B');

    mockFetch(() => indexJson('x'));
    await onRequestPost({ request: req({ text: uniq('b') }), env: { INDEX_MODEL: 'index-mt-2b' } });
    eq('env 覆盖默认模型', calls[0].body.model, 'Index-Translate-2B');

    mockFetch(() => indexJson('x'));
    await onRequestPost({ request: req({ text: uniq('c'), model: 'Index-Translate-9B' }), env: {} });
    eq('全名原样透传', calls[0].body.model, 'Index-Translate-9B');
}

console.log('\n[5] 流式 SSE');
{
    mockFetch(() => indexSse(['你好', '，', '世界']));
    const res = await onRequestPost({ request: req({ text: uniq('Hello world'), target_lang: 'ZH', stream: true }), env: {} });

    eq('Content-Type 是 SSE', res.headers.get('Content-Type').includes('text/event-stream'), true);
    const events = await readSse(res);
    const deltas = events.filter((e) => e.delta).map((e) => e.delta).join('');
    eq('拼回完整译文', deltas, '你好，世界');
    const done = events.find((e) => e.done);
    truthy('有 done 事件', !!done);
    eq('done.data 完整', done.data, '你好，世界');
    eq('done.engine', done.engine, 'index');
    eq('上游要求流式', calls[0].body.stream, true);
    eq('流式也关思考', calls[0].body.chat_template_kwargs.enable_thinking, false);
}

console.log('\n[6] 长文自动切块（中文目标不加空格）');
{
    const long = Array.from({ length: 220 }, (_, i) => `这是第${i + 1}句话，用来凑长度测试切块逻辑。`).join('');
    truthy('输入超过块上限', long.length > 2800);

    let n = 0;
    mockFetch(() => indexJson(`译文片段${(n += 1)}`));
    const res = await onRequestPost({ request: req({ text: uniq(long), target_lang: 'ZH' }), env: {} });
    const body = await res.json();

    truthy('切成多块', body.chunks > 1);
    eq('每块都发了一次上游', calls.length, body.chunks);
    eq('块大小不超限', calls.every((c) => c.body.messages[0].content.length < 3000), true);
    truthy('中文拼接无空格', !/译文片段\d\s+译文片段/.test(body.data));
}

console.log('\n[7] 长文切块（英文目标加空格）');
{
    const long = Array.from({ length: 300 }, (_, i) => `Sentence number ${i + 1} is here. `).join('');
    let n = 0;
    mockFetch(() => indexJson(`piece${(n += 1)}`));
    const res = await onRequestPost({ request: req({ text: uniq(long), target_lang: 'EN' }), env: {} });
    const body = await res.json();
    truthy('多块', body.chunks > 1);
    truthy('英文拼接有空格', /piece\d+\s+piece\d+/.test(body.data));
}

console.log('\n[8] 段落结构保留');
{
    const p1 = '第一段内容。'.repeat(600);
    const p2 = '第二段内容。'.repeat(600);
    const text = `${p1}\n\n${p2}`;
    truthy('两段都超过块上限', p1.length > 2800 && p2.length > 2800);
    mockFetch(() => indexJson('段'));
    const res = await onRequestPost({ request: req({ text: uniq(text), target_lang: 'ZH' }), env: {} });
    const body = await res.json();
    truthy('切了多块', body.chunks > 2);
    truthy('段落分隔符出现且只出现一次', (body.data.match(/\n\n/g) || []).length === 1);
}

console.log('\n[9] 缓存命中');
{
    const text = uniq('cache me');
    mockFetch(() => indexJson('缓存的译文'));
    const r1 = await (await onRequestPost({ request: req({ text, target_lang: 'ZH' }), env: {} })).json();
    eq('首次未命中', r1.cached, false);
    const before = calls.length;

    const r2 = await (await onRequestPost({ request: req({ text, target_lang: 'ZH' }), env: {} })).json();
    eq('二次命中', r2.cached, true);
    eq('命中后不再请求上游', calls.length, before);

    const r3 = await (await onRequestPost({ request: req({ text, target_lang: 'ZH', no_cache: true }), env: {} })).json();
    eq('no_cache 绕过', r3.cached, false);
    eq('绕过时重新请求', calls.length, before + 1);
}

console.log('\n[10] 访问口令');
{
    mockFetch(() => indexJson('x'));
    const env = { DEEPLX_ACCESS_PASSWORD: 's3cret' };
    const noAuth = await onRequestPost({ request: req({ text: uniq('a') }), env });
    eq('无口令 401', noAuth.status, 401);
    eq('401 时不打上游', calls.length, 0);

    const wrong = await onRequestPost({ request: req({ text: uniq('a') }, { 'X-Auth-Password': 'nope' }), env });
    eq('错口令 401', wrong.status, 401);

    const good = await onRequestPost({ request: req({ text: uniq('a') }, { 'X-Auth-Password': 's3cret' }), env });
    eq('对口令 200', good.status, 200);
}

console.log('\n[11] 参数校验');
{
    mockFetch(() => indexJson('x'));
    eq('空 text 400', (await onRequestPost({ request: req({ text: '   ' }), env: {} })).status, 400);
    eq('缺 text 400', (await onRequestPost({ request: req({ foo: 1 }), env: {} })).status, 400);
    eq('超长 413', (await onRequestPost({ request: req({ text: 'a'.repeat(60001) }), env: {} })).status, 413);

    const badJson = new Request('https://x/api/translate', { method: 'POST', body: '{oops' });
    eq('坏 JSON 400', (await onRequestPost({ request: badJson, env: {} })).status, 400);
}

console.log('\n[12] 上游失败降级到 Google');
{
    mockFetch((url) => {
        if (url.includes('index-translate')) return new Response('boom', { status: 500 });
        return googleJson('你好', 'en');
    });
    const res = await onRequestPost({ request: req({ text: uniq('Hello'), target_lang: 'ZH' }), env: {} });
    const body = await res.json();
    eq('降级后仍 200', res.status, 200);
    eq('引擎标记 google', body.engine, 'google');
    eq('译文正确', body.data, '你好');
    eq('检测语言回显', body.detected_language, 'EN');
}

console.log('\n[13] 上游全挂返回 502');
{
    mockFetch(() => new Response('down', { status: 503 }));
    const res = await onRequestPost({ request: req({ text: uniq('Hello'), target_lang: 'ZH' }), env: {} });
    eq('502', res.status, 502);
    const body = await res.json();
    truthy('带 message', typeof body.message === 'string' && body.message.length > 0);
}

console.log('\n[14] 流式已推流后不换引擎（防重复）');
{
    let first = true;
    mockFetch((url) => {
        if (url.includes('index-translate')) {
            if (first) {
                first = false;
                // 推一段后断开
                const enc = new TextEncoder();
                return new Response(new ReadableStream({
                    start(c) {
                        c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '半截' } }] })}\n\n`));
                        // 下一个 tick 再断开，否则同一 tick 内的 enqueue 会被 error 丢弃
                        setTimeout(() => c.error(new Error('upstream reset')), 0);
                    },
                }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            return new Response('boom', { status: 500 });
        }
        return googleJson('GOOGLE', 'en');
    });

    const res = await onRequestPost({ request: req({ text: uniq('Hello'), target_lang: 'ZH', stream: true }), env: {} });
    const events = await readSse(res);
    const err = events.find((e) => e.error);
    truthy('报错而不是静默降级', !!err);
    const deltas = events.filter((e) => e.delta).map((e) => e.delta).join('');
    truthy('没有混入 Google 译文', !deltas.includes('GOOGLE'));
}

console.log('\n[15] 禁用 Google 后只剩 index');
{
    mockFetch(() => new Response('down', { status: 500 }));
    const res = await onRequestPost({ request: req({ text: uniq('Hello') }), env: { GOOGLE_ENABLED: 'false' } });
    eq('502', res.status, 502);
    eq('只打了 index', calls.every((c) => c.url.includes('index-translate')), true);
}

console.log('\n[16] 自定义 DeepLX 端点');
{
    mockFetch((url) => {
        if (url.includes('deeplx.test')) return jsonRes({ code: 200, data: '自定义译文', detected_language: 'EN' });
        return indexJson('不该走到这里');
    });
    const res = await onRequestPost({
        request: req({ text: uniq('Hello'), target_lang: 'ZH' }),
        env: { TRANSLATE_ENGINE: 'custom', DEEPLX_API_URL: 'https://deeplx.test', DEEPLX_API_TOKEN: 'tk' },
    });
    const body = await res.json();
    eq('自定义引擎', body.engine, 'custom');
    eq('译文', body.data, '自定义译文');
    truthy('自动补 /translate', calls[0].url.includes('deeplx.test/translate'));
    truthy('token 进 query', calls[0].url.includes('token=tk'));
}

console.log('\n[17] CORS 预检');
{
    const res = await onRequestOptions({ env: {} });
    eq('204', res.status, 204);
    eq('允许来源', res.headers.get('Access-Control-Allow-Origin'), '*');
    truthy('允许自定义头', res.headers.get('Access-Control-Allow-Headers').includes('X-Auth-Password'));
}

console.log('\n[18] 思考块剥离');
{
    mockFetch(() => indexJson('<think>思考中…</think>你好'));
    const body = await (await onRequestPost({ request: req({ text: uniq('Hello') }), env: {} })).json();
    eq('去掉 think', body.data, '你好');
}

console.log('\n[19] 空译文视为失败并降级');
{
    mockFetch((url) => {
        if (url.includes('index-translate')) return indexJson('');
        return googleJson('兜底', 'en');
    });
    const body = await (await onRequestPost({ request: req({ text: uniq('Hello') }), env: {} })).json();
    eq('用兜底引擎', body.engine, 'google');
    eq('译文', body.data, '兜底');
}

console.log('\n[20] 语言代码归一');
{
    mockFetch(() => indexJson('x'));
    await onRequestPost({ request: req({ text: uniq('a'), target_lang: 'zh-hant', source_lang: 'en_gb' }), env: {} });
    const p = calls[0].body.messages[0].content;
    truthy('大小写/下划线归一', p.includes('繁体中文') && p.includes('英式英语'));

    mockFetch(() => indexJson('x'));
    await onRequestPost({ request: req({ text: uniq('a'), target_lang: 'NOPE' }), env: {} });
    const p2 = calls[0].body.messages[0].content;
    truthy('未知语种回退中文', p2.includes('翻译为中文'));
}

console.log('\n[21] 9B 挂了自动降到 2B');
{
    mockFetch((url, init) => {
        if (url.includes('index-translate')) {
            const body = JSON.parse(init.body);
            if (body.model === 'Index-Translate-9B') return new Response('overloaded', { status: 503 });
            return indexJson('2B 的译文');
        }
        return googleJson('不该走到这里', 'en');
    });
    const res = await onRequestPost({ request: req({ text: uniq('Hello'), target_lang: 'ZH' }), env: {} });
    const body = await res.json();

    eq('仍然成功', res.status, 200);
    eq('用 2B 的译文', body.data, '2B 的译文');
    eq('模型回显 2B', body.model, 'Index-Translate-2B');
    truthy('先试了 9B', calls.some((c) => c.body && c.body.model === 'Index-Translate-9B'));
    truthy('再试了 2B', calls.some((c) => c.body && c.body.model === 'Index-Translate-2B'));
    eq('没惊动 Google', calls.some((c) => c.url.includes('googleapis')), false);
}

console.log('\n[22] 已指定 2B 时不重复试同一个模型');
{
    mockFetch(() => new Response('overloaded', { status: 503 }));
    await onRequestPost({ request: req({ text: uniq('Hello'), model: 'index-mt-2b' }), env: { GOOGLE_ENABLED: 'false' } });
    const modelTries = calls.filter((c) => c.body && c.body.model);
    eq('只试了一次 2B', modelTries.length, 2); // 2 次是 withRetry 的重试，不是模型降级
    truthy('全是 2B', modelTries.every((c) => c.body.model === 'Index-Translate-2B'));
}

console.log('\n[23] 错误信息包含每个引擎的原因');
{
    mockFetch((url) => {
        if (url.includes('index-translate')) return new Response('upstream down', { status: 503 });
        return new Response('rate limited', { status: 429 });
    });
    const res = await onRequestPost({ request: req({ text: uniq('Hello'), target_lang: 'ZH' }), env: {} });
    const body = await res.json();

    eq('502', res.status, 502);
    truthy('提到 9B', body.message.includes('Index-Translate-9B'));
    truthy('提到 2B', body.message.includes('Index-Translate-2B'));
    truthy('提到 google', body.message.includes('google'));
    truthy('google 的 429 也列出', body.message.includes('429'));
    truthy('不再只有一句 429', body.message.indexOf('Index-Translate') < body.message.indexOf('google'));
}

console.log('\n[24] 流式失败但零输出时退回非流式');
{
    let streamTried = false;
    mockFetch((url, init) => {
        if (url.includes('index-translate')) {
            const body = JSON.parse(init.body);
            if (body.stream && !streamTried) {
                streamTried = true;
                // 流式请求直接报错，一个字都没推
                return new Response('stream broken', { status: 502 });
            }
            return indexJson('非流式的译文');
        }
        return googleJson('不该走到这里', 'en');
    });

    const res = await onRequestPost({ request: req({ text: uniq('Hello'), target_lang: 'ZH', stream: true }), env: {} });
    const events = await readSse(res);
    const done = events.find((e) => e.done);

    truthy('最终成功', !!done);
    eq('拿到完整译文', done && done.data, '非流式的译文');
    const deltas = events.filter((e) => e.delta).map((e) => e.delta).join('');
    eq('非流式结果作为 delta 推出', deltas, '非流式的译文');
    truthy('确实先试了流式', streamTried);
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 个用例失败'}`);
process.exit(failures === 0 ? 0 : 1);
