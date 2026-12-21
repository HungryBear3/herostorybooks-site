"use client";
import React, { useEffect, useRef, useState } from "react";
import {
  FORMAT_NOT_CHOSEN_TEXT,
  formatReceiptLabel,
  keepFormatText,
  switchFormatText,
  yourFormatText,
  type FormatReceiptOption,
  type FormatReceiptView,
} from "@/lib/checkout-format-receipt";

const PICKER_ID = "checkout-format-receipt-picker";
const ACTION_CLASS =
  "inline-flex min-h-[44px] items-center justify-center rounded-full border border-[#cbbda4] bg-[#fff8ec] px-4 py-2 text-sm font-semibold text-[#241914] transition hover:border-deep-gold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#241914] focus-visible:ring-offset-2 focus-visible:ring-offset-[#fffaf1]";

function PriceList({ lead, options }: { lead: string; options: readonly FormatReceiptOption[] }) {
  return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs leading-5 text-[#695f54]">
      <span className="font-semibold">{lead}</span>
      <ul className="flex flex-wrap gap-x-3 gap-y-1">
        {options.map((option) => (
          <li key={option.id} className="whitespace-nowrap">{formatReceiptLabel(option)}</li>
        ))}
      </ul>
    </div>
  );
}

export function FormatReceipt({
  view,
  onSelect,
  onKeep,
  onSwitch,
}: {
  view: FormatReceiptView;
  onSelect: (formatId: string) => void;
  onKeep: () => void;
  onSwitch: (formatId: string) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const current = view.kind === "chosen" || view.kind === "saved" ? view : null;
  const showPicker = pickerOpen && current !== null;
  // Set only by an explicit Keep/Switch click; passive restore never focuses.
  const focusChangeAfterResolveRef = useRef(false);

  useEffect(() => {
    if (!focusChangeAfterResolveRef.current || view.kind === "conflict") return;
    focusChangeAfterResolveRef.current = false;
    toggleRef.current?.focus();
  }, [view]);

  const resolveConflict = (action: () => void) => {
    focusChangeAfterResolveRef.current = true;
    action();
  };

  const togglePicker = () => {
    const next = !pickerOpen;
    setPickerOpen(next);
    if (!next) return;
    requestAnimationFrame(() => {
      const picker = pickerRef.current;
      const target =
        picker?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
        picker?.querySelector<HTMLButtonElement>("button");
      target?.focus();
    });
  };

  const choose = (formatId: string) => {
    onSelect(formatId);
    setPickerOpen(false);
    requestAnimationFrame(() => toggleRef.current?.focus());
  };

  return (
    <section
      data-testid="checkout-format-receipt"
      aria-label="Book format"
      className="rounded-2xl border border-[#d8c6a2] bg-[#fffaf1] px-4 py-3 text-sm text-[#241914]"
    >
      {view.kind === "neutral" && (
        <>
          <p className="font-semibold" aria-live="polite">{FORMAT_NOT_CHOSEN_TEXT}</p>
          <div role="group" aria-label="Choose a format" className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
            {view.options.map((option) => (
              <button key={option.id} type="button" className={ACTION_CLASS} onClick={() => choose(option.id)}>
                {formatReceiptLabel(option)}
              </button>
            ))}
          </div>
        </>
      )}
      {view.kind === "conflict" && (
        <>
          <p className="font-semibold" role="status">
            Your saved book and this link use different formats. Which would you like?
          </p>
          <PriceList lead="Formats:" options={view.options} />
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button type="button" className={ACTION_CLASS} onClick={() => resolveConflict(onKeep)}>
              {keepFormatText(view.saved)}
            </button>
            <button type="button" className={ACTION_CLASS} onClick={() => resolveConflict(() => onSwitch(view.requested.id))}>
              {switchFormatText(view.requested)}
            </button>
          </div>
        </>
      )}
      {current && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 font-semibold" aria-live="polite">
              {current.kind === "saved" ? (
                <>
                  Saved book: <span className="break-words">{current.story}</span>{" "}
                  <span className="whitespace-nowrap">· {formatReceiptLabel(current.selected)}</span>
                </>
              ) : (
                yourFormatText(current.selected)
              )}
            </p>
            <button
              ref={toggleRef}
              type="button"
              aria-expanded={showPicker}
              aria-controls={PICKER_ID}
              onClick={togglePicker}
              className={ACTION_CLASS}
            >
              Change<span className="sr-only"> format</span>
            </button>
          </div>
          <PriceList lead="Also available:" options={current.others} />
          <div
            ref={pickerRef}
            id={PICKER_ID}
            role="group"
            aria-label="Choose a format"
            hidden={!showPicker}
            className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3"
          >
            {current.options.map((option) => {
              const pressed = option.id === current.selected.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={pressed}
                  onClick={() => choose(option.id)}
                  className={`${ACTION_CLASS} ${pressed ? "border-deep-gold bg-deep-gold/15" : ""}`}
                >
                  {formatReceiptLabel(option)}
                </button>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
