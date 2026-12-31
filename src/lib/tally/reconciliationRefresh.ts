import type { RefreshTallyConnectionStatusResult } from '@/types/database';

export interface ReconciliationRefreshRpcClient {
  rpc: (
    fn: string,
    params: { p_business_id: string; p_connection_id: string },
  ) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
}

export interface ReconciliationRefreshOutcome {
  attempted: boolean;
  changed: boolean;
  status: string | null;
  errorMessage: string | null;
}

/**
 * Safely calls refresh_tally_connection_reconciliation_status after an issue or
 * conflict update, scoped strictly to the active business and connection.
 */
export async function refreshConnectionStatusAfterResolution(
  client: ReconciliationRefreshRpcClient,
  businessId: string | null | undefined,
  connectionId: string | null | undefined,
): Promise<ReconciliationRefreshOutcome> {
  const cleanBiz = (businessId || '').trim();
  const cleanConn = (connectionId || '').trim();
  if (!cleanBiz || !cleanConn) {
    return {
      attempted: false,
      changed: false,
      status: null,
      errorMessage: null,
    };
  }

  try {
    const { data, error } = await client.rpc(
      'refresh_tally_connection_reconciliation_status',
      {
        p_business_id: cleanBiz,
        p_connection_id: cleanConn,
      },
    );
    if (error) {
      return {
        attempted: true,
        changed: false,
        status: null,
        errorMessage: error.message || 'Failed to refresh Tally connection status',
      };
    }

    const res = (data || {}) as Partial<RefreshTallyConnectionStatusResult>;
    return {
      attempted: true,
      changed: res.changed === true,
      status: typeof res.status === 'string' ? res.status : null,
      errorMessage: null,
    };
  } catch (err: unknown) {
    return {
      attempted: true,
      changed: false,
      status: null,
      errorMessage:
        err instanceof Error ? err.message : 'Failed to refresh Tally connection status',
    };
  }
}
