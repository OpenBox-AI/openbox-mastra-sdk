import { describe, expect, it } from "vitest";

import {
  isLlmProviderUrl,
  llmProviderFromUrl
} from "../../src/otel/llm-provider-url.js";

describe("llmProviderFromUrl", () => {
  it.each([
    ["https://api.openai.com/v1/responses", "openai"],
    ["https://API.OpenAI.com/v1/chat/completions", "openai"],
    ["https://eu.api.openai.com/v1/responses", "openai"],
    ["https://api.anthropic.com/v1/messages", "anthropic"],
    [
      "https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent",
      "google"
    ],
    ["api.openai.com/v1/responses", "openai"],
    ["https://api.openai.com:443/v1/responses", "openai"]
  ])("classifies %s as %s", (url, provider) => {
    expect(llmProviderFromUrl(url)).toBe(provider);
  });

  it.each([
    "https://proxy.example/forward?u=https://api.openai.com/v1",
    "https://api.openai.com.attacker.example/v1/responses",
    "https://notapi.openai.com/v1/responses",
    "https://example.com/api.anthropic.com",
    "https://generativelanguage.googleapis.com@evil.example/v1",
    "not a url",
    "",
    undefined
  ])("does not classify %s", (url) => {
    expect(llmProviderFromUrl(url)).toBeUndefined();
    expect(isLlmProviderUrl(url)).toBe(false);
  });
});
