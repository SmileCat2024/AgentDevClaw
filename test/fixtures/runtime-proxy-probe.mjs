import { initHttpClient } from '@agentdevjs/llm';

process.on('message', async (message) => {
  if (message?.type !== 'probe-http') return;
  const { id, url } = message;
  try {
    await initHttpClient();
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    process.send({ type: 'probe-headers', id });
    process.send({ type: 'probe-result', id, body: await response.text() });
  } catch (error) {
    process.send({ type: 'probe-result', id, error: error.cause?.code ?? error.name });
  }
});
