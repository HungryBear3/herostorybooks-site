import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FORMAT_NOT_CHOSEN_TEXT,
  checkoutDraftHasSavedContent,
  describeFormatReceipt,
  formatReceiptLabel,
  keepFormatText,
  resolveEntryFormatPreference,
  resolveEntryPrefill,
  shouldAutosaveCheckoutDraft,
  switchFormatText,
  truncateReceiptStory,
  yourFormatText,
} from "../src/lib/checkout-format-receipt.ts";

const OPTIONS = [
  { id: "digital", name: "Digital", price: "$19.00" },
  { id: "classic", name: "Softcover", price: "$39.00" },
  { id: "premium", name: "Hardcover", price: "$64.00" },
];
const base = { options: OPTIONS, selectedFormat: "", savedFormat: "", requestedFormat: "", savedStory: "" };

test("fresh entry is neutral with all three prices and no preselection", () => {
  const view = describeFormatReceipt(base);
  assert.equal(view.kind, "neutral");
  assert.equal(FORMAT_NOT_CHOSEN_TEXT, "Format: not chosen yet");
  assert.deepEqual(view.options.map(formatReceiptLabel), ["Digital · $19", "Softcover · $39", "Hardcover · $64"]);
});

test("unknown format id stays neutral", () => {
  assert.equal(describeFormatReceipt({ ...base, selectedFormat: "deluxe" }).kind, "neutral");
});

test("explicit choice names format and price plus the other two", () => {
  const view = describeFormatReceipt({ ...base, selectedFormat: "premium" });
  assert.equal(view.kind, "chosen");
  if (view.kind !== "chosen") return;
  assert.equal(yourFormatText(view.selected), "Your format: Hardcover · $64");
  assert.deepEqual(view.others.map((o) => o.id), ["digital", "classic"]);
});

test("saved draft shows story, format and price", () => {
  const view = describeFormatReceipt({ ...base, selectedFormat: "classic", savedFormat: "classic", savedStory: "Mia's Dragon Quest" });
  assert.equal(view.kind, "saved");
  if (view.kind !== "saved") return;
  assert.equal(view.story, "Mia's Dragon Quest");
  assert.equal(formatReceiptLabel(view.selected), "Softcover · $39");
});

test("long saved story truncates story only", () => {
  const view = describeFormatReceipt({ ...base, selectedFormat: "premium", savedFormat: "premium", savedStory: "A".repeat(80) });
  assert.equal(view.kind, "saved");
  if (view.kind !== "saved") return;
  assert.ok(Array.from(view.story).length <= 32);
  assert.ok(view.story.endsWith("…"));
  assert.equal(formatReceiptLabel(view.selected), "Hardcover · $64");
  assert.equal(truncateReceiptStory("Short"), "Short");
});

test("saved draft without a format remains unselected", () => {
  assert.equal(describeFormatReceipt({ ...base, savedStory: "Mia's Dragon Quest" }).kind, "neutral");
});

test("conflicting URL format offers Keep and Switch with all prices", () => {
  const view = describeFormatReceipt({ ...base, selectedFormat: "classic", savedFormat: "classic", requestedFormat: "premium" });
  assert.equal(view.kind, "conflict");
  if (view.kind !== "conflict") return;
  assert.equal(keepFormatText(view.saved), "Keep Softcover · $39");
  assert.equal(switchFormatText(view.requested), "Switch to Hardcover · $64");
  assert.equal(view.options.length, 3);
});

test("conflict resolves after Switch or Keep", () => {
  const switched = describeFormatReceipt({ ...base, selectedFormat: "premium", savedFormat: "classic", savedStory: "Mia" });
  assert.equal(switched.kind, "chosen");
  const kept = describeFormatReceipt({ ...base, selectedFormat: "classic", savedFormat: "classic", savedStory: "Mia" });
  assert.equal(kept.kind, "saved");
});

