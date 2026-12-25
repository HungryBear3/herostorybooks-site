import { handleCustomerDashboardRequest } from '../../../../../lib/customer-dashboard.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Off in source, deliberately not configurable. Turning this on is a reviewed
 * code change that waits on the policy holds in
 * docs/customer-dashboard-foundation.md.
 */
const CUSTOMER_DASHBOARD_ENABLED: boolean = false;

export async function GET(
  request: Request,
  context: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  const { orderId } = await context.params;
  return handleCustomerDashboardRequest(request, orderId, {
    enabled: CUSTOMER_DASHBOARD_ENABLED,
    // Imported on demand so the disabled route never loads the order store.
    readOrder: async (id) => {
      const { readOrderVersioned } = await import('../../../../../lib/orders.ts');
      const versioned = await readOrderVersioned(id);
      return versioned?.order ?? null;
    },
  });
}
