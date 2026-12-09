/**
 * OpenAI 兼容接口的流式客户端：产出思考增量、正文增量，以及完整的 assistant 消息。
 */
export async function streamChat({ config, messages, tools, signal, onDelta }) {
  const body = { model: config.model, messages, stream: true };
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const res = await fetch(config.baseURL + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('模型请求失败 (' + res.status + ')：' + text.slice(0, 500));
  }

  const ctype = res.headers.get('content-type') || '';
  let message;
  if (ctype.includes('text/event-stream')) {
    message = await readEventStream(res.body, onDelta);
  } else {
    const json = await res.json();
    const m = json.choices?.[0]?.message;
    if (!m) throw new Error('模型返回为空：' + JSON.stringify(json).slice(0, 300));
    if (m.reasoning_content) onDelta?.({ type: 'reasoning', delta: m.reasoning_content });
    if (m.content) onDelta?.({ type: 'text', delta: m.content });
    message = { role: 'assistant', content: m.content ?? '', tool_calls: m.tool_calls, reasoning: m.reasoning_content || '' };
  }

  if (!message.tool_calls?.length) delete message.tool_calls;
  if (message.content == null) message.content = '';
  return message;
}

async function readEventStream(body, onDelta) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  const calls = new Map();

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
      const d = ev.choices?.[0]?.delta;
      if (!d) continue;

      if (d.reasoning_content) {
        reasoning += d.reasoning_content;
        onDelta?.({ type: 'reasoning', delta: d.reasoning_content });
      }
      if (d.content) {
        content += d.content;
        onDelta?.({ type: 'text', delta: d.content });
      }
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
    role: 'assistant',
    content,
    tool_calls: toolCalls.length ? toolCalls : undefined,
    reasoning: reasoning || undefined,
  };
}