test("saved format is never overwritten by URL format", () => {
  assert.deepEqual(resolveEntryFormatPreference("classic", "premium"), { bookFormat: "classic", requestedFormat: "premium" });
  assert.deepEqual(resolveEntryFormatPreference("classic", "classic"), { bookFormat: "classic", requestedFormat: "" });
  assert.deepEqual(resolveEntryFormatPreference("classic", ""), { bookFormat: "classic", requestedFormat: "" });
  assert.deepEqual(resolveEntryFormatPreference("", "premium"), { bookFormat: "premium", requestedFormat: "" });
  assert.deepEqual(resolveEntryFormatPreference("", ""), { bookFormat: "", requestedFormat: "" });
});

test("autosave waits for entry restore and persists format-only choices", () => {
  const blank = { entryReady: true, childName: "", theme: "", email: "", bookFormat: "" };
  assert.equal(shouldAutosaveCheckoutDraft(blank), false);
  assert.equal(shouldAutosaveCheckoutDraft({ ...blank, bookFormat: "premium" }), true);
  assert.equal(shouldAutosaveCheckoutDraft({ ...blank, entryReady: false, childName: "Mia" }), false);
  assert.equal(shouldAutosaveCheckoutDraft({ ...blank, email: "a@b.co" }), true);
});

test("saved blank format stays blank on URL entry; presence is independent of format", () => {
  const savedBlank = { childName: "Mia", theme: "dragon-quest", bookFormat: "" };
  assert.equal(checkoutDraftHasSavedContent(savedBlank), true);
  assert.deepEqual(resolveEntryFormatPreference(savedBlank.bookFormat, "premium", true), { bookFormat: "", requestedFormat: "" });
  assert.deepEqual(resolveEntryFormatPreference("", "", true), { bookFormat: "", requestedFormat: "" });
  assert.deepEqual(resolveEntryFormatPreference("", "premium", false), { bookFormat: "premium", requestedFormat: "" });
  assert.deepEqual(resolveEntryFormatPreference("classic", "premium", true), { bookFormat: "classic", requestedFormat: "premium" });
});

test("unanchored partial saved drafts count as present; empty defaults do not", () => {
  const empty = { theme: "", childName: "", email: "", bookFormat: "", heroType: "child", familyCharacters: [], mustInclude: [], savedAt: 1 };
  assert.equal(checkoutDraftHasSavedContent(empty), false);
  assert.equal(checkoutDraftHasSavedContent(null), false);
  const partials: Array<[string, unknown]> = [
    ["occasion", "birthday"],
    ["giftMessage", "Happy day"],
    ["childAge", "5"],
    ["recipientName", "Sam"],
    ["characterNotes", "Loves boats"],
    ["mustInclude", ["red kite"]],
  ];
  for (const [key, value] of partials) {
    assert.equal(checkoutDraftHasSavedContent({ ...empty, [key]: value }), true, key);
  }
  assert.equal(checkoutDraftHasSavedContent({ ...empty, bookFormat: "premium" }), true);
  assert.equal(checkoutDraftHasSavedContent({ ...empty, customStoryMemory: "prose" }), false);
});

test("saved draft restoration never takes URL name, theme or occasion; fresh entry keeps query prefill", () => {
  const url = { childName: "Other", theme: "custom-voice-story", occasion: "Christmas" };
  assert.deepEqual(resolveEntryPrefill({ ...url, savedDraftPresent: true, bookFormat: "" }), {});
  assert.deepEqual(resolveEntryPrefill({ ...url, savedDraftPresent: true, bookFormat: "classic" }), { bookFormat: "classic" });
  assert.deepEqual(resolveEntryPrefill({ ...url, savedDraftPresent: false, bookFormat: "premium" }), { bookFormat: "premium", ...url });
  assert.deepEqual(resolveEntryPrefill({ ...url, savedDraftPresent: false, bookFormat: "" }), url);
  assert.deepEqual(resolveEntryPrefill({ savedDraftPresent: false, bookFormat: "", childName: "", theme: "", occasion: "" }), {});
});
