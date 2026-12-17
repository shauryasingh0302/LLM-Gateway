import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app';
import { GatewayService } from '../src/services/gateway';
import { hashKey, newKey } from '../src/lib';
import { ProviderError, type Provider } from '../src/providers';
import type { Config } from '../src/config';
import { apiKeys, usageLogs } from '../src/db/schema';

const config = { DATABASE_URL: 'postgres://test', ADMIN_SECRET: 'a'.repeat(32), PRIMARY_PROVIDER: 'groq', SECONDARY_PROVIDER: 'gemini', GROQ_API_KEY: 'test', GEMINI_API_KEY: 'test', GROQ_MODEL: 'groq-test', GEMINI_MODEL: 'gemini-test', GROQ_INPUT_USD_PER_MILLION: '1', GROQ_OUTPUT_USD_PER_MILLION: '1', GEMINI_INPUT_USD_PER_MILLION: '1', GEMINI_OUTPUT_USD_PER_MILLION: '1', INR_PER_USD: '85', PROVIDER_TIMEOUT_MS: 1000, PORT: 3000, LOG_LEVEL: 'silent' } as Config;
const body = { messages: [{ role: 'user' as const, content: 'Hello' }], max_output_tokens: 20 };
const result = { provider: 'groq' as const, model: 'groq-test', content: 'Hi', inputTokens: 10, outputTokens: 5 };

// Small in-memory transaction double: same-key calls queue, mirroring the row-lock contract.
function fixture(budget = '1.00000000') {
  const raw = newKey();
  const key: any = { id: crypto.randomUUID(), name: 'test', keyHash: hashKey(raw), currency: 'USD', budget, spent: '0', enabled: true, createdAt: new Date(), updatedAt: new Date() };
  const logs: any[] = [];
  let gate = Promise.resolve();
  const db: any = {
    transaction: async (run: any) => { const prior = gate; let release!: () => void; gate = new Promise<void>(r => { release = r; }); await prior; try { return await run(db); } finally { release(); } },
    select: () => ({ from: (table: any) => ({ where: () => ({ for: async () => [key], orderBy: () => ({ limit: () => ({ offset: async () => logs }) }), then: (resolve: any) => resolve(table === apiKeys ? [key] : logs) }), orderBy: () => ({ limit: () => ({ offset: async () => logs }), then: (resolve: any) => resolve([key]) }) }) }),
    update: () => ({ set: (values: any) => ({ where: () => ({ returning: async () => [Object.assign(key, values)], then: (resolve: any) => resolve([Object.assign(key, values)]) }) }) }),
    insert: (table: any) => ({ values: (values: any) => ({ returning: async () => { const record = { id: crypto.randomUUID(), ...values, createdAt: new Date(), spent: '0', enabled: true }; Object.assign(key, record); return [record]; }, then: (resolve: any) => { if (table === usageLogs) logs.push(values); resolve(undefined); } }) }),
    execute: async () => [],
  };
  const good: Provider = { name: 'groq', model: 'groq-test', complete: jest.fn(async () => result) };
  const fallback: Provider = { name: 'gemini', model: 'gemini-test', complete: jest.fn(async () => ({ provider: 'gemini' as const, model: 'gemini-test', content: 'Gemini answer', inputTokens: 4, outputTokens: 2 })) };
  const providers: any = { groq: good, gemini: fallback };
  return { raw, key, logs, db, providers, good, fallback };
}

