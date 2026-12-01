export const REASONING_SUMMARIES = ["auto", "concise", "detailed", "none"] as const;
export type ReasoningSummary = (typeof REASONING_SUMMARIES)[number];
export const DEFAULT_REASONING_SUMMARY: ReasoningSummary = "auto";

export function isReasoningSummary(value: unknown): value is ReasoningSummary {
  return REASONING_SUMMARIES.some((summary) => summary === value);
}
