// 前端 SSE 解析自测：把 App.js 里 translateText 的流式分支原样抽出来跑
// 目的是验证「代理推流 → 浏览器逐片段渲染」这条链路的解析健壮性：
// 分块边界切断事件、CRLF、无 done 帧、error 帧等。
// 运行：node test/stream-client.mjs

let failures = 0;
const ok = (n) => console.log('  PASS', n);
const bad = (n, d) => { failures += 1; console.log('  FAIL', n, '->', d); };
const eq = (n, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? ok(n) : bad(n, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`));
const truthy = (n, a) => (a ? ok(n) : bad(n, String(a)));

/* ── 被测代码：与 src/App.js 中的 SSE 分支保持一致 ─────────────── */
async function consumeStream(response, onDelta) {
    const contentType = response.headers.get('Content-Type') || '';
    if (!(response.ok && contentType.includes('text/event-stream') && response.body)) {
        throw new Error('not an SSE response');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    let meta = { code: 200, data: '' };

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const event of events) {
            for (const line of event.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const raw = trimmed.slice(5).trim();
                if (!raw) continue;
                let obj;
                try {
                    obj = JSON.parse(raw);
                } catch (e) {
                    continue;
                }
                if (obj.error) throw new Error(obj.error);
                if (obj.delta) {
                    full += obj.delta;
                    if (onDelta) onDelta(obj.delta, full);
                }
                if (obj.done) {
                    meta = {
                        code: 200,
                        data: obj.data != null ? obj.data : full,
                        detected_language: obj.detected_language || '',
                        engine: obj.engine,
                        elapsed_ms: obj.elapsed_ms,
                        chunks: obj.chunks,
                    };
                }
            }
        }
    }

    if (meta.data === '') meta.data = full;
    return meta;
}

/* ── 构造 SSE 响应：chunks 为原始字节片段，模拟网络分块 ─────────── */
function sseResponse(byteChunks, { status = 200 } = {}) {
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
        start(c) {
            byteChunks.forEach((chunk) => c.enqueue(typeof chunk === 'string' ? enc.encode(chunk) : chunk));
            c.close();
        },
    }), { status, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

console.log('\n[1] 正常流：逐片段回调');
{
    const seen = [];
    const res = sseResponse([
        frame({ type: 'start', chunks: 1 }),
        frame({ delta: '你' }),
        frame({ delta: '好' }),
        frame({ delta: '，世界' }),
        frame({ done: true, data: '你好，世界', engine: 'index', elapsed_ms: 420, chunks: 1 }),
    ]);
    const meta = await consumeStream(res, (d, full) => seen.push([d, full]));

    eq('delta 序列', seen.map((s) => s[0]), ['你', '好', '，世界']);
    eq('累积文本', seen.map((s) => s[1]), ['你', '你好', '你好，世界']);
    eq('done.data', meta.data, '你好，世界');
    eq('engine', meta.engine, 'index');
    eq('elapsed_ms', meta.elapsed_ms, 420);
}

console.log('\n[2] 事件被网络切碎在任意字节边界');
{
    const wire =
        frame({ type: 'start', chunks: 1 }) +
        frame({ delta: '敏捷的' }) +
        frame({ delta: '棕色狐狸' }) +
        frame({ done: true, data: '敏捷的棕色狐狸', engine: 'index', elapsed_ms: 300, chunks: 1 });

    /* 每 7 个字符切一刀，制造大量跨块事件 */
    const pieces = [];
    for (let i = 0; i < wire.length; i += 7) pieces.push(wire.slice(i, i + 7));

    const seen = [];
    const meta = await consumeStream(sseResponse(pieces), (d, full) => seen.push(full));
    eq('切碎后仍拼回全文', meta.data, '敏捷的棕色狐狸');
    eq('回调累积正确', seen[seen.length - 1], '敏捷的棕色狐狸');
    truthy('回调多次', seen.length >= 2);
}

console.log('\n[3] UTF-8 多字节字符跨字节块');
{
    const enc = new TextEncoder();
    const wire = frame({ delta: '中文测试' }) + frame({ done: true, data: '中文测试', engine: 'index' });
    const bytes = enc.encode(wire);

    /* 逐字节推送：最容易踩坏 UTF-8 的情况 */
    const oneByteChunks = Array.from(bytes, (b) => new Uint8Array([b]));
    const meta = await consumeStream(sseResponse(oneByteChunks));
    eq('逐字节也能正确解码', meta.data, '中文测试');
}

console.log('\n[4] 服务端 error 帧抛错');
{
    let threw = null;
    try {
        await consumeStream(sseResponse([
            frame({ delta: '半' }),
            frame({ error: 'Index-Translate HTTP 500: boom' }),
        ]));
    } catch (e) {
        threw = e.message;
    }
    truthy('抛出错误', !!threw);
    truthy('错误信息透传', threw.includes('HTTP 500'));
}

console.log('\n[5] 缺少 done 帧时用累积内容兜底');
{
    const meta = await consumeStream(sseResponse([
        frame({ delta: '没有' }),
        frame({ delta: '结束帧' }),
    ]));
    eq('兜底全文', meta.data, '没有结束帧');
}

console.log('\n[6] 忽略心跳/注释/坏 JSON');
{
    const meta = await consumeStream(sseResponse([
        ': keep-alive\n\n',
        'data: not-json\n\n',
        '\n\n',
        frame({ delta: '正常' }),
        frame({ done: true, data: '正常', engine: 'index' }),
    ]));
    eq('坏帧不影响解析', meta.data, '正常');
}

console.log('\n[7] CRLF 换行');
{
    const meta = await consumeStream(sseResponse([
        'data: {"delta":"A"}\r\n\r\n',
        'data: {"delta":"B"}\r\n\r\n',
        'data: {"done":true,"data":"AB","engine":"index"}\r\n\r\n',
    ]));
    eq('CRLF 也能解析', meta.data, 'AB');
}

console.log('\n[8] 非 SSE 响应走 JSON 回退');
{
    const res = new Response(JSON.stringify({ code: 200, data: '兜底 JSON' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
    let threw = null;
    try {
        await consumeStream(res);
    } catch (e) {
        threw = e.message;
    }
    eq('识别为非流式', threw, 'not an SSE response');
}

console.log('\n[9] 多块长文的连续推流');
{
    const wire = [
        frame({ type: 'start', chunks: 3 }),
        frame({ delta: '第一块译文' }),
        frame({ delta: '\n\n' }),
        frame({ delta: '第二块译文' }),
        frame({ delta: '\n\n' }),
        frame({ delta: '第三块译文' }),
        frame({ done: true, data: '第一块译文\n\n第二块译文\n\n第三块译文', engine: 'index', chunks: 3 }),
    ];
    const meta = await consumeStream(sseResponse(wire));
    eq('多块结构完整', meta.data, '第一块译文\n\n第二块译文\n\n第三块译文');
    eq('chunks 元信息', meta.chunks, 3);
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 个用例失败'}`);
process.exit(failures === 0 ? 0 : 1);
