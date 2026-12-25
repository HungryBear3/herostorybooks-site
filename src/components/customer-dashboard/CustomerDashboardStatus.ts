/**
 * Read-only order status card. DORMANT: no page mounts it.
 *
 * It renders only the fixed copy chosen by mapCustomerDashboardDisplay and
 * decides nothing about access. Written with createElement rather than JSX so
 * Node can run it directly with stripped types.
 * See docs/customer-dashboard-status-ui.md.
 */
import { createElement, type CSSProperties, type ReactElement } from 'react';

import {
  mapCustomerDashboardDisplay,
  type CustomerDashboardConfirmation,
} from '../../lib/customer-dashboard-display.ts';

export interface CustomerDashboardStatusProps {
  /** Expected to be a CustomerDashboardState, but checked at runtime. */
  readonly state: unknown;
}

const HEADING_ID = 'customer-dashboard-status-heading';
const LIST_HEADING_ID = 'customer-dashboard-status-list-heading';

const CREAM = '#FBF6EA';
const PAPER = '#FFFDF8';
const LINE = '#DDD2BB';
const FOREST = '#1F4D37';
const INK = '#21352B';
const MUTED = '#4A5A50';

const SERIF = 'Georgia, Cambria, serif';
const SANS = 'system-ui, -apple-system, sans-serif';

const styles = {
  section: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '42rem',
    minWidth: 0,
    margin: '0 auto',
    padding: 'clamp(1rem, 4vw, 2rem)',
    background: CREAM,
    color: INK,
    fontFamily: SANS,
    fontSize: '1.0625rem',
    lineHeight: 1.55,
    overflowWrap: 'anywhere',
  },
  heading: {
    margin: 0,
    color: FOREST,
    fontFamily: SERIF,
    fontSize: 'clamp(1.75rem, 1.4rem + 1.8vw, 2.5rem)',
    fontWeight: 600,
    lineHeight: 1.15,
  },
  message: {
    margin: '0.75rem 0 0',
  },
  card: {
    boxSizing: 'border-box',
    minWidth: 0,
    marginTop: '1.5rem',
    padding: 'clamp(1rem, 4vw, 1.5rem)',
    background: PAPER,
    border: `1px solid ${LINE}`,
    borderRadius: '0.625rem',
  },
  listHeading: {
    margin: 0,
    color: FOREST,
    fontFamily: SERIF,
    fontSize: '1.375rem',
    fontWeight: 600,
    lineHeight: 1.25,
  },
  note: {
    margin: '0.5rem 0 0',
    color: MUTED,
    fontSize: '1rem',
  },
  list: {
    margin: '0.75rem 0 0',
    padding: 0,
    listStyle: 'none',
  },
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '0.125rem 1rem',
    minWidth: 0,
    padding: '0.75rem 0',
    borderTop: `1px solid ${LINE}`,
  },
  label: {
    flex: '1 1 12rem',
    minWidth: 0,
    fontWeight: 600,
  },
  confirmed: {
    minWidth: 0,
    color: FOREST,
    fontWeight: 700,
  },
  neutral: {
    minWidth: 0,
    color: MUTED,
    fontWeight: 400,
  },
} satisfies Record<string, CSSProperties>;

function renderRow(row: CustomerDashboardConfirmation): ReactElement {
  return createElement(
    'li',
    { key: row.id, style: styles.row },
    createElement('span', { style: styles.label }, `${row.label}:`),
    ' ',
    createElement(
      'span',
      { style: row.status === 'Confirmed' ? styles.confirmed : styles.neutral },
      row.status,
    ),
  );
}

function renderConfirmations(rows: readonly CustomerDashboardConfirmation[]): ReactElement {
  return createElement(
    'div',
    { style: styles.card },
    createElement('h3', { id: LIST_HEADING_ID, style: styles.listHeading }, 'Confirmations'),
    createElement(
      'p',
      { style: styles.note },
      'Each line is separate. “Not confirmed here” means only that this page has no confirmation to show. It does not say whether something has happened.',
    ),
    // The explicit role keeps list semantics in browsers that drop them when
    // list markers are hidden.
    createElement(
      'ul',
      { role: 'list', 'aria-labelledby': LIST_HEADING_ID, style: styles.list },
      rows.map(renderRow),
    ),
  );
}

export function CustomerDashboardStatus({ state }: CustomerDashboardStatusProps): ReactElement {
  const view = mapCustomerDashboardDisplay(state);
  return createElement(
    'section',
    { 'aria-labelledby': HEADING_ID, style: styles.section },
    createElement('h2', { id: HEADING_ID, style: styles.heading }, view.heading),
    // Only this sentence is a live region, and it keeps its place in every state.
    createElement('p', { role: 'status', 'aria-live': 'polite', style: styles.message }, view.message),
    view.confirmations.length > 0 ? renderConfirmations(view.confirmations) : null,
  );
}
