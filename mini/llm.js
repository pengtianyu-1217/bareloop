/**
 * OpenAI 兼容接口的流式客户端：产出思考增量、正文增量，以及完整的 assistant 消息。
 * 网络抖一下、网关偶发 5xx 时自己退避重试几次，别让一轮对话白跑。
 */
const RETRY_DELAYS = [800, 2000, 4000]; // 第 1/2/3 次重试前等多久（毫秒）
const RETRY_STATUS = new Set([408, 409, 425, 426, 429, 500, 502, 503, 504]);

/** 兼容各家 usage：OpenAI 的 cached_tokens、DeepSeek 的 cache hit/miss 都收下来。 */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0;
  const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0;
  const total = Number(raw.total_tokens ?? 0) || prompt + completion;
  const cachedRaw =
    raw.prompt_cache_hit_tokens ??
    raw.prompt_tokens_details?.cached_tokens ??
    raw.input_tokens_details?.cached_tokens ??
    raw.cached_tokens ??
    raw.cache_read_input_tokens;
  const cached = Number(cachedRaw) || 0;
  const missRaw = raw.prompt_cache_miss_tokens;
  const miss = missRaw != null ? Number(missRaw) || 0 : Math.max(0, prompt - cached);
  if (!prompt && !completion && !total) return null;
  return { prompt, completion, total, cached, miss, cacheKnown: cachedRaw != null };
}

function abortError() {
  const err = new Error('已中断');
  err.name = 'AbortError';
  return err;
}

/** 等一会儿再重试；用户中断就立刻抛出来，不要拖到等完。 */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 发请求。只在这一步重试：还没开始收流式内容，重试不会重复半截正文。
 * 收流中途断了就不在这里重试——那会把这轮已经吐出去的内容再吐一遍。
 */
async function request({ config, body, signal, onRetry }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(config.baseURL + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      if (attempt >= RETRY_DELAYS.length) throw err;
      const delay = RETRY_DELAYS[attempt];
      onRetry?.({ attempt: attempt + 1, delay, reason: '网络错误：' + err.message });
      await pause(delay, signal);
      continue;
    }
    if (res.ok) return res;
    const detail = await res.text().catch(() => '');
    if (!RETRY_STATUS.has(res.status) || attempt >= RETRY_DELAYS.length) {
      throw new Error('模型请求失败 (' + res.status + ')：' + detail.slice(0, 500));
    }
    const delay = RETRY_DELAYS[attempt];
    onRetry?.({ attempt: attempt + 1, delay, reason: 'HTTP ' + res.status });
    await pause(delay, signal);
  }
}

export async function streamChat({ config, messages, tools, signal, onDelta, onRetry }) {
  // include_usage：流式最后一块通常没有 choices，只有 usage
  const body = { model: config.model, messages, stream: true, stream_options: { include_usage: true } };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const startedAt = Date.now();
  let res;
  try {
    res = await request({ config, body, signal, onRetry });
  } catch (err) {
    // 有的兼容网关不认 stream_options 直接 400；去掉再试一次，别让整轮跑不起来
    if (!/stream_options/i.test(String(err?.message || ''))) throw err;
    delete body.stream_options;
    res = await request({ config, body, signal, onRetry });
  }

  const ctype = res.headers.get('content-type') || '';
  let message;
  let usage = null;
  let firstAt = 0;
  if (ctype.includes('text/event-stream')) {
    const stream = await readEventStream(res.body, onDelta);
    message = stream.message;
    usage = stream.usage;
    firstAt = stream.firstAt;
  } else {
    const json = await res.json();
    const m = json.choices?.[0]?.message;
    if (!m) throw new Error('模型返回为空：' + JSON.stringify(json).slice(0, 300));
    if (m.reasoning_content) onDelta?.({ type: 'reasoning', delta: m.reasoning_content });
    if (m.content) onDelta?.({ type: 'text', delta: m.content });
    message = { role: 'assistant', content: m.content ?? '', tool_calls: m.tool_calls, reasoning: m.reasoning_content || '' };
    usage = json.usage || null;
    firstAt = Date.now(); // 一次性返回，首字就是整包到手
  }

  if (!message.tool_calls?.length) delete message.tool_calls;
  if (message.content == null) message.content = '';
  const endedAt = Date.now();
  return {
    message,
    usage: normalizeUsage(usage),
    timing: {
      totalMs: endedAt - startedAt,
      ttftMs: firstAt ? firstAt - startedAt : null,
      decodeMs: firstAt ? endedAt - firstAt : 0,
    },
  };
}

async function readEventStream(body, onDelta) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let firstAt = 0;
  const calls = new Map();
  const mark = () => {
    if (!firstAt) firstAt = Date.now();
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let ev;
      try {
        ev = JSON.parse(payload);
      } catch {
        continue;
      }
      if (ev.error) throw new Error('模型返回错误：' + (ev.error.message || JSON.stringify(ev.error)));
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta;
      if (!d) continue;

      if (d.reasoning_content) {
        mark();
        reasoning += d.reasoning_content;
        onDelta?.({ type: 'reasoning', delta: d.reasoning_content });
      }
      if (d.content) {
        mark();
        content += d.content;
        onDelta?.({ type: 'text', delta: d.content });
      }
      if (d.tool_calls?.length) mark();
      for (const tc of d.tool_calls || []) {
        const idx = tc.index ?? 0;
        let call = calls.get(idx);
        if (!call) {
          call = { id: '', type: 'function', function: { name: '', arguments: '' } };
          calls.set(idx, call);
        }
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
      }
    }
  }

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, c]) => ({ ...c, id: c.id || 'call_' + idx }));
  return {
    message: {
      role: 'assistant',
      content,
      tool_calls: toolCalls.length ? toolCalls : undefined,
      reasoning: reasoning || undefined,
    },
    usage,
    firstAt,
  };
}
