import { pgTable, uuid, varchar, boolean, timestamp, numeric, integer, index, uniqueIndex } from 'drizzle-orm/pg-core';

export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 100 }).notNull(),
  keyHash: varchar('key_hash', { length: 64 }).notNull(),
  enabled: boolean('enabled').notNull().default(true),
  currency: varchar('currency', { length: 3 }).notNull(),
  budget: numeric('budget', { precision: 18, scale: 8 }).notNull(),
  spent: numeric('spent', { precision: 18, scale: 8 }).notNull().default('0'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('api_keys_hash_idx').on(t.keyHash)]);

export const usageLogs = pgTable('usage_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  keyId: uuid('key_id').notNull().references(() => apiKeys.id),
  provider: varchar('provider', { length: 20 }).notNull(),
  model: varchar('model', { length: 100 }).notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  totalTokens: integer('total_tokens').notNull(),
  estimatedCost: numeric('estimated_cost', { precision: 18, scale: 8 }).notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  status: varchar('status', { length: 20 }).notNull(),
  durationMs: integer('duration_ms').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('usage_key_time_idx').on(t.keyId, t.createdAt), index('usage_provider_model_idx').on(t.provider, t.model)]);
