// /api/health 离线自测：mock 上游，验证探活逻辑与降级判定
// 运行：node test/health.mjs
import { onRequestGet } from '../functions/api/health.js';

let failures = 0;
const ok = (n) => console.log('  PASS', n);
const bad = (n, d) => { failures += 1; console.log('  FAIL', n, '->', d); };
const eq = (n, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(n) : bad(n, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`));
const truthy = (n, a) => (a ? ok(n) : bad(n, String(a)));

let calls = [];
function mockFetch(handler) {
    calls = [];
    globalThis.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return handler(String(url), init);
    };
}

const jsonRes = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

const req = (qs = '', headers = {}) =>
    new Request(`https://x/api/health${qs}`, { method: 'GET', headers });

const MODELS = {
    object: 'list',
    data: [
        { id: 'Index-Translate-2B' },
        { id: 'Index-Translate-9B' },
        { id: 'Index-Translate-35B-A3B' },
    ],
};

console.log('\n[1] 全部健康');
{
    mockFetch((url) => {
        if (url.includes('/v1/models')) return jsonRes(MODELS);
        if (url.includes('googleapis')) return jsonRes([[[['你好', 'hello', null, null, 10]], null, 'en']]);
        return jsonRes({});
    });
    const res = await onRequestGet({ request: req(), env: {} });
    const body = await res.json();

    eq('HTTP 200', res.status, 200);
    eq('ok=true', body.ok, true);
    eq('探了两个引擎', body.engines.length, 2);
    const index = body.engines.find((e) => e.name === 'index');
    const google = body.engines.find((e) => e.name === 'google');
    eq('index 健康', index.ok, true);
    eq('index 模型可用', index.available, true);
    eq('index 模型数', index.models, 3);
    eq('google 健康', google.ok, true);
    truthy('都带耗时', typeof index.ms === 'number' && typeof google.ms === 'number');
}

console.log('\n[2] Index 挂 + Google 429（就是本次的报错场景）');
{
    mockFetch((url) => {
        if (url.includes('/v1/models')) return new Response('down', { status: 503 });
        if (url.includes('googleapis')) return new Response('rate limited', { status: 429 });
        return jsonRes({});
    });
    const body = await (await onRequestGet({ request: req(), env: {} })).json();

    eq('ok=false', body.ok, false);
    const index = body.engines.find((e) => e.name === 'index');
    const google = body.engines.find((e) => e.name === 'google');
    eq('index 标记失败', index.ok, false);
    truthy('index 带 HTTP 状态', index.error.includes('503'));
    eq('google 标记失败', google.ok, false);
    truthy('google 提示 429 限流', google.error.includes('429'));
    truthy('google 解释了原因', google.error.includes('出口 IP'));
}

console.log('\n[3] 配置回显');
{
    mockFetch((url) => {
        if (url.includes('/v1/models')) return jsonRes(MODELS);
        return jsonRes([[[['x', '', null, null, 10]], null, 'en']]);
    });
    const body = await (await onRequestGet({
        request: req(),
        env: {
            TRANSLATE_ENGINE: 'index',
            INDEX_MODEL: 'index-mt-2b',
            TRANSLATE_CHUNK_CHARS: '4000',
            TRANSLATE_TIMEOUT_MS: '15000',
            TRANSLATE_CACHE_TTL: '60',
        },
    })).json();

    eq('engine', body.config.engine, 'index');
    eq('model 别名归一', body.config.model, 'Index-Translate-2B');
    eq('chunk_chars', body.config.chunk_chars, 4000);
    eq('timeout_ms', body.config.timeout_ms, 15000);
    eq('cache_ttl', body.config.cache_ttl, 60);
}

console.log('\n[4] GOOGLE_ENABLED=false 时不探 Google');
{
    mockFetch((url) => {
        if (url.includes('/v1/models')) return jsonRes(MODELS);
        return jsonRes({});
    });
    const body = await (await onRequestGet({ request: req(), env: { GOOGLE_ENABLED: 'false' } })).json();
    eq('只有 index', body.engines.length, 1);
    eq('google 未探测', body.config.google_enabled, false);
    eq('没有打 googleapis', calls.some((c) => c.url.includes('googleapis')), false);
}

console.log('\n[5] 自定义回退端点也被探测');
{
    mockFetch((url) => {
        if (url.includes('/v1/models')) return jsonRes(MODELS);
        if (url.includes('deeplx.test')) return jsonRes({ code: 200, data: '自定义' });
        return jsonRes([[[['x', '', null, null, 10]], null, 'en']]);
    });
    const body = await (await onRequestGet({
        request: req(),
        env: { TRANSLATE_FALLBACK_URLS: 'https://deeplx.test,https://deeplx2.test' },
    })).json();

    eq('总探测数 4', body.engines.length, 4);
    eq('custom#1 健康', body.engines.find((e) => e.name === 'custom#1').ok, true);
    eq('custom#2 失败', body.engines.find((e) => e.name === 'custom#2').ok, false);
    eq('fallback 计数', body.config.fallback_urls, 2);
}

console.log('\n[6] deep=1 走真实翻译');
{
    mockFetch((url) => {
        if (url.includes('/v1/chat/completions')) {
            return jsonRes({ choices: [{ message: { content: '你好' }, finish_reason: 'stop' }] });
        }
        return jsonRes([[[['x', '', null, null, 10]], null, 'en']]);
    });
    const body = await (await onRequestGet({ request: req('?deep=1'), env: {} })).json();

    eq('deep 标记', body.deep, true);
    const index = body.engines.find((e) => e.name === 'index');
    eq('index 深探测成功', index.ok, true);
    eq('带样例译文', index.sample, '你好');
    truthy('打的是 chat/completions', calls.some((c) => c.url.includes('/v1/chat/completions')));
}

console.log('\n[7] deep=1 且配了口令时要求鉴权');
{
    mockFetch(() => jsonRes({}));
    const denied = await onRequestGet({ request: req('?deep=1'), env: { DEEPLX_ACCESS_PASSWORD: 'pw' } });
    eq('无口令 401', denied.status, 401);
    eq('401 时不打上游', calls.length, 0);

    mockFetch((url) => {
        if (url.includes('/v1/chat/completions')) return jsonRes({ choices: [{ message: { content: '你好' } }] });
        return jsonRes([[[['x', '', null, null, 10]], null, 'en']]);
    });
    const allowed = await onRequestGet({
        request: req('?deep=1', { 'X-Auth-Password': 'pw' }),
        env: { DEEPLX_ACCESS_PASSWORD: 'pw' },
    });
    eq('对口令 200', allowed.status, 200);
}

console.log('\n[8] 浅探测不需要口令');
{
    mockFetch((url) => {
        if (url.includes('/v1/models')) return jsonRes(MODELS);
        return jsonRes([[[['x', '', null, null, 10]], null, 'en']]);
    });
    const res = await onRequestGet({ request: req(), env: { DEEPLX_ACCESS_PASSWORD: 'pw' } });
    eq('浅探测放行', res.status, 200);
}

console.log('\n[9] Index 返回空译文算失败');
{
    mockFetch((url) => {
        if (url.includes('/v1/chat/completions')) return jsonRes({ choices: [{ message: { content: '' } }] });
        return jsonRes([[[['x', '', null, null, 10]], null, 'en']]);
    });
    const body = await (await onRequestGet({ request: req('?deep=1'), env: {} })).json();
    const index = body.engines.find((e) => e.name === 'index');
    eq('标记失败', index.ok, false);
    truthy('说明是空译文', index.error.includes('空译文'));
}

console.log('\n[10] 网络异常被捕获而不是抛 500');
{
    mockFetch(() => { throw new Error('ECONNRESET'); });
    const res = await onRequestGet({ request: req(), env: {} });
    eq('仍返回 200', res.status, 200);
    const body = await res.json();
    eq('ok=false', body.ok, false);
    truthy('错误被记录', body.engines.every((e) => !e.ok && e.error));
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 个用例失败'}`);
process.exit(failures === 0 ? 0 : 1);
