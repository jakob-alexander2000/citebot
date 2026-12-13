import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  generateWithFallback,
  isGeminiModelNotFound,
  isGeminiTimeout,
  isRetryableGeminiError,
  isTransientGeminiError,
  ProviderUnavailableError,
} from "../lib/llm";

describe("llm error classification", () => {
  it("detects transient Gemini overload errors", () => {
    const err = new Error(
      "[GoogleGenerativeAI Error]: gemini-1.5-flash:generateContent: [503 Service Unavailable] This model is currently experiencing high demand",
    );
    assert.equal(isTransientGeminiError(err), true);
    assert.equal(isRetryableGeminiError(err), true);
    assert.equal(isGeminiModelNotFound(err), false);
  });

  it("detects model-not-found errors", () => {
    const err = new Error("models/gemini-foo is not found for API version v1beta");
    assert.equal(isGeminiModelNotFound(err), true);
    assert.equal(isRetryableGeminiError(err), true);
    assert.equal(isTransientGeminiError(err), false);
  });

  it("does not treat auth errors as retryable", () => {
    const err = new Error("API key not valid. Please pass a valid API key.");
    assert.equal(isRetryableGeminiError(err), false);
  });
});

describe("generateWithFallback", () => {
  const options = { prompt: "q", json: true };
  const noSleep = async () => {};
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env.OPENAI_API_KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  });

  it("classifies our Gemini deadline as a timeout, not a transient error", () => {
    const err = new Error("Gemini timed out after 20 seconds.");
    assert.equal(isGeminiTimeout(err), true);
    assert.equal(isTransientGeminiError(err), false);
    assert.equal(isRetryableGeminiError(err), true);
    assert.equal(isGeminiTimeout(new Error("OpenAI timed out after 21 seconds.")), false);
  });

  it("falls back to OpenAI on a Gemini timeout instead of returning HTTP 500 (12 and 13 Dec 2026)", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    let geminiCalls = 0;
    const result = await generateWithFallback(options, {
      gemini: async () => {
        geminiCalls += 1;
        throw new Error("Gemini timed out after 20 seconds.");
      },
      openai: async () => "from openai",
      sleep: noSleep,
    });
    assert.equal(geminiCalls, 1, "a timeout is not retried against Gemini");
    assert.deepEqual(result, { text: "from openai", provider: "openai", viaFallback: true });
  });

  it("throws ProviderUnavailableError (HTTP 503), not a raw timeout error, when no fallback key exists", async () => {
    delete process.env.OPENAI_API_KEY;
    await assert.rejects(
      generateWithFallback(options, {
        gemini: async () => {
          throw new Error("Gemini timed out after 20 seconds.");
        },
        sleep: noSleep,
      }),
      (err: unknown) =>
        err instanceof ProviderUnavailableError &&
        err.attempts[0] === "gemini: Gemini timed out after 20 seconds.",
    );
  });

  it("retries a Gemini 503 high-demand spike up to three times before giving up", async () => {
    delete process.env.OPENAI_API_KEY;
    const waits: number[] = [];
    let calls = 0;
    const result = await generateWithFallback(options, {
      gemini: async () => {
        calls += 1;
        if (calls < 3) {
          throw new Error("[503 Service Unavailable] This model is currently experiencing high demand.");
        }
        return "third time";
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    assert.equal(result.text, "third time");
    assert.equal(calls, 3);
    assert.deepEqual(waits, [600, 1500]);
  });

  it("reports three attempts when Gemini 503s every time and OpenAI is not configured (13 Dec 2026)", async () => {
    delete process.env.OPENAI_API_KEY;
    let calls = 0;
    await assert.rejects(
      generateWithFallback(options, {
        gemini: async () => {
          calls += 1;
          throw new Error("[503 Service Unavailable] high demand");
        },
        sleep: noSleep,
      }),
      (err: unknown) => err instanceof ProviderUnavailableError && err.attempts.length === 3,
    );
    assert.equal(calls, 3);
  });

  it("does not mask a bad API key with the fallback", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    let openaiCalls = 0;
    await assert.rejects(
      generateWithFallback(options, {
        gemini: async () => {
          throw new Error("API key not valid. Please pass a valid API key.");
        },
        openai: async () => {
          openaiCalls += 1;
          return "x";
        },
        sleep: noSleep,
      }),
      /API key not valid/,
    );
    assert.equal(openaiCalls, 0);
  });
});
