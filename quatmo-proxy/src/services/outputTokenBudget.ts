import { countTokens, truncateTokens } from "./token";

/** Count the cumulative text, since SSE boundaries need not be token boundaries. */
export class OutputTokenBudget {
  text = "";

  constructor(readonly limit: number) {}

  append(text: string): { text: string; truncated: boolean } {
    if (!text) return { text: "", truncated: false };
    const candidate = this.text + text;
    if (countTokens(candidate) <= this.limit) {
      this.text = candidate;
      return { text, truncated: false };
    }
    const prefix = truncateTokens(candidate, this.limit);
    // Previously emitted text cannot be retracted if a tokenizer merges boundaries.
    const accepted = prefix.startsWith(this.text) ? prefix.slice(this.text.length) : "";
    this.text += accepted;
    return { text: accepted, truncated: true };
  }

  appendAtomic(text: string): boolean {
    if (countTokens(this.text + text) > this.limit) return false;
    this.text += text;
    return true;
  }

  get tokens(): number { return countTokens(this.text); }
}
