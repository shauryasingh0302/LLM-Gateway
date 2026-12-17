import request from 'supertest';
import Decimal from 'decimal.js';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { makeDb } from '../src/db';
import { apiKeys, usageLogs } from '../src/db/schema';
import { hashKey, money, newKey } from '../src/lib';
import type { Provider, ProviderName, ProviderResult } from '../src/providers';
import { GatewayService } from '../src/services/gateway';

const config = loadConfig({
  ...process.env,
  PRIMARY_PROVIDER: 'groq',
  SECONDARY_PROVIDER: 'gemini',
  GROQ_API_KEY: 'mocked-in-integration-test',
  GEMINI_API_KEY: 'mocked-in-integration-test',
  GROQ_INPUT_USD_PER_MILLION: '1',
  GROQ_OUTPUT_USD_PER_MILLION: '1',
  GEMINI_INPUT_USD_PER_MILLION: '1',
  GEMINI_OUTPUT_USD_PER_MILLION: '1',
  INR_PER_USD: '85',
  LOG_LEVEL: 'silent',
});
const { db, pool } = makeDb(config);
const body = { messages: [{ role: 'user', content: 'concurrency probe' }], max_output_tokens: 20, provider: 'groq' };
const inputTokens = Buffer.byteLength(JSON.stringify(body.messages), 'utf8') * 4 + 1000;
const cost = money(new Decimal(inputTokens + body.max_output_tokens).div(1_000_000));
const result: ProviderResult = { provider: 'groq', model: 'integration-model', content: 'OK', inputTokens, outputTokens: body.max_output_tokens };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, ms = 10000): Promise<T> {
  let timer!: NodeJS.Timeout;
  try { return await Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('Concurrent operation timed out')), ms); })]); }
  finally { clearTimeout(timer); }
}

async function createKey(currency = 'USD', budget = cost) {
  const raw = newKey();
  const [row] = await db.insert(apiKeys).values({ name: 'integration-concurrency', keyHash: hashKey(raw), currency, budget }).returning();
  return { id: row.id, raw };
}

async function cleanup(ids: string[]) {
  for (const id of ids) {
    await db.delete(usageLogs).where(eq(usageLogs.keyId, id));
    await db.delete(apiKeys).where(eq(apiKeys.id, id));
  }
}

afterAll(async () => { await pool.end(); });

test('one same-key request succeeds, one gets 402, and PostgreSQL holds a row lock', async () => {
  const key = await createKey();
  const entered = deferred(); const release = deferred();
  const complete = jest.fn(async () => { entered.resolve(); await release.promise; return result; });
  const providers = { groq: { name: 'groq', model: result.model, complete }, gemini: { name: 'gemini', model: 'unused', complete: jest.fn() } } as Record<ProviderName, Provider>;
  const app = createApp(db, config, providers);
  let responses: Promise<unknown> | undefined;
  try {
    // Supertest requests begin when awaited/thened, so start both explicitly.
    const first = request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${key.raw}`).send(body).then(r => r);
    const second = request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${key.raw}`).send(body).then(r => r);
    responses = Promise.allSettled([first, second]);
    await within(entered.promise);
    let lockError: unknown;
    try { await pool.query('select id from api_keys where id = $1 for update nowait', [key.id]); }
    catch (error) { lockError = error; }
    expect(lockError).toMatchObject({ code: '55P03' });
    expect(complete).toHaveBeenCalledTimes(1);
    release.resolve();
    const settled = await within(Promise.all([first, second]));
    expect(settled.map(r => r.status).sort()).toEqual([200, 402]);
    expect(settled.find(r => r.status === 402)?.body.error.code).toBe('BUDGET_EXCEEDED');
    expect(complete).toHaveBeenCalledTimes(1);
    const [stored] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    const logs = await db.select().from(usageLogs).where(eq(usageLogs.keyId, key.id));
    expect(stored.spent).toBe(cost);
    expect(new Decimal(stored.spent).lte(stored.budget)).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ status: 'success', provider: 'groq', inputTokens, outputTokens: body.max_output_tokens, estimatedCost: cost });
    expect(new Decimal(logs[0].estimatedCost).eq(stored.spent)).toBe(true);
  } finally {
    release.resolve();
    if (responses) await responses;
    await cleanup([key.id]);
  }
});

