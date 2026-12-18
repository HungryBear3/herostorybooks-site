'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { track } from '@/lib/analytics';
import { analyticsAllowed, consentChangedEvent } from '@/lib/analytics-consent';

// The server owns all copy, links and artwork. Only fixed enum values cross
// the telemetry boundary; never read labels, image URLs, names or page text.
export function observeHomeStoryTracking(root: HTMLElement, seen: Set<string>) {
  const picker = root.querySelector<HTMLElement>('[data-home-story-picker]');
  const sample = root.querySelector<HTMLElement>('[data-home-sample]');
  const details = root.querySelector<HTMLDetailsElement>('[data-home-sample-details]');
  const page = root.querySelector<HTMLImageElement>('[data-home-sample-page]');
  const choices = new Map([
    ['/checkout?format=premium&direction=custom', 'custom-voice-story'],
    ['/checkout?format=premium&direction=dragon', 'dragon-quest'],
    ['/checkout?format=premium&direction=space', 'space-voyager'],
    ['/checkout?format=premium&direction=dinosaur', 'dinosaur-discovery'],
    ['/checkout?format=premium&direction=ocean', 'ocean-dreams'],
  ]);
  const onSelect = (event: Event) => {
    const link = (event.target as Element | null)?.closest('a');
    const theme = choices.get(link?.getAttribute('href') ?? '');
    if (theme) track('story_selected', { theme, location: 'home' });
  };
  picker?.addEventListener('click', onSelect);

  type Watch = { key: string; visible: boolean; timer?: ReturnType<typeof setTimeout>; emit: () => unknown };
  const watches = new Map<Element, Watch>();
  if (picker) watches.set(picker, { key: 'picker', visible: false, emit: () => track('story_picker_in_view', { location: 'home' }) });
  // Observe the stable summary, not the growing expanded details container.
  if (sample) watches.set(sample, { key: 'sample', visible: false, emit: () => track('sample_in_view', { location: 'home', sample_id: 'kind-dragon' }) });
  if (page) watches.set(page, { key: 'preview', visible: false, emit: () => track('preview_seen', { preview_type: 'page' }) });
  let disposed = false;
  const cancel = (watch: Watch) => {
    if (watch.timer !== undefined) clearTimeout(watch.timer);
    watch.timer = undefined;
  };
  const eligible = (element: Element, watch: Watch) =>
    !disposed && analyticsAllowed() && document.visibilityState === 'visible' && watch.visible &&
    (element !== page || Boolean(details?.open && page.complete && page.naturalWidth > 0));
  const update = (entries: IntersectionObserverEntry[]) => {
    for (const entry of entries) {
      const watch = watches.get(entry.target);
      if (!watch) continue;
      watch.visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
      if (!eligible(entry.target, watch)) { cancel(watch); continue; }
      if (seen.has(watch.key) || watch.timer !== undefined) continue;
      const timer = setTimeout(() => {
        // Drain queued exits before counting the completed dwell. A reentry
        // may replace this timer; that new dwell must get its own full second.
        if (observer) update(observer.takeRecords());
        if (watch.timer !== timer) return;
        watch.timer = undefined;
        if (!eligible(entry.target, watch) || seen.has(watch.key)) return;
        if (watch.emit()) seen.add(watch.key);
      }, 1000);
      watch.timer = timer;
    }
  };
  // Unsupported browsers retain working links/disclosure; no guessed views.
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(update, { threshold: [0, 0.5] });
  const refresh = (element: Element) => {
    const watch = watches.get(element);
    if (!watch) return;
    cancel(watch);
    watch.visible = false;
    observer?.unobserve(element);
    if (document.visibilityState === 'visible' && (element !== page || details?.open)) observer?.observe(element);
  };
  for (const element of watches.keys()) refresh(element);
  let wasOpen = Boolean(details?.open);
  const onToggle = () => {
    const open = Boolean(details?.open);
    if (open && !wasOpen) track('sample_opened', { location: 'home', sample_id: 'kind-dragon' });
    wasOpen = open;
    if (page) refresh(page);
  };
  const onLoad = () => { if (page) refresh(page); };
  const onVisibility = () => { for (const element of watches.keys()) refresh(element); };
  details?.addEventListener('toggle', onToggle);
  page?.addEventListener('load', onLoad);
  page?.addEventListener('error', onLoad);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener(consentChangedEvent, onVisibility);
  window.addEventListener('storage', onVisibility);
  window.addEventListener('pageshow', onVisibility);
  return () => {
    disposed = true;
    observer?.disconnect();
    for (const watch of watches.values()) cancel(watch);
    picker?.removeEventListener('click', onSelect);
    details?.removeEventListener('toggle', onToggle);
    page?.removeEventListener('load', onLoad);
    page?.removeEventListener('error', onLoad);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener(consentChangedEvent, onVisibility);
    window.removeEventListener('storage', onVisibility);
    window.removeEventListener('pageshow', onVisibility);
  };
}

export function HomeStoryTracking({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  // Ref survives StrictMode's setup/cleanup replay, but not a new page mount.
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (root.current) return observeHomeStoryTracking(root.current, seen.current);
  }, []);
  return <div ref={root}>{children}</div>;
}