import { loadConfig } from '../src/config';

test('Groq-only configuration needs no Gemini key', () => {
  const config = loadConfig({ DATABASE_URL: 'postgresql://localhost/test', ADMIN_SECRET: 'x'.repeat(32), GROQ_API_KEY: 'groq-test', GROQ_INPUT_USD_PER_MILLION: '0.17', GROQ_OUTPUT_USD_PER_MILLION: '0.36', INR_PER_USD: '85' });
  expect(config.PRIMARY_PROVIDER).toBe('groq');
  expect(config.SECONDARY_PROVIDER).toBeUndefined();
  expect(config.GROQ_MODEL).toBe('qwen/qwen3.8-27b');
});
