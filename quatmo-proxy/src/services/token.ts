import { get_encoding } from "tiktoken";

let encoder: any = null;

try {
  encoder = get_encoding("cl100k_base");
} catch (e) {
  console.warn(
    "[Tokenizer] Tiktoken failed to load. Falling back to approximate character-based tokenization.",
  );
}

export function countTokens(text: string): number {
  if (!text) return 0;
  if (typeof text !== "string") text = JSON.stringify(text) ?? "";
  if (encoder) {
    try {
      return encoder.encode(text, [], []).length;
    } catch (e) {
      // Fallback
    }
  }
  return Math.ceil(text.length / 4);
}

/** Return a prefix ending at a valid UTF-8/code point boundary within the quota. */
export function truncateTokens(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (countTokens(text) <= limit) return text;
  if (encoder) {
    const tokens = encoder.encode(text, [], []);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let end = Math.min(limit, tokens.length); end > 0; end--) {
      try {
        const prefix = decoder.decode(encoder.decode(tokens.slice(0, end)));
        if (text.startsWith(prefix) && countTokens(prefix) <= limit) return prefix;
      } catch { /* A token may end inside a Vietnamese/emoji UTF-8 sequence. */ }
    }
    return "";
  }
  return Array.from(text.slice(0, limit * 4)).join("").replace(/[\uD800-\uDBFF]$/, "");
}

export function countMessagesTokens(
  messages: Array<{ role: string; content: string }>,
): number {
  let count = 0;
  for (const message of messages) {
    count += countTokens(message.role);
    count += countTokens(message.content);
    count += 4;
  }
  count += 3;
  return count;
}
