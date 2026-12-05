// A plain HTTP transport for an endpoint in the OpenAI format. The model turns (src/agents/chat-turn.mjs,
// src/tasks/assistant-user.mjs) call transport('/chat/completions', { body }). The path is appended to baseURL, and
// apiKey goes in a bearer header. There are no retries, budgets or logs here: wrap the returned function to add them.
export function httpTransport({ baseURL, apiKey = null, headers = {}, timeoutMs = 300000, fetch: send = globalThis.fetch } = {}) {
  if (!baseURL) throw new Error('httpTransport needs baseURL');
  const base = baseURL.replace(/\/+$/, '');
  return async (path, init = {}) => {
    const response = await send(base + path, { method: 'POST', body: init.body, signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...headers } });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response;
  };
}
