import { makeProviders, ProviderError } from '../src/providers';
import type { Config } from '../src/config';

const config = { GROQ_API_KEY: 'groq-secret', GEMINI_API_KEY: 'gemini-secret', GROQ_MODEL: 'qwen/qwen3.8-27b', GEMINI_MODEL: 'gemini-3.5-flash-lite', PROVIDER_TIMEOUT_MS: 1000 } as Config;
const request = { messages: [{ role: 'user' as const, content: 'Hello' }], max_output_tokens: 20 };
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

test('Gemini adapter maps messages and usage', async () => {
  const mock = jest.fn(async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } }) }));
  global.fetch = mock as any;
  expect(await makeProviders(config).gemini.complete({ messages: [{ role: 'system', content: 'Be brief' }, ...request.messages], max_output_tokens: 20 })).toMatchObject({ content: 'Hi', inputTokens: 4, outputTokens: 2 });
  const [url, options] = mock.mock.calls[0] as any;
  expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  expect(options.headers['x-goog-api-key']).toBe('gemini-secret');
  expect(JSON.parse(options.body).systemInstruction.parts[0].text).toBe('Be brief');
});

test('Groq adapter calls the free-tier compatible chat endpoint', async () => {
  const mock = jest.fn(async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'Hello' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }) }));
  global.fetch = mock as any;
  expect(await makeProviders(config).groq.complete(request)).toMatchObject({ provider: 'groq', model: 'qwen/qwen3.8-27b', inputTokens: 7, outputTokens: 3 });
  const [url, options] = mock.mock.calls[0] as any;
  expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
  expect(options.headers.authorization).toBe('Bearer groq-secret');
  expect(JSON.parse(options.body)).toMatchObject({ model: 'qwen/qwen3.8-27b', max_completion_tokens: 20, stream: false });
});

test('provider 400 does not retry', async () => {
  const mock = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 'bad_request', message: 'bad request' } }) })); global.fetch = mock as any;
  await expect(makeProviders(config).groq.complete(request)).rejects.toMatchObject({ fallbackEligible: false, httpStatus: 400 });
  expect(mock).toHaveBeenCalledTimes(1);
});

test('Groq 401 is fallback eligible without retry', async () => {
  const mock = jest.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: { code: 'invalid_api_key', message: 'key is secret-value' } }) })); global.fetch = mock as any;
  await expect(makeProviders(config).groq.complete(request)).rejects.toMatchObject({ fallbackEligible: true, httpStatus: 401, providerCode: 'invalid_api_key', message: 'HTTP 401 invalid_api_key: authentication rejected' });
  expect(mock).toHaveBeenCalledTimes(1);
});

test('Gemini 404 reports safe model access detail without leaking provider body', async () => {
  const mock = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({ error: { status: 'NOT_FOUND', message: 'This model is no longer available to new users; secret-value' } }) })); global.fetch = mock as any;
  await expect(makeProviders(config).gemini.complete(request)).rejects.toMatchObject({ fallbackEligible: true, httpStatus: 404, providerCode: 'NOT_FOUND', message: 'HTTP 404 NOT_FOUND: model unavailable to new users' });
  expect(mock).toHaveBeenCalledTimes(1);
});

test('provider timeout and network failure are retryable without exposing request data', async () => {
  const mock = jest.fn(async () => { throw new Error('socket failed: secret-value'); });
  global.fetch = mock as any;
  await expect(makeProviders(config).groq.complete(request)).rejects.toMatchObject({ fallbackEligible: true, message: 'Provider timeout or network failure' });
  expect(mock).toHaveBeenCalledTimes(2);
});