describe('gateway', () => {
  test('key generation and hashing', () => { const a = newKey(), b = newKey(); expect(a).not.toBe(b); expect(a).toMatch(/^gw_[A-Za-z0-9_-]{43}$/); expect(hashKey(a)).toMatch(/^[a-f0-9]{64}$/); expect(hashKey(a)).not.toContain(a); });
  test('admin auth, request validation, and invalid key', async () => {
    const f = fixture(); const app = createApp(f.db, config, f.providers);
    expect((await request(app).get('/api/keys')).status).toBe(401);
    expect((await request(app).post('/v1/chat/completions').send(body)).status).toBe(401);
    expect((await request(app).post('/v1/chat/completions').set('Authorization',`Bearer ${f.raw}`).send({ messages: [] })).status).toBe(400);
    f.key.enabled = false;
    expect((await request(app).post('/v1/chat/completions').set('Authorization',`Bearer ${f.raw}`).send(body)).status).toBe(401);
  });
  test('admin can create a key and the raw value is returned once', async () => {
    const f = fixture(); const app = createApp(f.db, config, f.providers);
    const created = await request(app).post('/api/keys').set('x-admin-secret',config.ADMIN_SECRET).send({ name: 'demo', currency: 'USD', budget: '1.00' });
    expect(created.status).toBe(201);
    expect(created.body.apiKey).toMatch(/^gw_/);
    expect(f.key.keyHash).toBe(hashKey(created.body.apiKey));
    const listed = await request(app).get('/api/keys').set('x-admin-secret',config.ADMIN_SECRET);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(created.body.apiKey);
    expect(JSON.stringify(listed.body)).not.toContain(f.key.keyHash);
  });
  test('successful call records usage and blocks exhausted budget', async () => {
    const f = fixture('0.00117000'); const service = new GatewayService(f.db, config, f.providers);
    const response = await service.complete(f.raw, body);
    expect(response.message.content).toBe('Hi'); expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toMatchObject({ provider: 'groq', inputTokens: 10, outputTokens: 5, status: 'success' });
    await expect(service.complete(f.raw, body)).rejects.toMatchObject({ status: 402, code: 'BUDGET_EXCEEDED' });
    expect(f.good.complete).toHaveBeenCalledTimes(1);
  });
  test('concurrent requests recheck after the first commits', async () => {
    const f = fixture('0.00117000'); const service = new GatewayService(f.db, config, f.providers);
    const results = await Promise.allSettled([service.complete(f.raw, body), service.complete(f.raw, body)]);
    expect(results.map(x => x.status)).toEqual(['fulfilled','rejected']);
    expect(f.logs).toHaveLength(1);
  });
  test('transient primary failure falls back, permanent failure stops', async () => {
    const f = fixture(); const service = new GatewayService(f.db, config, f.providers);
    (f.good.complete as jest.Mock).mockRejectedValueOnce(new ProviderError(true,'timeout'));
    expect((await service.complete(f.raw, body)).provider).toBe('gemini');
    (f.good.complete as jest.Mock).mockRejectedValueOnce(new ProviderError(false,'bad request'));
    await expect(service.complete(f.raw, body)).rejects.toMatchObject({ status: 502 });
    expect(f.fallback.complete).toHaveBeenCalledTimes(1);
  });
  test('Groq 401 falls back to Gemini and records Gemini usage and cost', async () => {
    const f = fixture(); const service = new GatewayService(f.db, config, f.providers);
    (f.good.complete as jest.Mock).mockRejectedValueOnce(new ProviderError(true, 'HTTP 401: authentication rejected', 401));
    const response = await service.complete(f.raw, body);
    expect(response).toMatchObject({ provider: 'gemini', model: 'gemini-test', message: { content: 'Gemini answer' }, usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6, estimated_cost: '0.00000600', currency: 'USD' } });
    expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toMatchObject({ provider: 'gemini', model: 'gemini-test', inputTokens: 4, outputTokens: 2, totalTokens: 6, estimatedCost: '0.00000600', status: 'success' });
    expect(f.key.spent).toBe('0.00000600');
  });
  test('Gemini failure after Groq failure reports both safely and does not log success', async () => {
    const f = fixture(); const service = new GatewayService(f.db, config, f.providers);
    (f.good.complete as jest.Mock).mockRejectedValueOnce(new ProviderError(true, 'HTTP 401: authentication rejected', 401));
    (f.fallback.complete as jest.Mock).mockRejectedValueOnce(new ProviderError(true, 'HTTP 404 NOT_FOUND: model unavailable to new users', 404, 'NOT_FOUND'));
    await expect(service.complete(f.raw, body)).rejects.toMatchObject({ status: 502, code: 'PROVIDER_FAILED', message: expect.stringMatching(/groq: HTTP 401.*gemini: HTTP 404 NOT_FOUND/) });
    expect(f.logs).toHaveLength(0);
    expect(f.key.spent).toBe('0');
  });
});
