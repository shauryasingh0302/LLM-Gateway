import { z } from "zod";
import type { Config } from "./config";
import type { ChatRequest } from "./lib";

export type ProviderName = "groq" | "gemini";
export type ProviderResult = {
    provider: ProviderName;
    model: string;
    content: string;
    inputTokens: number;
    outputTokens: number;
};
export class ProviderError extends Error {
    constructor(
        public fallbackEligible: boolean,
        message: string,
        public httpStatus?: number,
        public providerCode?: string,
    ) {
        super(message);
    }
}
export type Provider = {
    name: ProviderName;
    model: string;
    complete(request: ChatRequest): Promise<ProviderResult>;
};

const groqResponse = z.object({
    choices: z
        .array(
            z.object({ message: z.object({ content: z.string().nullable() }) }),
        )
        .min(1),
    usage: z.object({
        prompt_tokens: z.number().int().nonnegative(),
        completion_tokens: z.number().int().nonnegative(),
    }),
});
const geminiResponse = z.object({
    candidates: z
        .array(
            z.object({
                content: z.object({
                    parts: z.array(z.object({ text: z.string().optional() })),
                }),
            }),
        )
        .min(1),
    usageMetadata: z.object({
        promptTokenCount: z.number().int().nonnegative(),
        candidatesTokenCount: z.number().int().nonnegative(),
    }),
});

async function postJson(
    url: string,
    apiKey: string,
    body: unknown,
    timeoutMs: number,
    gemini = false,
): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(gemini
                        ? { "x-goog-api-key": apiKey }
                        : { authorization: `Bearer ${apiKey}` }),
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!response.ok) {
                const retryable =
                    response.status === 429 || response.status >= 500;
                const fallbackEligible =
                    retryable ||
                    response.status === 401 ||
                    response.status === 403 ||
                    response.status === 404;

                // Only retain allowlisted status information. Provider messages can
                // contain request data or credentials, so never forward them raw.
                let payload: unknown;
                try { payload = await response.json(); } catch { payload = undefined; }
                const providerError = typeof payload === "object" && payload !== null && "error" in payload
                    ? (payload as { error?: unknown }).error : undefined;
                const detail = typeof providerError === "object" && providerError !== null
                    ? providerError as { status?: unknown; code?: unknown; message?: unknown }
                    : undefined;
                const rawCode = typeof detail?.status === "string" ? detail.status
                    : typeof detail?.code === "string" ? detail.code : undefined;
                const code = rawCode && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(rawCode) ? rawCode : undefined;
                const reason = response.status === 401 ? "authentication rejected"
                    : response.status === 403 ? "access denied"
                    : response.status === 404 && typeof detail?.message === "string" && /no longer available to new users/i.test(detail.message) ? "model unavailable to new users"
                    : response.status === 404 ? "model or endpoint unavailable"
                    : response.status === 429 ? "rate limited"
                    : response.status >= 500 ? "provider unavailable" : "request rejected";

                if (retryable && attempt === 0) {
                    await new Promise((resolve) => setTimeout(resolve, 150));
                    continue;
                }

                throw new ProviderError(
                    fallbackEligible,
                    `HTTP ${response.status}${code ? ` ${code}` : ""}: ${reason}`,
                    response.status,
                    code,
                );
            }
            return await response.json();
        } catch (error) {
            if (error instanceof ProviderError) throw error;
            if (attempt === 0) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                continue;
            }
            throw new ProviderError(
                true,
                "Provider timeout or network failure",
            );
        }
    }
    throw new ProviderError(true, "Provider unavailable");
}

export function makeProviders(config: Config): Record<ProviderName, Provider> {
    return {
        groq: {
            name: "groq",
            model: config.GROQ_MODEL,
            async complete(request) {
                const data = groqResponse.safeParse(
                    await postJson(
                        "https://api.groq.com/openai/v1/chat/completions",
                        config.GROQ_API_KEY!,
                        {
                            model: config.GROQ_MODEL,
                            messages: request.messages,
                            max_completion_tokens: request.max_output_tokens,
                            stream: false,
                        },
                        config.PROVIDER_TIMEOUT_MS,
                    ),
                );
                if (!data.success || !data.data.choices[0].message.content)
                    throw new ProviderError(
                        true,
                        "Provider returned an incomplete response",
                    );
                return {
                    provider: "groq",
                    model: config.GROQ_MODEL,
                    content: data.data.choices[0].message.content,
                    inputTokens: data.data.usage.prompt_tokens,
                    outputTokens: data.data.usage.completion_tokens,
                };
            },
        },
        gemini: {
            name: "gemini",
            model: config.GEMINI_MODEL,
            async complete(request) {
                const system = request.messages
                    .filter((m) => m.role === "system")
                    .map((m) => m.content)
                    .join("\n");
                const contents = request.messages
                    .filter((m) => m.role !== "system")
                    .map((m) => ({
                        role: m.role === "assistant" ? "model" : "user",
                        parts: [{ text: m.content }],
                    }));
                if (!contents.length)
                    throw new ProviderError(
                        false,
                        "Gemini requires a user or assistant message",
                    );
                const data = geminiResponse.safeParse(
                    await postJson(
                        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`,
                        config.GEMINI_API_KEY!,
                        {
                            contents,
                            ...(system
                                ? {
                                      systemInstruction: {
                                          parts: [{ text: system }],
                                      },
                                  }
                                : {}),
                            generationConfig: {
                                maxOutputTokens: request.max_output_tokens,
                            },
                        },
                        config.PROVIDER_TIMEOUT_MS,
                        true,
                    ),
                );
                const content = data.success
                    ? data.data.candidates[0].content.parts
                          .map((p) => p.text || "")
                          .join("")
                    : "";
                if (!data.success || !content)
                    throw new ProviderError(
                        true,
                        "Provider returned an incomplete response",
                    );
                return {
                    provider: "gemini",
                    model: config.GEMINI_MODEL,
                    content,
                    inputTokens: data.data.usageMetadata.promptTokenCount,
                    outputTokens: data.data.usageMetadata.candidatesTokenCount,
                };
            },
        },
    };
}
