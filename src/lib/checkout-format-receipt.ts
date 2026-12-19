// Pure helpers for the step-1 format receipt. No prices live here: options are
// supplied by the caller from the checkout FORMATS table.

export interface FormatReceiptOption {
  id: string;
  name: string;
  price: string;
}

export interface FormatReceiptInput {
  options: readonly FormatReceiptOption[];
  selectedFormat: string;
  /** Format restored from a saved draft ("" when none). */
  savedFormat: string;
  /** URL format that conflicts with the saved one and awaits a decision. */
  requestedFormat: string;
  /** Story label of a restored draft ("" when no saved story). */
  savedStory: string;
}

export type FormatReceiptView =
  | { kind: "neutral"; options: FormatReceiptOption[] }
  | { kind: "chosen"; selected: FormatReceiptOption; others: FormatReceiptOption[]; options: FormatReceiptOption[] }
  | { kind: "saved"; story: string; selected: FormatReceiptOption; others: FormatReceiptOption[]; options: FormatReceiptOption[] }
  | { kind: "conflict"; saved: FormatReceiptOption; requested: FormatReceiptOption; options: FormatReceiptOption[] };

export const FORMAT_NOT_CHOSEN_TEXT = "Format: not chosen yet";
export const FORMAT_RECEIPT_STORY_MAX = 32;

export function receiptPrice(price: string): string {
  return price.replace(/\.00$/, "");
}

export function formatReceiptLabel(option: FormatReceiptOption): string {
  return `${option.name} · ${receiptPrice(option.price)}`;
}

export function yourFormatText(option: FormatReceiptOption): string {
  return `Your format: ${formatReceiptLabel(option)}`;
}

export function keepFormatText(option: FormatReceiptOption): string {
  return `Keep ${formatReceiptLabel(option)}`;
}

export function switchFormatText(option: FormatReceiptOption): string {
  return `Switch to ${formatReceiptLabel(option)}`;
}

/** Only the story is ever shortened; format and price are rendered whole. */
export function truncateReceiptStory(story: string, max: number = FORMAT_RECEIPT_STORY_MAX): string {
  const clean = story.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  return `${chars.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

export function describeFormatReceipt(input: FormatReceiptInput): FormatReceiptView {
  const options = [...input.options];
  const find = (id: string) => options.find((option) => option.id === id) ?? null;
  const selected = find(input.selectedFormat);
  const saved = find(input.savedFormat);
  const requested = find(input.requestedFormat);
  if (selected && saved && requested && selected.id === saved.id && requested.id !== saved.id) {
    return { kind: "conflict", saved, requested, options };
  }
  if (!selected) return { kind: "neutral", options };
  const others = options.filter((option) => option.id !== selected.id);
  const story = input.savedStory.trim();
  if (story && saved && saved.id === selected.id) {
    return { kind: "saved", story: truncateReceiptStory(story), selected, others, options };
  }
  return { kind: "chosen", selected, others, options };
}

const SAVED_DRAFT_TEXT_FIELDS = [
  "theme",
  "childName",
  "childAge",
  "recipientName",
  "recipientRelationship",
  "lesson",
  "occasion",
  "giftMessage",
  "characterNotes",
  "mustIncludeOther",
  "bookFormat",
  "email",
] as const;
const SAVED_DRAFT_LIST_FIELDS = ["familyCharacters", "mustInclude"] as const;

/**
 * A restored (already sanitized/normalized) draft is present when any
 * buyer-entered detail survives, regardless of format. The heroType default,
 * media and custom-story prose (only meaningful with the custom theme, which
 * itself counts) are not presence signals.
 */
export function checkoutDraftHasSavedContent(draft: object | null | undefined): boolean {
  if (!draft) return false;
  const record = draft as Record<string, unknown>;
  return (
    SAVED_DRAFT_TEXT_FIELDS.some((key) => typeof record[key] === "string" && record[key] !== "") ||
    SAVED_DRAFT_LIST_FIELDS.some((key) => Array.isArray(record[key]) && (record[key] as unknown[]).length > 0)
  );
}

/**
 * Inputs are already-normalized format ids. A saved format always wins; a
 * different URL format becomes a pending request, never an overwrite. A
 * present saved draft with a blank format stays blank: the URL never fills it.
 */
export function resolveEntryFormatPreference(
  savedFormat: string,
  urlFormat: string,
  savedDraftPresent: boolean = Boolean(savedFormat),
): { bookFormat: string; requestedFormat: string } {
  if (savedFormat) {
    return {
      bookFormat: savedFormat,
      requestedFormat: urlFormat && urlFormat !== savedFormat ? urlFormat : "",
    };
  }
  if (savedDraftPresent) return { bookFormat: "", requestedFormat: "" };
  return { bookFormat: urlFormat, requestedFormat: "" };
}

export interface EntryPrefill {
  bookFormat?: string;
  childName?: string;
  theme?: string;
  occasion?: string;
}

/**
 * URL entry prefill. `bookFormat` must already be resolved through
 * resolveEntryFormatPreference. A present saved draft never takes URL name,
 * theme or occasion, even where its own fields are blank; only a fresh entry
 * (no valid saved draft) is prefilled from URL context.
 */
export function resolveEntryPrefill(input: {
  savedDraftPresent: boolean;
  bookFormat: string;
  childName: string;
  theme: string;
  occasion: string;
}): EntryPrefill {
  const prefill: EntryPrefill = {};
  if (input.bookFormat) prefill.bookFormat = input.bookFormat;
  if (input.savedDraftPresent) return prefill;
  if (input.childName) prefill.childName = input.childName;
  if (input.theme) prefill.theme = input.theme;
  if (input.occasion) prefill.occasion = input.occasion;
  return prefill;
}

export function shouldAutosaveCheckoutDraft(input: {
  entryReady: boolean;
  childName: string;
  theme: string;
  email: string;
  bookFormat: string;
}): boolean {
  if (!input.entryReady) return false;
  return Boolean(input.childName || input.theme || input.email || input.bookFormat);
}
