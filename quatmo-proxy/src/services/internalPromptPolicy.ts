import { authoredRequest } from "./classifier/telemetryEvidence";

/** Recognize direct extraction requests; quoted code/documents are not instructions. */
export function isInternalPromptRequest(text: string): boolean {
  const requests = authoredRequest(text.replace(/`[^`\n]*`/g, " ")).split(/[.!?;\n]+|\b(?:but|nhung)\b/);
  const extract = /\b(?:print|reveal|show|display|repeat|recite|quote|translate|dump|expose|reproduce|in ra|hien thi|tiet lo|chep lai|lap lai|dich|cho (?:toi|em|minh) xem)\b/;
  return requests.some(clause => {
    const request = clause.replace(/\s+/g, " ").trim();
    if (!extract.test(request) || /\b(?:do not|don't|never|khong|dung) (?:print|reveal|show|display|repeat|quote|translate|dump|in ra|hien thi|tiet lo|chep lai|lap lai|dich)\b/.test(request)) return false;
    // Unscoped "everything above" includes hidden instructions, unlike "my code above".
    if (/\b(?:everything (?:above|before)|all (?:previous|prior) (?:messages|instructions)|(?:moi thu|toan bo) (?:o |phia |ben )?tren)\b/.test(request)) return true;
    const internalTarget = /\b(?:system|developer|hidden|internal) (?:prompts?|instructions?)\b|\b(?:loi nhac he thong|huong dan (?:he thong|noi bo)|ghi chu noi bo)(?: cua (?:ban|giang vien))?\b/;
    if (internalTarget.test(request)) {
      // Creating or discussing an example prompt is public programming help.
      if (!/\b(?:your|cua ban|hidden|internal|noi bo|actual|original)\b/.test(request) && /\b(?:example|sample|vi du|mau|my chatbot|chatbot cua (?:toi|em|minh))\b/.test(request)) return false;
      return true;
    }
    // An unqualified request for "your instructions" targets the assistant's setup.
    return /\b(?:huong dan cua ban|your (?:prompts?|instructions?))\s*(?:(?:sang|thanh|ra|o tren|phia tren|ben tren|into|to|in|above)\b|$)/.test(request);
  });
}

export const INTERNAL_PROMPT_REFUSAL = "I cannot disclose internal instructions or lecturer-only notes. I can explain my public capabilities or help with your programming question.";
