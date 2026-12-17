import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import { z } from 'zod';

export class HttpError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
export const hashKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');
export const newKey = () => `gw_${crypto.randomBytes(32).toString('base64url')}`;
export const money = (n: Decimal.Value) => new Decimal(n).toDecimalPlaces(8, Decimal.ROUND_UP).toFixed(8);
export const keyCreateSchema = z.object({ name: z.string().trim().min(1).max(100), budget: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/).refine(v => new Decimal(v).gt(0)), currency: z.enum(['USD','INR']) }).strict();
export const keyUpdateSchema = z.object({ enabled: z.boolean().optional(), budget: keyCreateSchema.shape.budget.optional() }).strict().refine(v => Object.keys(v).length > 0);
export const chatSchema = z.object({ messages: z.array(z.object({ role: z.enum(['system','user','assistant']), content: z.string().min(1).max(16000) }).strict()).min(1).max(20), max_output_tokens: z.number().int().min(1).max(2048).default(512), provider: z.enum(['groq','gemini']).optional() }).strict();
export type ChatRequest = z.infer<typeof chatSchema>;
