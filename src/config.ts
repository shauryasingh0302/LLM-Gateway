import 'dotenv/config';
import { z } from 'zod';

const provider = z.enum(['groq', 'gemini']);
const schema = z.object({
  DATABASE_URL: z.string().min(1), ADMIN_SECRET: z.string().min(32),
  GROQ_API_KEY: z.string().optional(), GEMINI_API_KEY: z.string().optional(),
  PRIMARY_PROVIDER: provider.default('groq'), SECONDARY_PROVIDER: provider.optional(),
  GROQ_MODEL: z.string().default('qwen/qwen3.8-27b'), GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GROQ_INPUT_USD_PER_MILLION: z.string(), GROQ_OUTPUT_USD_PER_MILLION: z.string(),
  GEMINI_INPUT_USD_PER_MILLION: z.string().default('0.30'), GEMINI_OUTPUT_USD_PER_MILLION: z.string().default('2.50'),
  INR_PER_USD: z.string(), PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(12000),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000), LOG_LEVEL: z.string().default('info'),
});
export type Config = z.infer<typeof schema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = schema.parse(env);
  for (const field of ['GROQ_INPUT_USD_PER_MILLION','GROQ_OUTPUT_USD_PER_MILLION','GEMINI_INPUT_USD_PER_MILLION','GEMINI_OUTPUT_USD_PER_MILLION','INR_PER_USD'] as const) {
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(config[field]) || Number(config[field]) <= 0) throw new Error(`Invalid ${field}`);
  }
  if (!config[`${config.PRIMARY_PROVIDER.toUpperCase()}_API_KEY` as 'GROQ_API_KEY' | 'GEMINI_API_KEY']) throw new Error('Primary provider key missing');
  if (config.SECONDARY_PROVIDER && config.SECONDARY_PROVIDER !== config.PRIMARY_PROVIDER && !config[`${config.SECONDARY_PROVIDER.toUpperCase()}_API_KEY` as 'GROQ_API_KEY' | 'GEMINI_API_KEY']) throw new Error('Secondary provider key missing');
  return config;
}
