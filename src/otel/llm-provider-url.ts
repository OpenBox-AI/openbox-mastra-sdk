/**
 * Classifies an outbound HTTP URL as a known LLM provider endpoint.
 *
 * Matching uses the parsed hostname (the provider host itself or one of its
 * subdomains), never a substring of the whole URL. A substring check would also
 * accept "https://proxy.example/?u=api.openai.com" or
 * "https://api.openai.com.example.net", which mislabels the span's provider and
 * treats an unrelated request as an LLM call.
 */
export type LlmProvider = "openai" | "anthropic" | "google";

const PROVIDER_HOSTS: ReadonlyArray<
  readonly [host: string, provider: LlmProvider]
> = [
  ["api.openai.com", "openai"],
  ["api.anthropic.com", "anthropic"],
  ["generativelanguage.googleapis.com", "google"]
];

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

function parseHostname(url: string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    // Span attributes normally carry absolute URLs; accept a bare
    // "host/path" value too, as the previous substring check did.
    const absolute = HAS_SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`;
    return new URL(absolute).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Returns the provider whose API host serves `url`, if any. */
export function llmProviderFromUrl(
  url: string | undefined
): LlmProvider | undefined {
  if (!url) {
    return undefined;
  }

  const hostname = parseHostname(url);
  if (!hostname) {
    return undefined;
  }

  for (const [host, provider] of PROVIDER_HOSTS) {
    if (hostname === host || hostname.endsWith(`.${host}`)) {
      return provider;
    }
  }

  return undefined;
}

/** True when `url` targets a known LLM provider API host. */
export function isLlmProviderUrl(url: string | undefined): boolean {
  return llmProviderFromUrl(url) !== undefined;
}