test('a different API key completes while the first key row is locked', async () => {
  const firstKey = await createKey(); const secondKey = await createKey();
  const entered = deferred(); const release = deferred();
  let calls = 0;
  const complete = jest.fn(async () => { calls += 1; if (calls === 1) { entered.resolve(); await release.promise; } return result; });
  const providers = { groq: { name: 'groq', model: result.model, complete }, gemini: { name: 'gemini', model: 'unused', complete: jest.fn() } } as Record<ProviderName, Provider>;
  const app = createApp(db, config, providers);
  let first: Promise<{ status: number }> | undefined; let second: Promise<{ status: number }> | undefined;
  try {
    first = request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${firstKey.raw}`).send(body).then(r => r);
    await within(entered.promise);
    second = request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${secondKey.raw}`).send(body).then(r => r);
    const otherResponse = await within(second);
    expect(otherResponse.status).toBe(200);
    expect(complete).toHaveBeenCalledTimes(2);
    release.resolve();
    const firstResponse = await within(first);
    expect(firstResponse.status).toBe(200);
    for (const key of [firstKey, secondKey]) {
      const [stored] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
      const logs = await db.select().from(usageLogs).where(eq(usageLogs.keyId, key.id));
      expect(stored.spent).toBe(cost);
      expect(logs).toHaveLength(1);
    }
  } finally {
    release.resolve();
    if (first) await Promise.allSettled([first, ...(second ? [second] : [])]);
    await cleanup([firstKey.id, secondKey.id]);
  }
});

test('admin auth, invalid IDs, malformed JSON, oversized bodies, and key secrecy', async () => {
  const key = await createKey();
  const providers = { groq: { name: 'groq', model: result.model, complete: jest.fn(async () => result) }, gemini: { name: 'gemini', model: 'unused', complete: jest.fn() } } as Record<ProviderName, Provider>;
  const app = createApp(db, config, providers);
  try {
    expect((await request(app).get('/api/keys')).status).toBe(401);
    expect((await request(app).get('/api/keys').set('x-admin-secret', 'wrong-secret')).status).toBe(401);
    const listing = await request(app).get('/api/keys').set('x-admin-secret', config.ADMIN_SECRET);
    expect(listing.status).toBe(200);
    const serialized = JSON.stringify(listing.body);
    expect(serialized).not.toContain(key.raw);
    expect(serialized).not.toContain(hashKey(key.raw));
    expect((await request(app).get('/api/usage/not-a-uuid').set('x-admin-secret', config.ADMIN_SECRET)).status).toBe(400);
    expect((await request(app).get(`/api/usage/${crypto.randomUUID()}/summary`).set('x-admin-secret', config.ADMIN_SECRET)).status).toBe(404);
    expect((await request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${key.raw}`).set('content-type', 'application/json').send('{bad-json')).status).toBe(400);
    const large = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(70000) }] });
    expect((await request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${key.raw}`).set('content-type', 'application/json').send(large)).status).toBe(413);
    await db.update(apiKeys).set({ enabled: false }).where(eq(apiKeys.id, key.id));
    expect((await request(app).post('/v1/chat/completions').set('Authorization', `Bearer ${key.raw}`).send(body)).status).toBe(401);
    expect((await request(app).post('/v1/chat/completions').set('Authorization', 'Bearer gw_invalid').send(body)).status).toBe(401);
  } finally { await cleanup([key.id]); }
});

test('usage summary aggregates provider/model rows and INR cost uses Decimal conversion', async () => {
  const usdKey = await createKey('USD', '10');
  const inrCost = money(new Decimal(result.inputTokens + result.outputTokens).div(1_000_000).mul(85));
  const inrKey = await createKey('INR', '10');
  const geminiResult: ProviderResult = { provider: 'gemini', model: 'gemini-integration-model', content: 'GEMINI', inputTokens: 4, outputTokens: 2 };
  const providers = { groq: { name: 'groq', model: result.model, complete: jest.fn(async () => result) }, gemini: { name: 'gemini', model: geminiResult.model, complete: jest.fn(async () => geminiResult) } } as Record<ProviderName, Provider>;
  const service = new GatewayService(db, config, providers);
  try {
    const usdResponse = await service.complete(usdKey.raw, body as any);
    const geminiResponse = await service.complete(usdKey.raw, { ...body, provider: 'gemini' } as any);
    const inrResponse = await service.complete(inrKey.raw, body as any);
    expect(usdResponse.usage.currency).toBe('USD');
    expect(geminiResponse.provider).toBe('gemini');
    expect(inrResponse.usage.currency).toBe('INR');
    expect(inrResponse.usage.estimated_cost).toBe(inrCost);
    const app = createApp(db, config, providers);
    const summary = await request(app).get(`/api/usage/${usdKey.id}/summary`).set('x-admin-secret', config.ADMIN_SECRET);
    expect(summary.status).toBe(200);
    const geminiCost = money(new Decimal(geminiResult.inputTokens + geminiResult.outputTokens).div(1_000_000));
    expect(summary.body.remaining).toBe(money(new Decimal(10).minus(cost).minus(geminiCost)));
    expect(summary.body.byProviderModel).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'groq', model: result.model, requests: 1, inputTokens: result.inputTokens, outputTokens: result.outputTokens, estimatedCost: cost }),
      expect.objectContaining({ provider: 'gemini', model: geminiResult.model, requests: 1, inputTokens: geminiResult.inputTokens, outputTokens: geminiResult.outputTokens, estimatedCost: geminiCost }),
    ]));
  } finally { await cleanup([usdKey.id, inrKey.id]); }
});
