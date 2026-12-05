// A model turn over a chat-completions endpoint in the OpenAI format, sent through a transport (src/runner/http.mjs or
// your own). route = { model, request }, where request holds extra body fields. Returns
// { served, tries, text, reasoning, calls, usage, finish }. A content array in the reply is read as its text parts
// joined. _rid is the loop's own field on assistant messages (src/agents/world-loop.mjs) and is not sent.
export function chatTurn(transport, route) {
  if (typeof transport !== 'function') throw new Error('chatTurn needs a transport function');
  return async (messages, tools) => {
    const body = { ...route.request, model: route.model, messages: messages.map(({ _rid, ...m }) => m),
      tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) };
    const response = await transport('/chat/completions', { body: JSON.stringify(body) });
    const j = await readCompletion(response);
    const msg = j.choices?.[0]?.message ?? {};
    return { served: j.model, tries: 1, text: Array.isArray(msg.content) ? msg.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : (msg.content || ''),
      reasoning: msg.reasoning_content || msg.reasoning || '',
      calls: (msg.tool_calls || []).map((t) => ({ id: t.id, name: t.function?.name, arguments: t.function?.arguments })),
      usage: { in: j.usage?.prompt_tokens, out: j.usage?.completion_tokens, reasoning: j.usage?.completion_tokens_details?.reasoning_tokens ?? null }, finish: j.choices?.[0]?.finish_reason ?? null };
  };
}

// Some endpoints return an error in a successful HTTP response.
export async function readCompletion(response) {
  const json = await response.json();
  const choice = json?.choices?.[0];
  const error = json?.error || choice?.error;
  if (error || choice?.finish_reason === 'error') {
    const message = typeof error === 'string' ? error : error?.message || 'completion failed';
    throw new Error(`API error: ${message}`.slice(0, 300));
  }
  return json;
}
