import crypto from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import { desc, eq, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import pino from 'pino';
import { z } from 'zod';
import type { Config } from './config';
import type { makeDb } from './db';
import { apiKeys, usageLogs } from './db/schema';
import { chatSchema, hashKey, HttpError, keyCreateSchema, keyUpdateSchema, money, newKey } from './lib';
import type { Provider, ProviderName } from './providers';
import { GatewayService } from './services/gateway';

type Db = ReturnType<typeof makeDb>['db'];
const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { Promise.resolve(fn(req,res)).catch(next); };
const uuid = z.uuid();
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0) }).strict();
function safeKey(key: typeof apiKeys.$inferSelect) { const { keyHash, ...rest } = key; return rest; }
export function createApp(db: Db, config: Config, providers: Record<ProviderName, Provider>) {
  const app = express();
  const logger = pino({ level: config.LOG_LEVEL, redact: ['req.headers.authorization','req.headers.x-admin-secret','*.apiKey','*.key'] });
  const gateway = new GatewayService(db, config, providers);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));
  app.use((req,res,next) => { const started = Date.now(); res.on('finish', () => logger.info({ method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - started }, 'request')); next(); });
  const admin = (req: Request, _res: Response, next: NextFunction) => {
    const supplied = req.header('x-admin-secret') || '';
    const a = crypto.createHash('sha256').update(supplied).digest();
    const b = crypto.createHash('sha256').update(config.ADMIN_SECRET).digest();
    if (!supplied || !crypto.timingSafeEqual(a,b)) return next(new HttpError(401,'UNAUTHORIZED','Admin secret required'));
    next();
  };
  app.get('/health', asyncRoute(async (_req,res) => { await db.execute(sql`select 1`); res.json({ status: 'ok' }); }));
  app.post('/v1/chat/completions', asyncRoute(async (req,res) => {
    const auth = req.header('authorization') || '';
    if (!/^Bearer gw_[A-Za-z0-9_-]{43}$/.test(auth)) throw new HttpError(401,'INVALID_API_KEY','Gateway bearer key required');
    const body = chatSchema.parse(req.body);
    res.json(await gateway.complete(auth.slice(7), body));
  }));
  app.use('/api', admin);
  app.post('/api/keys', asyncRoute(async (req,res) => {
    const body = keyCreateSchema.parse(req.body);
    const raw = newKey();
    const [key] = await db.insert(apiKeys).values({ name: body.name, keyHash: hashKey(raw), currency: body.currency, budget: money(body.budget) }).returning();
    res.status(201).json({ ...safeKey(key), apiKey: raw });
  }));
  app.get('/api/keys', asyncRoute(async (_req,res) => { res.json((await db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt))).map(safeKey)); }));
  app.patch('/api/keys/:id', asyncRoute(async (req,res) => {
    const id = uuid.parse(req.params.id); const body = keyUpdateSchema.parse(req.body);
    const [key] = await db.update(apiKeys).set({ ...(body.enabled !== undefined ? { enabled: body.enabled } : {}), ...(body.budget !== undefined ? { budget: money(body.budget) } : {}), updatedAt: new Date() }).where(eq(apiKeys.id,id)).returning();
    if (!key) throw new HttpError(404,'NOT_FOUND','Key not found');
    res.json(safeKey(key));
  }));
  app.delete('/api/keys/:id', asyncRoute(async (req,res) => {
    const [key] = await db.update(apiKeys).set({ enabled: false, updatedAt: new Date() }).where(eq(apiKeys.id,uuid.parse(req.params.id))).returning();
    if (!key) throw new HttpError(404,'NOT_FOUND','Key not found');
    res.status(204).end();
  }));
  app.get('/api/usage', asyncRoute(async (req,res) => {
    const q = listQuery.parse(req.query);
    res.json(await db.select().from(usageLogs).orderBy(desc(usageLogs.createdAt)).limit(q.limit).offset(q.offset));
  }));
  app.get('/api/usage/:keyId', asyncRoute(async (req,res) => {
    const keyId = uuid.parse(req.params.keyId); const q = listQuery.parse(req.query);
    res.json(await db.select().from(usageLogs).where(eq(usageLogs.keyId,keyId)).orderBy(desc(usageLogs.createdAt)).limit(q.limit).offset(q.offset));
  }));
  app.get('/api/usage/:keyId/summary', asyncRoute(async (req,res) => {
    const keyId = uuid.parse(req.params.keyId);
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.id,keyId));
    if (!key) throw new HttpError(404,'NOT_FOUND','Key not found');
    const groups = await db.select({ provider: usageLogs.provider, model: usageLogs.model, requests: sql<number>`count(*)::int`, inputTokens: sql<number>`coalesce(sum(${usageLogs.inputTokens}),0)::int`, outputTokens: sql<number>`coalesce(sum(${usageLogs.outputTokens}),0)::int`, estimatedCost: sql<string>`coalesce(sum(${usageLogs.estimatedCost}),0)::text` }).from(usageLogs).where(eq(usageLogs.keyId,keyId)).groupBy(usageLogs.provider,usageLogs.model);
    res.json({ key: safeKey(key), remaining: money(Decimal.max(0,new Decimal(key.budget).minus(key.spent))), byProviderModel: groups });
  }));
  app.use((_req,_res,next) => next(new HttpError(404,'NOT_FOUND','Route not found')));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', details: error.issues } });
    if (error instanceof HttpError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    if (error instanceof Error && 'type' in error && error.type === 'entity.too.large') return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 64kb' } });
    if (error instanceof SyntaxError && 'body' in error) return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Invalid JSON body' } });
    logger.error({ err: error }, 'unhandled error');
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
  return app;
}
