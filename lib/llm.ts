import { getGemini, getChatModel } from "./embeddings";

export type LlmProvider = "gemini" | "openai";

export type GenerateWithFallbackOptions = {
  prompt: string;
  /** Ask for JSON-shaped output (Gemini responseMimeType / OpenAI json_object). */
  json?: boolean;
  temperature?: number;
};

export type GenerateWithFallbackResult = {
  text: string;
  provider: LlmProvider;
  viaFallback: boolean;
};

export class ProviderUnavailableError extends Error {
  readonly attempts: string[];

  constructor(message: string, attempts: string[]) {
    super(message);
    this.name = "ProviderUnavailableError";
    this.attempts = attempts;
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Classify Gemini / Google API errors that merit retry or OpenAI fallback. */
export function isRetryableGeminiError(err: unknown): boolean {
  return (
    isTransientGeminiError(err) ||
    isGeminiModelNotFound(err) ||
    isGeminiTimeout(err)
  );
}

/** Our own 20 s deadline fired (see withDeadline). Retrying would just burn another 20 s. */
export function isGeminiTimeout(err: unknown): boolean {
  return errorMessage(err).toLowerCase().includes("gemini timed out after");
}

export function isTransientGeminiError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("service unavailable") ||
    msg.includes("high demand") ||
    msg.includes("unavailable") ||
    msg.includes("overloaded") ||
    msg.includes("resource_exhausted") ||
    msg.includes("resource exhausted") ||
    msg.includes("too many requests")
  );
}

export function isGeminiModelNotFound(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes("404") ||
    msg.includes("not found") ||
    msg.includes("not_found") ||
    msg.includes("is not supported") ||
    msg.includes("unknown model")
  );
}

function getOpenAiModel(): string {
  return process.env.OPENAI_MODEL?.trim() || "gpt-6-luna";
}

function withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} seconds.`));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const MODEL_CALL_MS = 20_000;

async function generateGemini(
  options: GenerateWithFallbackOptions,
): Promise<string> {
  const client = getGemini();
  const model = client.getGenerativeModel({
    model: getChatModel(),
    ...(options.json
      ? { generationConfig: { responseMimeType: "application/json" } }
      : {}),
  });
  const result = await withDeadline(
    model.generateContent(options.prompt),
    MODEL_CALL_MS,
    "Gemini",
  );
  return result.response.text()?.trim() ?? "";
}

async function generateOpenAi(
  options: GenerateWithFallbackOptions,
): Promise<string> {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) {
    throw new ProviderUnavailableError(
      "OPENAI_API_KEY is not set — cannot fall back from Gemini.",
      ["openai: skipped (no API key)"],
    );
  }

  const res = await withDeadline(
    fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: getOpenAiModel(),
        messages: [{ role: "user", content: options.prompt }],
        reasoning_effort: "none",
        temperature: options.temperature ?? 0.2,
        ...(options.json ? { response_format: { type: "json_object" } } : {}),
      }),
      signal: AbortSignal.timeout(MODEL_CALL_MS),
    }),
    MODEL_CALL_MS + 1000,
    "OpenAI",
  );

  const payload = (await res.json()) as {
    error?: { message?: string };
    choices?: { message?: { content?: string } }[];
  };

  if (!res.ok) {
    const detail = payload.error?.message ?? res.statusText;
    throw new Error(`OpenAI chat (${res.status}): ${detail}`);
  }

  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) {
    throw new Error("OpenAI returned an empty completion.");
  }
  return text;
}

/** Waits before Gemini attempts 2 and 3; 503 "high demand" spikes are short-lived. */
export const GEMINI_RETRY_DELAYS_MS: readonly number[] = [600, 1500];

export type GenerateWithFallbackDeps = {
  gemini?: (options: GenerateWithFallbackOptions) => Promise<string>;
  openai?: (options: GenerateWithFallbackOptions) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Gemini first (up to three tries with a short wait on transient 503/429),
 * then OpenAI when configured. A Gemini timeout skips straight to OpenAI,
 * because another try would burn another full deadline.
 * Non-retryable Gemini errors (bad request, auth) are not masked by fallback.
 */
export async function generateWithFallback(
  options: GenerateWithFallbackOptions,
  deps: GenerateWithFallbackDeps = {},
): Promise<GenerateWithFallbackResult> {
  const attempts: string[] = [];
  const gemini = deps.gemini ?? generateGemini;
  const openai = deps.openai ?? generateOpenAi;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  for (let attempt = 0; attempt <= GEMINI_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const text = await gemini(options);
      return { text, provider: "gemini", viaFallback: false };
    } catch (err) {
      attempts.push(`gemini: ${errorMessage(err)}`);
      if (!isRetryableGeminiError(err)) throw err;
      if (!isTransientGeminiError(err)) break;
      const delay = GEMINI_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) break;
      await sleep(delay);
    }
  }

  if (!process.env.OPENAI_API_KEY?.trim()) {
    console.warn(
      "[citebot/llm] Gemini unavailable and OPENAI_API_KEY is missing — fallback skipped.",
    );
    throw new ProviderUnavailableError(
      "AI provider is temporarily unavailable. Please try again in a moment.",
      attempts,
    );
  }

  try {
    const text = await openai(options);
    return { text, provider: "openai", viaFallback: true };
  } catch (err) {
    attempts.push(`openai: ${errorMessage(err)}`);
    throw new ProviderUnavailableError(
      "AI provider is temporarily unavailable. Please try again in a moment.",
      attempts,
    );
  }
}
