import Decimal from 'decimal.js';
import { eq } from 'drizzle-orm';
import { apiKeys, usageLogs } from '../db/schema';
import type { makeDb } from '../db';
import type { Config } from '../config';
import { ChatRequest, HttpError, hashKey, money } from '../lib';
import { Provider, ProviderError, ProviderName, ProviderResult } from '../providers';

type Db = ReturnType<typeof makeDb>['db'];
export class GatewayService {
  constructor(private db: Db, private config: Config, private providers: Record<ProviderName, Provider>) {}
  private rate(name: ProviderName, type: 'INPUT' | 'OUTPUT') { return new Decimal(this.config[`${name.toUpperCase()}_${type}_USD_PER_MILLION` as keyof Config] as string); }
  private inCurrency(usd: Decimal, currency: string) { return currency === 'INR' ? usd.mul(this.config.INR_PER_USD) : usd; }
  private cost(result: ProviderResult, currency: string) { return this.inCurrency(this.rate(result.provider,'INPUT').mul(result.inputTokens).plus(this.rate(result.provider,'OUTPUT').mul(result.outputTokens)).div(1_000_000), currency); }
  private reserve(request: ChatRequest, names: ProviderName[], currency: string) {
    // UTF-8 bytes plus a large structural allowance bound the preflight estimate.
    // Rates use the most expensive eligible provider so fallback cannot bypass the check.
    const inputBound = Buffer.byteLength(JSON.stringify(request.messages), 'utf8') * 4 + 1000;
    const input = Decimal.max(...names.map(n => this.rate(n,'INPUT')));
    const output = Decimal.max(...names.map(n => this.rate(n,'OUTPUT')));
    return this.inCurrency(input.mul(inputBound).plus(output.mul(request.max_output_tokens)).div(1_000_000), currency);
  }
  async complete(rawKey: string, request: ChatRequest) {
    const names: ProviderName[] = request.provider ? [request.provider] : [this.config.PRIMARY_PROVIDER, ...(this.config.SECONDARY_PROVIDER && this.config.SECONDARY_PROVIDER !== this.config.PRIMARY_PROVIDER ? [this.config.SECONDARY_PROVIDER] : [])];
    if (names.some(n => !this.config[`${n.toUpperCase()}_API_KEY` as 'GROQ_API_KEY' | 'GEMINI_API_KEY'])) throw new HttpError(400, 'PROVIDER_UNAVAILABLE', 'Requested provider is not configured');
    return this.db.transaction(async tx => {
      // Row lock is held until the provider call, spend update and log all finish.
      const [key] = await tx.select().from(apiKeys).where(eq(apiKeys.keyHash, hashKey(rawKey))).for('update');
      if (!key || !key.enabled) throw new HttpError(401, 'INVALID_API_KEY', 'Invalid or disabled API key');
      if (new Decimal(key.spent).plus(this.reserve(request, names, key.currency)).gt(key.budget)) throw new HttpError(402, 'BUDGET_EXCEEDED', 'Insufficient remaining budget for this request');
      let result: ProviderResult | undefined;
      const failures: string[] = [];
      const started = Date.now();
      for (const name of names) {
        try { result = await this.providers[name].complete(request); break; }
        catch (error) {
          const failure = error instanceof ProviderError ? error : new ProviderError(true, 'Provider unavailable');
          failures.push(`${name}: ${failure.message}`);
          if (!failure.fallbackEligible) break;
        }
      }
      if (!result) throw new HttpError(502, 'PROVIDER_FAILED', `Provider request failed (${failures.join('; ')})`);
      const cost = this.cost(result, key.currency);
      // If actual metering exceeds the conservative estimate, account for it anyway.
      // This should be exceptional; keeping the log accurate is preferable to hiding a charge.
      const spent = new Decimal(key.spent).plus(cost);
      await tx.update(apiKeys).set({ spent: money(spent), updatedAt: new Date() }).where(eq(apiKeys.id, key.id));
      await tx.insert(usageLogs).values({ keyId: key.id, provider: result.provider, model: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, totalTokens: result.inputTokens + result.outputTokens, estimatedCost: money(cost), currency: key.currency, status: 'success', durationMs: Date.now() - started });
      return { id: crypto.randomUUID(), provider: result.provider, model: result.model, message: { role: 'assistant' as const, content: result.content }, usage: { input_tokens: result.inputTokens, output_tokens: result.outputTokens, total_tokens: result.inputTokens + result.outputTokens, estimated_cost: money(cost), currency: key.currency } };
    });
  }
}
