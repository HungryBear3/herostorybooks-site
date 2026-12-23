import type { OrderWithLegacyPrintUpgrade } from './print-upgrades.ts';

/** Internal reconciliation only. Never authorizes or initiates print. */
export function printReviewHolds(order: OrderWithLegacyPrintUpgrade): string[] {
  const holds: string[] = [];
  const label = (format: unknown) => format === 'premium' ? 'Hardcover' : format === 'classic' ? 'Softcover' : 'Verify format';
  const legacy = order.legacyPrintUpgradeSettlement;
  if (legacy?.printStatus === 'awaiting_files') holds.push(`Legacy upgrade · ${label(legacy.targetFormat)}`);
  if (Array.isArray(order.printCopyPurchases)) {
    for (const purchase of order.printCopyPurchases) {
      if (purchase?.printStatus === 'awaiting_files' || purchase?.printStatus === 'ready_for_print') {
        holds.push(`Print copy · ${label(purchase.targetFormat)}`);
      }
    }
  }
  return holds;
}
