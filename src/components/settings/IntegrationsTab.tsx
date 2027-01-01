import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { refreshConnectionStatusAfterResolution } from '@/lib/tally/reconciliationRefresh';
import {
  ImportBatch,
  IntegrationConnection,
  ReconciliationIssue,
  RecoverStaleSyncRunResult,
  SyncAgent,
  SyncFieldConflict,
  SyncLog,
  TallyConnectionStatus,
  TallyLedgerMapping,
  TallyPaymentMethod,
  TallySalesLedgerMapping,
} from '@/types/database';
import { formatCurrency, formatDateTime } from '@/lib/formatters';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';
import {
  FileSpreadsheet,
  Upload,
  Download,
  FileDown,
  History,
  Link2,
  KeyRound,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Copy,
  Unplug,
  Server,
  ShieldAlert,
  Terminal,
} from 'lucide-react';

interface DiscoveredCompany {
  id: string;
  name: string;
  gstin?: string;
}

const TALLY_PAYMENT_METHODS: TallyPaymentMethod[] = [
  'Bank Transfer',
  'UPI',
  'Cash',
  'Cheque',
  'Other',
];

const STALE_SYNC_THRESHOLD_MS = 6 * 60 * 60 * 1000;

function isStaleRunningSyncLog(log: SyncLog): boolean {
  if (log.status !== 'running') return false;
  const startedMs = Date.parse(log.started_at);
  return Number.isFinite(startedMs) && Date.now() - startedMs >= STALE_SYNC_THRESHOLD_MS;
}

const STATUS_BADGE: Record<TallyConnectionStatus, { label: string; className: string }> = {
  not_connected: { label: 'Not Connected', className: 'bg-slate-100 text-slate-700' },
  pairing_required: { label: 'Pairing Required', className: 'bg-amber-100 text-amber-800' },
  connected: { label: 'Connected', className: 'bg-emerald-100 text-emerald-800' },
  syncing: { label: 'Syncing', className: 'bg-blue-100 text-blue-800' },
  sync_failed: { label: 'Sync Failed', className: 'bg-rose-100 text-rose-800' },
  reconciliation_required: { label: 'Reconciliation Required', className: 'bg-orange-100 text-orange-800' },
  disconnected: { label: 'Disconnected', className: 'bg-slate-200 text-slate-600' },
};

export const IntegrationsTab: React.FC = () => {
  const { currentBusiness, currentRole } = useAuth();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [migrationMissing, setMigrationMissing] = useState(false);

  const [recentBatches, setRecentBatches] = useState<ImportBatch[]>([]);
  const [connection, setConnection] = useState<IntegrationConnection | null>(null);
  const [agents, setAgents] = useState<SyncAgent[]>([]);
  const [syncLogs, setSyncLogs] = useState<SyncLog[]>([]);
  const [issues, setIssues] = useState<ReconciliationIssue[]>([]);
  const [fieldConflicts, setFieldConflicts] = useState<SyncFieldConflict[]>([]);
  const [ledgerMappings, setLedgerMappings] = useState<TallyLedgerMapping[]>([]);
  const [ledgerMappingsError, setLedgerMappingsError] = useState<string | null>(null);

  const [salesLedgerMappings, setSalesLedgerMappings] = useState<TallySalesLedgerMapping[]>([]);
  const [salesLedgerMappingsError, setSalesLedgerMappingsError] = useState<string | null>(null);
  const [salesLedgerName, setSalesLedgerName] = useState('');
  const [salesLedgerGuid, setSalesLedgerGuid] = useState('');
  const [savingSalesMapping, setSavingSalesMapping] = useState(false);
  const [deletingSalesMapping, setDeletingSalesMapping] = useState(false);
  const [salesMappingSaveError, setSalesMappingSaveError] = useState<string | null>(null);
  const [salesMappingSaveSuccess, setSalesMappingSaveSuccess] = useState<string | null>(null);
  const fetchRequestIdRef = useRef(0);

  const [mappingPaymentMethod, setMappingPaymentMethod] = useState<TallyPaymentMethod>('Bank Transfer');
  const [mappingLedgerName, setMappingLedgerName] = useState('');
  const [mappingLedgerGuid, setMappingLedgerGuid] = useState('');
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingSaveError, setMappingSaveError] = useState<string | null>(null);
  const [mappingSaveSuccess, setMappingSaveSuccess] = useState<string | null>(null);

  const [entitlementState, setEntitlementState] = useState<'loading' | 'enabled' | 'disabled' | 'error'>('loading');
  const [entitlementReason, setEntitlementReason] = useState<string | null>(null);
  const [entitlementError, setEntitlementError] = useState<string | null>(null);

  const [pairingCode, setPairingCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [confirmRecoverLog, setConfirmRecoverLog] = useState<SyncLog | null>(null);
  const [recoveringSyncId, setRecoveringSyncId] = useState<string | null>(null);
  const [refreshingConnStatus, setRefreshingConnStatus] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [requestingSync, setRequestingSync] = useState(false);
  const [showAgentGuide, setShowAgentGuide] = useState(false);

  const fetchIntegrationsData = useCallback(async () => {
    const requestId = ++fetchRequestIdRef.current;
    if (!currentBusiness) {
      setConnection(null);
      setLedgerMappings([]);
      setSalesLedgerMappings([]);
      setSalesLedgerName('');
      setSalesLedgerGuid('');
      setLoading(false);
      return;
    }
    const targetBusinessId = currentBusiness.id;
    setLoading(true);
    setEntitlementState('loading');
    setEntitlementError(null);
    try {
      const [batchRes, connRes, agentRes, logRes, issueRes, conflictRes, mappingRes, salesMappingRes, entitlementRes] = await Promise.all([
        supabase
          .from('import_batches')
          .select('*')
          .eq('business_id', targetBusinessId)
          .order('created_at', { ascending: false })
          .limit(5),
        supabase
          .from('integration_connections')
          .select('*')
          .eq('business_id', targetBusinessId)
          .eq('provider', 'tallyprime')
          .maybeSingle(),
        supabase
          .from('sync_agents')
          .select('id, business_id, connection_id, agent_name, agent_version, token_prefix, status, last_heartbeat_at, machine_info, created_at, revoked_at')
          .eq('business_id', targetBusinessId)
          .order('created_at', { ascending: false }),
        supabase
          .from('sync_logs')
          .select('*')
          .eq('business_id', targetBusinessId)
          .order('started_at', { ascending: false })
          .limit(10),
        supabase
          .from('reconciliation_issues')
          .select('*')
          .eq('business_id', targetBusinessId)
          .order('created_at', { ascending: false })
          .limit(25),
        supabase
          .from('sync_field_conflicts')
          .select('*')
          .eq('business_id', targetBusinessId)
          .eq('status', 'pending')
          .order('detected_at', { ascending: false })
          .limit(25),
        supabase
          .from('tally_ledger_mappings')
          .select('id, business_id, connection_id, external_company_id, payment_method, tally_ledger_name, tally_ledger_guid, updated_by, created_at, updated_at')
          .eq('business_id', targetBusinessId)
          .order('payment_method', { ascending: true }),
        supabase
          .from('tally_sales_ledger_mappings')
          .select('id, business_id, connection_id, external_company_id, tally_ledger_name, tally_ledger_guid, updated_by, created_at, updated_at')
          .eq('business_id', targetBusinessId)
          .order('updated_at', { ascending: false }),
        supabase.rpc('get_tally_outbound_entitlement_status', {
          p_business_id: targetBusinessId,
        }),
      ]);

      if (requestId !== fetchRequestIdRef.current) return;

      if (connRes.error && (connRes.error.code === '42P01' || connRes.error.message?.includes('does not exist'))) {
        setMigrationMissing(true);
      } else {
        setMigrationMissing(false);
      }

      setRecentBatches((batchRes.error ? [] : batchRes.data || []) as ImportBatch[]);
      setConnection((connRes.error ? null : connRes.data) as IntegrationConnection | null);
      setAgents((agentRes.error ? [] : agentRes.data || []) as SyncAgent[]);
      setSyncLogs((logRes.error ? [] : logRes.data || []) as SyncLog[]);
      setIssues((issueRes.error ? [] : issueRes.data || []) as ReconciliationIssue[]);
      setFieldConflicts((conflictRes.error ? [] : conflictRes.data || []) as SyncFieldConflict[]);
      if (mappingRes.error) {
        setLedgerMappings([]);
        setLedgerMappingsError(mappingRes.error.message || 'Failed to load Tally ledger mappings');
      } else {
        setLedgerMappings((mappingRes.data || []) as TallyLedgerMapping[]);
        setLedgerMappingsError(null);
      }

      if (salesMappingRes.error) {
        setSalesLedgerMappings([]);
        setSalesLedgerMappingsError(salesMappingRes.error.message || 'Failed to load Sales ledger mapping');
      } else {
        const nextSalesMappings = (salesMappingRes.data || []) as TallySalesLedgerMapping[];
        setSalesLedgerMappings(nextSalesMappings);
        setSalesLedgerMappingsError(null);
        const nextConn = (connRes.error ? null : connRes.data) as IntegrationConnection | null;
        const nextCompanyId = nextConn?.external_company_id?.trim() || '';
        const matchedSales = nextConn && nextCompanyId
          ? nextSalesMappings.find(
              (m) => m.connection_id === nextConn.id && m.external_company_id.trim() === nextCompanyId,
            )
          : undefined;
        setSalesLedgerName(matchedSales?.tally_ledger_name || '');
        setSalesLedgerGuid(matchedSales?.tally_ledger_guid || '');
      }

      if (entitlementRes.error) {
        setEntitlementState('error');
        setEntitlementReason(null);
        setEntitlementError(entitlementRes.error.message || 'Unable to verify outbound entitlement');
      } else {
        const entData = entitlementRes.data as { enabled?: unknown; reason?: unknown } | null;
        if (entData && typeof entData.enabled === 'boolean') {
          setEntitlementState(entData.enabled ? 'enabled' : 'disabled');
          setEntitlementReason(typeof entData.reason === 'string' ? entData.reason : null);
          setEntitlementError(null);
        } else {
          setEntitlementState('error');
          setEntitlementReason(null);
          setEntitlementError('Unexpected entitlement response');
        }
      }
    } catch (err) {
      if (requestId !== fetchRequestIdRef.current) return;
      console.error('Failed to fetch integrations state:', err);
      setEntitlementState('error');
      setEntitlementReason(null);
      setEntitlementError(err instanceof Error ? err.message : 'Unable to verify outbound entitlement');
    } finally {
      if (requestId === fetchRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchIntegrationsData();
  }, [fetchIntegrationsData]);

  const handleGeneratePairingCode = async () => {
    if (!currentBusiness) return;
    setGeneratingCode(true);
    try {
      const { data, error } = await supabase.rpc('create_tally_pairing_code', {
        p_business_id: currentBusiness.id,
        p_connection_name: `${currentBusiness.name} - TallyPrime`,
      });
      if (error) throw error;

      const result = data as { pairing_code: string; expires_at: string };
      setPairingCode({ code: result.pairing_code, expiresAt: result.expires_at });
      setShowAgentGuide(true);
      toast.success('Single-use pairing code generated (valid for 15 minutes).');
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to generate pairing code';
      toast.error(msg);
    } finally {
      setGeneratingCode(false);
    }
  };

  const handleDisconnect = async () => {
    if (!currentBusiness) return;
    if (!window.confirm('Disconnect TallyPrime and revoke all active local agent tokens for this workspace?')) {
      return;
    }
    setDisconnecting(true);
    try {
      const { error } = await supabase.rpc('disconnect_tally_integration', {
        p_business_id: currentBusiness.id,
      });
      if (error) throw error;

      setPairingCode(null);
      toast.success('TallyPrime integration disconnected and device credentials revoked.');
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to disconnect TallyPrime';
      toast.error(msg);
    } finally {
      setDisconnecting(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    await fetchIntegrationsData();
    setTestingConn(false);

    const isBusinessAdmin = currentRole === 'owner' || currentRole === 'admin';
  const boundCompanyId = connection?.external_company_id?.trim() || '';
  const visibleMappings = connection
    ? ledgerMappings.filter((m) => m.connection_id === connection.id)
    : [];

  const handleSelectMappingMethod = (method: TallyPaymentMethod) => {
    setMappingPaymentMethod(method);
    setMappingSaveError(null);
    setMappingSaveSuccess(null);
    const existing = visibleMappings.find(
      (m) =>
        m.payment_method === method &&
        (!boundCompanyId || m.external_company_id.trim() === boundCompanyId),
    );
    if (existing) {
      setMappingLedgerName(existing.tally_ledger_name);
      setMappingLedgerGuid(existing.tally_ledger_guid || '');
    } else {
      setMappingLedgerName('');
      setMappingLedgerGuid('');
    }
  };

  const handleSaveLedgerMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness || !connection) return;
    setMappingSaveError(null);
    setMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can configure Tally ledger mappings.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }
    if (!boundCompanyId) {
      const msg = 'Select and bind a Tally company before configuring ledger mappings.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    const trimmedLedgerName = mappingLedgerName.trim();
    const trimmedLedgerGuid = mappingLedgerGuid.trim();
    if (!trimmedLedgerName) {
      const msg = 'Tally ledger name is required.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setSavingMapping(true);
    try {
      const { error } = await supabase.rpc('upsert_tally_ledger_mapping', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_payment_method: mappingPaymentMethod,
        p_tally_ledger_name: trimmedLedgerName,
        p_tally_ledger_guid: trimmedLedgerGuid || null,
      });
      if (error) throw error;

      const okMsg = `Saved ${mappingPaymentMethod} -> ${trimmedLedgerName}`;
      setMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save Tally ledger mapping';
      setMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setSavingMapping(false);
    }
  };

  const activeSalesLedgerMapping =
    connection && boundCompanyId
      ? salesLedgerMappings.find(
          (m) => m.connection_id === connection.id && m.external_company_id.trim() === boundCompanyId,
        ) || null
      : null;

  const handleSaveSalesLedgerMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness || !connection) return;
    setSalesMappingSaveError(null);
    setSalesMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can configure the Tally Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }
    if (!boundCompanyId) {
      const msg = 'Select and bind a Tally company before configuring the Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    const trimmedName = salesLedgerName.trim();
    const trimmedGuid = salesLedgerGuid.trim();
    if (!trimmedName) {
      const msg = 'Tally Sales ledger name is required.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setSavingSalesMapping(true);
    try {
      const { error } = await supabase.rpc('upsert_tally_sales_ledger_mapping', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_tally_ledger_name: trimmedName,
        p_tally_ledger_guid: trimmedGuid || null,
      });
      if (error) throw error;

      const okMsg = `Saved default Sales ledger -> ${trimmedName}`;
      setSalesMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save Sales ledger mapping';
      setSalesMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setSavingSalesMapping(false);
    }
  };

  const handleDeleteSalesLedgerMapping = async () => {
    if (!currentBusiness || !activeSalesLedgerMapping) return;
    setSalesMappingSaveError(null);
    setSalesMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can remove the Tally Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setDeletingSalesMapping(true);
    try {
      const { error } = await supabase.rpc('delete_tally_sales_ledger_mapping', {
        p_mapping_id: activeSalesLedgerMapping.id,
      });
      if (error) throw error;

      setSalesLedgerName('');
      setSalesLedgerGuid('');
      const okMsg = 'Removed default Sales ledger mapping.';
      setSalesMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove Sales ledger mapping';
      setSalesMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setDeletingSalesMapping(false);
    }
  };

  const activeAgent = agents.find((a) => a.status === 'active');
    if (!connection || connection.status === 'not_connected' || connection.status === 'disconnected') {
      toast.info('TallyPrime is not connected. Generate a pairing code and pair your local agent first.');
      return;
    }
    if (!activeAgent) {
      toast.warning('No active paired agent found. Complete pairing in the local Python agent.');
      return;
    }
    if (!activeAgent.last_heartbeat_at) {
      toast.warning('Agent is paired, but has not sent a heartbeat yet. Ensure the Python agent is running.');
      return;
    }
    const ageMin = (Date.now() - new Date(activeAgent.last_heartbeat_at).getTime()) / 60000;
    if (ageMin > 10) {
      toast.warning(`Last agent heartbeat was ${Math.round(ageMin)} minutes ago. Check your local Tally sync service.`);
    } else {
      toast.success(`Agent "${activeAgent.agent_name}" heartbeat verified (${Math.round(ageMin)}m ago).`);
    }
  };

  const handleRequestSync = async () => {
    if (!currentBusiness || !connection) return;
    const isBusinessAdmin = currentRole === 'owner' || currentRole === 'admin';
  const boundCompanyId = connection?.external_company_id?.trim() || '';
  const visibleMappings = connection
    ? ledgerMappings.filter((m) => m.connection_id === connection.id)
    : [];

  const handleSelectMappingMethod = (method: TallyPaymentMethod) => {
    setMappingPaymentMethod(method);
    setMappingSaveError(null);
    setMappingSaveSuccess(null);
    const existing = visibleMappings.find(
      (m) =>
        m.payment_method === method &&
        (!boundCompanyId || m.external_company_id.trim() === boundCompanyId),
    );
    if (existing) {
      setMappingLedgerName(existing.tally_ledger_name);
      setMappingLedgerGuid(existing.tally_ledger_guid || '');
    } else {
      setMappingLedgerName('');
      setMappingLedgerGuid('');
    }
  };

  const handleSaveLedgerMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness || !connection) return;
    setMappingSaveError(null);
    setMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can configure Tally ledger mappings.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }
    if (!boundCompanyId) {
      const msg = 'Select and bind a Tally company before configuring ledger mappings.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    const trimmedLedgerName = mappingLedgerName.trim();
    const trimmedLedgerGuid = mappingLedgerGuid.trim();
    if (!trimmedLedgerName) {
      const msg = 'Tally ledger name is required.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setSavingMapping(true);
    try {
      const { error } = await supabase.rpc('upsert_tally_ledger_mapping', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_payment_method: mappingPaymentMethod,
        p_tally_ledger_name: trimmedLedgerName,
        p_tally_ledger_guid: trimmedLedgerGuid || null,
      });
      if (error) throw error;

      const okMsg = `Saved ${mappingPaymentMethod} -> ${trimmedLedgerName}`;
      setMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save Tally ledger mapping';
      setMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setSavingMapping(false);
    }
  };

  const activeSalesLedgerMapping =
    connection && boundCompanyId
      ? salesLedgerMappings.find(
          (m) => m.connection_id === connection.id && m.external_company_id.trim() === boundCompanyId,
        ) || null
      : null;

  const handleSaveSalesLedgerMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness || !connection) return;
    setSalesMappingSaveError(null);
    setSalesMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can configure the Tally Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }
    if (!boundCompanyId) {
      const msg = 'Select and bind a Tally company before configuring the Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    const trimmedName = salesLedgerName.trim();
    const trimmedGuid = salesLedgerGuid.trim();
    if (!trimmedName) {
      const msg = 'Tally Sales ledger name is required.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setSavingSalesMapping(true);
    try {
      const { error } = await supabase.rpc('upsert_tally_sales_ledger_mapping', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_tally_ledger_name: trimmedName,
        p_tally_ledger_guid: trimmedGuid || null,
      });
      if (error) throw error;

      const okMsg = `Saved default Sales ledger -> ${trimmedName}`;
      setSalesMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save Sales ledger mapping';
      setSalesMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setSavingSalesMapping(false);
    }
  };

  const handleDeleteSalesLedgerMapping = async () => {
    if (!currentBusiness || !activeSalesLedgerMapping) return;
    setSalesMappingSaveError(null);
    setSalesMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can remove the Tally Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setDeletingSalesMapping(true);
    try {
      const { error } = await supabase.rpc('delete_tally_sales_ledger_mapping', {
        p_mapping_id: activeSalesLedgerMapping.id,
      });
      if (error) throw error;

      setSalesLedgerName('');
      setSalesLedgerGuid('');
      const okMsg = 'Removed default Sales ledger mapping.';
      setSalesMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove Sales ledger mapping';
      setSalesMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setDeletingSalesMapping(false);
    }
  };

  const activeAgent = agents.find((a) => a.status === 'active');
    if (!activeAgent || connection.status === 'not_connected' || connection.status === 'disconnected') {
      toast.error('Cannot sync: pair and connect a local TallyPrime agent first.');
      return;
    }
    if (!connection.external_company_id?.trim()) {
      toast.error('Select a Tally company before starting synchronization.');
      return;
    }

    setRequestingSync(true);
    try {
      const nextConfig = {
        ...(connection.configuration || {}),
        sync_requested_at: new Date().toISOString(),
      };
      const { error } = await supabase
        .from('integration_connections')
        .update({
          configuration: nextConfig,
          updated_at: new Date().toISOString(),
        })
        .eq('id', connection.id);

      if (error) throw error;
      toast.success('Synchronization request queued. The local Tally agent will pick it up on its next poll.');
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to request sync';
      toast.error(msg);
    } finally {
      setRequestingSync(false);
    }
  };

  const handleSelectCompany = async (companyId: string) => {
    if (!connection) return;
    const discovered = ((connection.configuration?.discovered_companies as DiscoveredCompany[]) || []);
    const selected = discovered.find((c) => c.id === companyId);
    if (!selected) return;

    try {
      const { error } = await supabase
        .from('integration_connections')
        .update({
          external_company_id: selected.id,
          external_company_name: selected.name,
          updated_at: new Date().toISOString(),
        })
        .eq('id', connection.id);
      if (error) throw error;
      toast.success(`Bound Tally company: ${selected.name}`);
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to select Tally company';
      toast.error(msg);
    }
  };

  const handleUpdateIssueStatus = async (
    issueId: string,
    nextStatus: 'acknowledged' | 'resolved' | 'ignored'
  ) => {
    try {
      const { error } = await supabase
        .from('reconciliation_issues')
        .update({
          status: nextStatus,
          resolved_at: nextStatus === 'resolved' ? new Date().toISOString() : null,
        })
        .eq('id', issueId);
      if (error) throw error;

      const refresh = await refreshConnectionStatusAfterResolution(
        supabase,
        currentBusiness?.id,
        connection?.id,
      );
      if (refresh.errorMessage) {
        toast.error(
          `Reconciliation issue marked as ${nextStatus}, but connection status refresh failed: ${refresh.errorMessage}`
        );
      } else if (refresh.changed && refresh.status === 'connected') {
        toast.success(`Reconciliation issue marked as ${nextStatus}. Tally connection is now Connected.`);
      } else {
        toast.success(`Reconciliation issue marked as ${nextStatus}`);
      }
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update issue';
      toast.error(msg);
    }
  };

  const handleResolveConflict = async (
    conflictId: string,
    decision: 'accepted_tally' | 'kept_manual'
  ) => {
    try {
      const { error } = await supabase.rpc('resolve_sync_field_conflict', {
        p_conflict_id: conflictId,
        p_decision: decision,
      });
      if (error) throw error;

      const baseMsg =
        decision === 'accepted_tally'
          ? 'Accepted incoming TallyPrime value.'
          : 'Kept RecoverFlow manual value.';
      const refresh = await refreshConnectionStatusAfterResolution(
        supabase,
        currentBusiness?.id,
        connection?.id,
      );
      if (refresh.errorMessage) {
        toast.error(`${baseMsg} However, connection status refresh failed: ${refresh.errorMessage}`);
      } else if (refresh.changed && refresh.status === 'connected') {
        toast.success(`${baseMsg} Tally connection is now Connected.`);
      } else {
        toast.success(baseMsg);
      }
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to resolve field conflict';
      toast.error(msg);
    }
  };

  const handleConfirmRecoverStaleSync = async () => {
    if (!confirmRecoverLog || !currentBusiness?.id || !connection?.id || !isBusinessAdmin || recoveringSyncId) {
      return;
    }

    const targetLog = confirmRecoverLog;
    setRecoveringSyncId(targetLog.id);
    try {
      const { data, error } = await supabase.rpc('recover_stale_sync_run', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_sync_log_id: targetLog.id,
        p_reason: 'Manual stale sync recovery from Settings -> Integrations after abandoned running sync',
      });
      if (error) throw error;

      const res = (data || {}) as Partial<RecoverStaleSyncRunResult>;
      if (res.status !== 'failed') {
        throw new Error('Unexpected stale sync recovery response');
      }

      setConfirmRecoverLog(null);

      const refresh = await refreshConnectionStatusAfterResolution(
        supabase,
        currentBusiness.id,
        connection.id,
      );
      if (refresh.errorMessage) {
        toast.success('Stale sync run marked as failed for recovery.');
        toast.error(`Connection status refresh failed: ${refresh.errorMessage}`);
      } else if (refresh.changed && refresh.status === 'connected') {
        toast.success('Stale sync run marked as failed for recovery. Tally connection is now Connected.');
      } else {
        toast.success('Stale sync run marked as failed for recovery.');
      }
      fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to recover stale sync run';
      toast.error(msg);
    } finally {
      setRecoveringSyncId(null);
    }
  };

  const handleManualRefreshConnectionStatus = async () => {
    if (!currentBusiness?.id || !connection?.id || !isBusinessAdmin || refreshingConnStatus) {
      return;
    }

    setRefreshingConnStatus(true);
    try {
      const refresh = await refreshConnectionStatusAfterResolution(
        supabase,
        currentBusiness.id,
        connection.id,
      );
      if (refresh.errorMessage) {
        toast.error(`Connection status refresh failed: ${refresh.errorMessage}`);
      } else if (refresh.changed && refresh.status === 'connected') {
        toast.success('Tally connection status refreshed: Connected.');
      } else {
        const statusLabel = refresh.status
          ? STATUS_BADGE[refresh.status as TallyConnectionStatus]?.label || refresh.status
          : 'unchanged';
        toast.info(`Tally connection status remains ${statusLabel}.`);
      }
      fetchIntegrationsData();
    } finally {
      setRefreshingConnStatus(false);
    }
  };

  const isBusinessAdmin = currentRole === 'owner' || currentRole === 'admin';
  const boundCompanyId = connection?.external_company_id?.trim() || '';
  const visibleMappings = connection
    ? ledgerMappings.filter((m) => m.connection_id === connection.id)
    : [];

  const handleSelectMappingMethod = (method: TallyPaymentMethod) => {
    setMappingPaymentMethod(method);
    setMappingSaveError(null);
    setMappingSaveSuccess(null);
    const existing = visibleMappings.find(
      (m) =>
        m.payment_method === method &&
        (!boundCompanyId || m.external_company_id.trim() === boundCompanyId),
    );
    if (existing) {
      setMappingLedgerName(existing.tally_ledger_name);
      setMappingLedgerGuid(existing.tally_ledger_guid || '');
    } else {
      setMappingLedgerName('');
      setMappingLedgerGuid('');
    }
  };

  const handleSaveLedgerMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness || !connection) return;
    setMappingSaveError(null);
    setMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can configure Tally ledger mappings.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }
    if (!boundCompanyId) {
      const msg = 'Select and bind a Tally company before configuring ledger mappings.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    const trimmedLedgerName = mappingLedgerName.trim();
    const trimmedLedgerGuid = mappingLedgerGuid.trim();
    if (!trimmedLedgerName) {
      const msg = 'Tally ledger name is required.';
      setMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setSavingMapping(true);
    try {
      const { error } = await supabase.rpc('upsert_tally_ledger_mapping', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_payment_method: mappingPaymentMethod,
        p_tally_ledger_name: trimmedLedgerName,
        p_tally_ledger_guid: trimmedLedgerGuid || null,
      });
      if (error) throw error;

      const okMsg = `Saved ${mappingPaymentMethod} -> ${trimmedLedgerName}`;
      setMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save Tally ledger mapping';
      setMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setSavingMapping(false);
    }
  };

  const activeSalesLedgerMapping =
    connection && boundCompanyId
      ? salesLedgerMappings.find(
          (m) => m.connection_id === connection.id && m.external_company_id.trim() === boundCompanyId,
        ) || null
      : null;

  const handleSaveSalesLedgerMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness || !connection) return;
    setSalesMappingSaveError(null);
    setSalesMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can configure the Tally Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }
    if (!boundCompanyId) {
      const msg = 'Select and bind a Tally company before configuring the Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    const trimmedName = salesLedgerName.trim();
    const trimmedGuid = salesLedgerGuid.trim();
    if (!trimmedName) {
      const msg = 'Tally Sales ledger name is required.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setSavingSalesMapping(true);
    try {
      const { error } = await supabase.rpc('upsert_tally_sales_ledger_mapping', {
        p_business_id: currentBusiness.id,
        p_connection_id: connection.id,
        p_tally_ledger_name: trimmedName,
        p_tally_ledger_guid: trimmedGuid || null,
      });
      if (error) throw error;

      const okMsg = `Saved default Sales ledger -> ${trimmedName}`;
      setSalesMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save Sales ledger mapping';
      setSalesMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setSavingSalesMapping(false);
    }
  };

  const handleDeleteSalesLedgerMapping = async () => {
    if (!currentBusiness || !activeSalesLedgerMapping) return;
    setSalesMappingSaveError(null);
    setSalesMappingSaveSuccess(null);

    if (!isBusinessAdmin) {
      const msg = 'Only business owners or admins can remove the Tally Sales ledger mapping.';
      setSalesMappingSaveError(msg);
      toast.error(msg);
      return;
    }

    setDeletingSalesMapping(true);
    try {
      const { error } = await supabase.rpc('delete_tally_sales_ledger_mapping', {
        p_mapping_id: activeSalesLedgerMapping.id,
      });
      if (error) throw error;

      setSalesLedgerName('');
      setSalesLedgerGuid('');
      const okMsg = 'Removed default Sales ledger mapping.';
      setSalesMappingSaveSuccess(okMsg);
      toast.success(okMsg);
      await fetchIntegrationsData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove Sales ledger mapping';
      setSalesMappingSaveError(msg);
      toast.error(msg);
    } finally {
      setDeletingSalesMapping(false);
    }
  };

  const activeAgent = agents.find((a) => a.status === 'active');
  const openIssues = issues.filter((i) => i.status === 'open');
  const effectiveStatus: TallyConnectionStatus =
    (openIssues.length > 0 || fieldConflicts.length > 0) && connection?.status === 'connected'
      ? 'reconciliation_required'
      : connection?.status || 'not_connected';
  const statusMeta = STATUS_BADGE[effectiveStatus];
  const discoveredCompanies =
    ((connection?.configuration?.discovered_companies as DiscoveredCompany[]) || []);

  return (
    <div className="space-y-6">
      {migrationMissing && (
        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <strong>Database migration required for Tally &amp; Import History:</strong> Apply{' '}
            <code className="px-1 py-0.5 rounded bg-amber-100 font-mono">
              supabase/migrations/20261215000001_data_portability_and_tally.sql
            </code>{' '}
            to your Supabase project to enable Tally pairing, checkpoints, sync logs, and reconciliation tracking.
          </div>
        </div>
      )}

      {/* SECTION A: Excel / CSV Integration */}
      <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
        <CardHeader className="border-b border-slate-100 pb-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
                <FileSpreadsheet className="w-5 h-5" />
              </div>
              <div>
                <CardTitle className="text-base font-bold text-slate-900">
                  Excel &amp; CSV Data Portability
                </CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Import and export workbooks (.xlsx / .xls / .csv), templates, and audit history independently of Tally
                </CardDescription>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 self-start">
              READY
            </span>
          </div>
        </CardHeader>

        <CardContent className="pt-4 space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/import-export?tab=import')}
              className="text-xs h-9 justify-start gap-2 bg-white"
            >
              <Upload className="w-3.5 h-3.5 text-emerald-600" />
              Import Excel
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/import-export?tab=import')}
              className="text-xs h-9 justify-start gap-2 bg-white"
            >
              <Upload className="w-3.5 h-3.5 text-blue-600" />
              Import CSV
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/import-export?tab=export')}
              className="text-xs h-9 justify-start gap-2 bg-white"
            >
              <Download className="w-3.5 h-3.5 text-emerald-600" />
              Export Excel
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/import-export?tab=export')}
              className="text-xs h-9 justify-start gap-2 bg-white"
            >
              <Download className="w-3.5 h-3.5 text-slate-600" />
              Export CSV
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/import-export?tab=templates')}
              className="text-xs h-9 justify-start gap-2 bg-white"
            >
              <FileDown className="w-3.5 h-3.5 text-indigo-600" />
              Templates
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/import-export?tab=history')}
              className="text-xs h-9 justify-start gap-2 bg-white"
            >
              <History className="w-3.5 h-3.5 text-amber-600" />
              History ({recentBatches.length})
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* SECTION B: Optional TallyPrime Integration */}
      <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
        <CardHeader className="border-b border-slate-100 pb-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                <Server className="w-5 h-5" />
              </div>
              <div>
                <CardTitle className="text-base font-bold text-slate-900">
                  TallyPrime Integration (Optional, TallyPrime → RecoverFlow)
                </CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Import Tally Excel/CSV reports immediately or connect the local Windows Python sync agent over HTTPS
                </CardDescription>
              </div>
            </div>

            <span className={`px-2.5 py-1 rounded-full text-[11px] font-bold self-start ${statusMeta.className}`}>
              {statusMeta.label}
            </span>
          </div>
        </CardHeader>

        <CardContent className="pt-4 space-y-5">
          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={handleGeneratePairingCode}
              disabled={generatingCode || migrationMissing}
              className="bg-blue-600 hover:bg-blue-700 text-white text-xs h-9 gap-1.5"
            >
              <Link2 className="w-3.5 h-3.5" />
              {activeAgent ? 'Pair Another / Rotate Agent' : 'Connect TallyPrime'}
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={() => navigate('/import-export?tab=import&source=tally_file')}
              className="text-xs h-9 gap-1.5"
            >
              <Upload className="w-3.5 h-3.5 text-emerald-600" />
              Upload Tally File Export
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={() => setShowAgentGuide(!showAgentGuide)}
              className="text-xs h-9 gap-1.5"
            >
              <Terminal className="w-3.5 h-3.5 text-slate-600" />
              {showAgentGuide ? 'Hide Local Agent Setup' : 'Local Sync Agent Setup'}
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={handleTestConnection}
              disabled={testingConn || loading}
              className="text-xs h-9 gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingConn ? 'animate-spin' : ''}`} />
              Test Connection
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={handleRequestSync}
              disabled={requestingSync || !activeAgent}
              className="text-xs h-9 gap-1.5 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${requestingSync ? 'animate-spin' : ''}`} />
              Start Synchronization
            </Button>

            {isBusinessAdmin && connection?.id && connection.status === 'reconciliation_required' && (
              <Button
                size="sm"
                variant="outline"
                onClick={handleManualRefreshConnectionStatus}
                disabled={refreshingConnStatus || loading}
                className="text-xs h-9 gap-1.5 border-orange-200 text-orange-800 hover:bg-orange-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshingConnStatus ? 'animate-spin' : ''}`} />
                {refreshingConnStatus ? 'Refreshing Status...' : 'Refresh Connection Status'}
              </Button>
            )}

            {(activeAgent || (connection && connection.status !== 'not_connected' && connection.status !== 'disconnected')) && (
              <Button
                size="sm"
                variant="outline"
                onClick={handleDisconnect}
                disabled={disconnecting}
                className="text-xs h-9 gap-1.5 border-rose-200 text-rose-600 hover:bg-rose-50 ml-auto"
              >
                <Unplug className="w-3.5 h-3.5" />
                {disconnecting ? 'Disconnecting...' : 'Disconnect Agent'}
              </Button>
            )}
          </div>

          {/* Pairing Code Display (shown once after generation) */}
          {pairingCode && (
            <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold text-blue-900 flex items-center gap-1.5">
                  <KeyRound className="w-4 h-4 text-blue-600" />
                  Single-Use Agent Pairing Code
                </span>
                <span className="text-[11px] text-blue-700">
                  Expires: {formatDateTime(pairingCode.expiresAt)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <code className="px-3 py-1.5 rounded-lg bg-white border border-blue-200 font-mono text-sm font-bold tracking-wider text-slate-900">
                  {pairingCode.code}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    navigator.clipboard.writeText(pairingCode.code);
                    toast.success('Pairing code copied to clipboard');
                  }}
                  className="h-8 text-xs bg-white gap-1"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copy
                </Button>
              </div>
              <p className="text-[11px] text-blue-800">
                Enter this code once in the local Python sync agent on your Tally Windows PC. It will exchange the code for a scoped device credential stored securely via Windows DPAPI.
              </p>
            </div>
          )}

          {/* Local Python Agent Setup Instructions */}
          {showAgentGuide && (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
              <div className="font-bold text-slate-900">Local Python Sync Agent (`tally-sync-agent/`)</div>
              <p className="text-slate-600">
                Runs on the Windows PC where TallyPrime is installed. Connects locally to Tally XML/HTTP (default{' '}
                <code className="font-mono">http://localhost:9000</code>) and pushes normalized data over outbound HTTPS.
              </p>
              <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 font-mono text-[11px] overflow-x-auto leading-relaxed">
{`cd tally-sync-agent
pip install -r requirements.txt
copy config.example.json config.json
python -m app.main test-tally
python -m app.main pair --code ${pairingCode?.code || 'RF-XXXX-XXXX'}
python -m app.main sync-once`}
              </pre>
            </div>
          )}

          {/* Connection & Company Details */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Paired Agent</span>
              <span className="text-sm font-bold text-slate-900 block mt-0.5">
                {activeAgent ? activeAgent.agent_name : 'No active agent'}
              </span>
              <span className="text-[11px] text-slate-500 block">
                {activeAgent?.last_heartbeat_at
                  ? `Heartbeat: ${formatDateTime(activeAgent.last_heartbeat_at)}`
                  : 'Waiting for agent heartbeat'}
              </span>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Bound Tally Company</span>
              {discoveredCompanies.length > 0 ? (
                <div className="mt-1">
                  <Select
                    value={connection?.external_company_id || ''}
                    onValueChange={handleSelectCompany}
                  >
                    <SelectTrigger className="h-8 text-xs bg-white">
                      <SelectValue placeholder="Select Tally company" />
                    </SelectTrigger>
                    <SelectContent>
                      {discoveredCompanies.map((c) => (
                        <SelectItem key={c.id} value={c.id} className="text-xs">
                          {c.name} {c.gstin ? `(${c.gstin})` : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <>
                  <span className="text-sm font-bold text-slate-900 block mt-0.5">
                    {connection?.external_company_name || 'Not selected'}
                  </span>
                  <span className="text-[11px] text-slate-500 block font-mono">
                    {connection?.external_company_id || 'Agent reports companies on pairing'}
                  </span>
                </>
              )}
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Last Synchronization</span>
              <span className="text-sm font-bold text-slate-900 block mt-0.5">
                {connection?.last_sync_at ? formatDateTime(connection.last_sync_at) : 'Never synced'}
              </span>
              <span className="text-[11px] text-rose-600 block truncate">
                {connection?.last_error || ''}
              </span>
            </div>
          </div>

          {/* Read-only Outbound Entitlement Status */}
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div>
              <span className="text-[10px] text-slate-500 uppercase font-semibold block">
                Outbound Receipt Synchronization Entitlement
              </span>
              {entitlementState === 'loading' && (
                <span className="text-slate-600 font-medium">Checking outbound entitlement...</span>
              )}
              {entitlementState === 'enabled' && (
                <span className="text-emerald-700 font-semibold">
                  Outbound synchronization enabled.{entitlementReason ? ` (${entitlementReason})` : ''}
                </span>
              )}
              {entitlementState === 'disabled' && (
                <span className="text-slate-700 font-medium">
                  Outbound synchronization disabled.{entitlementReason ? ` (${entitlementReason})` : ''}
                </span>
              )}
              {entitlementState === 'error' && (
                <span className="text-rose-600 font-medium">
                  Unable to verify outbound entitlement{entitlementError ? `: ${entitlementError}` : '.'}
                </span>
              )}
            </div>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase self-start sm:self-center ${
                entitlementState === 'enabled'
                  ? 'bg-emerald-100 text-emerald-800'
                  : entitlementState === 'error'
                    ? 'bg-rose-100 text-rose-800'
                    : 'bg-slate-200 text-slate-700'
              }`}
            >
              {entitlementState === 'loading'
                ? 'Checking'
                : entitlementState === 'enabled'
                  ? 'Enabled'
                  : entitlementState === 'error'
                    ? 'Error'
                    : 'Disabled'}
            </span>
          </div>

          {/* Tally Ledger Mapping */}
          <div className="space-y-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
              <div>
                <Label className="text-xs font-bold text-slate-900">
                  Tally Ledger Mapping (Cash / Bank Ledgers for Outbound Receipts)
                </Label>
                <p className="text-[11px] text-slate-500">
                  Map each RecoverFlow payment method to its exact TallyPrime Cash or Bank ledger for the bound company.
                </p>
              </div>
              {boundCompanyId && (
                <span className="text-[11px] font-mono text-slate-600">
                  {connection?.external_company_name || 'Bound Company'} ({boundCompanyId})
                </span>
              )}
            </div>

            {!connection ? (
              <div className="text-xs text-slate-500">
                Connect TallyPrime and bind a company to configure ledger mappings.
              </div>
            ) : (
              <>
                <form onSubmit={handleSaveLedgerMapping} className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                  <div className="md:col-span-3 space-y-1">
                    <Label htmlFor="tally-mapping-method" className="text-[11px] font-semibold text-slate-700">
                      Payment Method
                    </Label>
                    <Select
                      value={mappingPaymentMethod}
                      onValueChange={(val) => handleSelectMappingMethod(val as TallyPaymentMethod)}
                      disabled={savingMapping || !isBusinessAdmin}
                    >
                      <SelectTrigger id="tally-mapping-method" className="h-9 text-xs bg-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {TALLY_PAYMENT_METHODS.map((method) => (
                          <SelectItem key={method} value={method} className="text-xs">
                            {method}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="md:col-span-4 space-y-1">
                    <Label htmlFor="tally-mapping-ledger-name" className="text-[11px] font-semibold text-slate-700">
                      Tally Ledger Name
                    </Label>
                    <Input
                      id="tally-mapping-ledger-name"
                      type="text"
                      value={mappingLedgerName}
                      onChange={(e) => setMappingLedgerName(e.target.value)}
                      placeholder="e.g. RF Test Bank 1"
                      disabled={savingMapping || !isBusinessAdmin || !boundCompanyId}
                      className="h-9 text-xs bg-white"
                      required
                    />
                  </div>

                  <div className="md:col-span-3 space-y-1">
                    <Label htmlFor="tally-mapping-ledger-guid" className="text-[11px] font-semibold text-slate-700">
                      Tally Ledger GUID (Optional)
                    </Label>
                    <Input
                      id="tally-mapping-ledger-guid"
                      type="text"
                      value={mappingLedgerGuid}
                      onChange={(e) => setMappingLedgerGuid(e.target.value)}
                      placeholder="Optional Tally GUID"
                      disabled={savingMapping || !isBusinessAdmin || !boundCompanyId}
                      className="h-9 text-xs bg-white font-mono"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={savingMapping || !isBusinessAdmin || !boundCompanyId || !mappingLedgerName.trim()}
                      className="w-full h-9 text-xs bg-blue-600 hover:bg-blue-700 text-white"
                    >
                      {savingMapping ? 'Saving...' : 'Save Mapping'}
                    </Button>
                  </div>
                </form>

                {!isBusinessAdmin && (
                  <p className="text-[11px] text-amber-700">
                    Read-only: business owner or admin role is required to save Tally ledger mappings.
                  </p>
                )}
                {!boundCompanyId && (
                  <p className="text-[11px] text-amber-700">
                    Bind a Tally company above before saving ledger mappings.
                  </p>
                )}
                {mappingSaveError && (
                  <p className="text-[11px] text-rose-600 font-medium">{mappingSaveError}</p>
                )}
                {mappingSaveSuccess && (
                  <p className="text-[11px] text-emerald-700 font-medium">{mappingSaveSuccess}</p>
                )}
                {ledgerMappingsError && (
                  <p className="text-[11px] text-rose-600 font-medium">
                    Failed to load mappings: {ledgerMappingsError}
                  </p>
                )}

                <div className="border border-slate-200 rounded-xl overflow-x-auto bg-white text-xs">
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                      <tr>
                        <th className="py-2 px-3">Payment Method</th>
                        <th className="py-2 px-3">Tally Ledger Name</th>
                        <th className="py-2 px-3">Tally Ledger GUID</th>
                        <th className="py-2 px-3">Updated</th>
                        <th className="py-2 px-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {loading ? (
                        <tr>
                          <td colSpan={5} className="text-center py-4 text-slate-400">
                            Loading ledger mappings...
                          </td>
                        </tr>
                      ) : visibleMappings.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="text-center py-4 text-slate-400">
                            No Tally ledger mappings configured yet.
                          </td>
                        </tr>
                      ) : (
                        visibleMappings.map((m) => (
                          <tr key={m.id} className="hover:bg-slate-50">
                            <td className="py-2 px-3 font-medium text-slate-900">{m.payment_method}</td>
                            <td className="py-2 px-3 text-slate-800">{m.tally_ledger_name}</td>
                            <td className="py-2 px-3 font-mono text-[11px] text-slate-600">
                              {m.tally_ledger_guid || '-'}
                            </td>
                            <td className="py-2 px-3 text-slate-600">{formatDateTime(m.updated_at)}</td>
                            <td className="py-2 px-3 text-right">
                              <button
                                type="button"
                                onClick={() => {
                                  setMappingPaymentMethod(m.payment_method);
                                  setMappingLedgerName(m.tally_ledger_name);
                                  setMappingLedgerGuid(m.tally_ledger_guid || '');
                                  setMappingSaveError(null);
                                  setMappingSaveSuccess(null);
                                }}
                                className="text-[11px] font-semibold text-blue-600 hover:underline"
                              >
                                Edit
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Default Sales Ledger Mapping (for Outbound Invoices) */}
          <div className="space-y-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
              <div>
                <Label className="text-xs font-bold text-slate-900">
                  Default Sales Ledger Mapping (Sales Ledger for Outbound Invoices)
                </Label>
                <p className="text-[11px] text-slate-500">
                  Configure the single default TallyPrime Sales ledger used when exporting RecoverFlow invoices (separate from Cash / Bank receipt ledgers).
                </p>
              </div>
              {boundCompanyId && (
                <span className="text-[11px] font-mono text-slate-600">
                  {connection?.external_company_name || 'Bound Company'} ({boundCompanyId})
                </span>
              )}
            </div>

            {!connection ? (
              <div className="text-xs text-slate-500">
                Connect TallyPrime and bind a company to configure the default Sales ledger mapping.
              </div>
            ) : (
              <>
                <form onSubmit={handleSaveSalesLedgerMapping} className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
                  <div className="md:col-span-5 space-y-1">
                    <Label htmlFor="tally-sales-ledger-name" className="text-[11px] font-semibold text-slate-700">
                      Tally Sales Ledger Name
                    </Label>
                    <Input
                      id="tally-sales-ledger-name"
                      type="text"
                      value={salesLedgerName}
                      onChange={(e) => setSalesLedgerName(e.target.value)}
                      placeholder="e.g. Sales Accounts or RF Test Sales"
                      disabled={savingSalesMapping || deletingSalesMapping || !isBusinessAdmin || !boundCompanyId}
                      className="h-9 text-xs bg-white"
                      required
                    />
                  </div>

                  <div className="md:col-span-4 space-y-1">
                    <Label htmlFor="tally-sales-ledger-guid" className="text-[11px] font-semibold text-slate-700">
                      Tally Ledger GUID (Optional)
                    </Label>
                    <Input
                      id="tally-sales-ledger-guid"
                      type="text"
                      value={salesLedgerGuid}
                      onChange={(e) => setSalesLedgerGuid(e.target.value)}
                      placeholder="Optional Tally GUID"
                      disabled={savingSalesMapping || deletingSalesMapping || !isBusinessAdmin || !boundCompanyId}
                      className="h-9 text-xs bg-white font-mono"
                    />
                  </div>

                  <div className="md:col-span-3 flex items-center gap-2">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={savingSalesMapping || deletingSalesMapping || !isBusinessAdmin || !boundCompanyId || !salesLedgerName.trim()}
                      className="flex-1 h-9 text-xs bg-blue-600 hover:bg-blue-700 text-white"
                    >
                      {savingSalesMapping ? 'Saving...' : activeSalesLedgerMapping ? 'Update Sales Ledger' : 'Save Sales Ledger'}
                    </Button>
                    {activeSalesLedgerMapping && isBusinessAdmin && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={handleDeleteSalesLedgerMapping}
                        disabled={savingSalesMapping || deletingSalesMapping}
                        className="h-9 text-xs border-rose-200 text-rose-700 hover:bg-rose-50"
                      >
                        {deletingSalesMapping ? 'Removing...' : 'Remove'}
                      </Button>
                    )}
                  </div>
                </form>

                {!isBusinessAdmin && (
                  <p className="text-[11px] text-amber-700">
                    Read-only: business owner or admin role is required to modify the Tally Sales ledger mapping.
                  </p>
                )}
                {!boundCompanyId && (
                  <p className="text-[11px] text-amber-700">
                    Bind a Tally company above before configuring the default Sales ledger mapping.
                  </p>
                )}
                {salesMappingSaveError && (
                  <p className="text-[11px] text-rose-600 font-medium">{salesMappingSaveError}</p>
                )}
                {salesMappingSaveSuccess && (
                  <p className="text-[11px] text-emerald-700 font-medium">{salesMappingSaveSuccess}</p>
                )}
                {salesLedgerMappingsError && (
                  <p className="text-[11px] text-rose-600 font-medium">
                    Failed to load Sales ledger mapping: {salesLedgerMappingsError}
                  </p>
                )}

                <div className="border border-slate-200 rounded-xl overflow-x-auto bg-white text-xs">
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                      <tr>
                        <th className="py-2 px-3">Bound Company</th>
                        <th className="py-2 px-3">Tally Sales Ledger Name</th>
                        <th className="py-2 px-3">Tally Ledger GUID</th>
                        <th className="py-2 px-3">Updated</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {loading ? (
                        <tr>
                          <td colSpan={4} className="text-center py-4 text-slate-400">
                            Loading Sales ledger mapping...
                          </td>
                        </tr>
                      ) : !activeSalesLedgerMapping ? (
                        <tr>
                          <td colSpan={4} className="text-center py-4 text-slate-400">
                            No default Sales ledger configured for this company yet.
                          </td>
                        </tr>
                      ) : (
                        <tr className="hover:bg-slate-50">
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-600">
                            {activeSalesLedgerMapping.external_company_id}
                          </td>
                          <td className="py-2 px-3 font-medium text-slate-900">
                            {activeSalesLedgerMapping.tally_ledger_name}
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-600">
                            {activeSalesLedgerMapping.tally_ledger_guid || '-'}
                          </td>
                          <td className="py-2 px-3 text-slate-600">
                            {formatDateTime(activeSalesLedgerMapping.updated_at)}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Protected Field Conflicts */}
          {fieldConflicts.length > 0 && (
            <div className="space-y-2">
              <Label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600" />
                Protected Field Conflicts ({fieldConflicts.length} pending)
              </Label>
              <div className="border border-amber-200 rounded-xl overflow-x-auto max-h-64 text-xs">
                <table className="w-full text-left">
                  <thead className="bg-amber-50/70 border-b border-amber-200 text-[10px] uppercase font-semibold text-amber-900 sticky top-0">
                    <tr>
                      <th className="py-2 px-3">Record</th>
                      <th className="py-2 px-3">Field</th>
                      <th className="py-2 px-3">RecoverFlow (Protected)</th>
                      <th className="py-2 px-3">Tally Incoming</th>
                      <th className="py-2 px-3 text-right">Decision</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-amber-100 bg-white">
                    {fieldConflicts.map((c) => (
                      <tr key={c.id} className="hover:bg-amber-50/30">
                        <td className="py-2 px-3 font-medium text-slate-900">
                          <span className="capitalize">{c.entity_type.replace('_', ' ')}</span>:{' '}
                          <span className="font-mono">{c.external_reference || c.external_id}</span>
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px] text-slate-700">{c.field_name}</td>
                        <td className="py-2 px-3 text-slate-800">{c.previous_value || '-'}</td>
                        <td className="py-2 px-3 font-semibold text-blue-700">{c.incoming_value || '-'}</td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex gap-2">
                            <button
                              type="button"
                              onClick={() => handleResolveConflict(c.id, 'accepted_tally')}
                              className="text-[11px] font-semibold text-blue-600 hover:underline"
                            >
                              Accept Tally
                            </button>
                            <button
                              type="button"
                              onClick={() => handleResolveConflict(c.id, 'kept_manual')}
                              className="text-[11px] font-semibold text-slate-600 hover:underline"
                            >
                              Keep Manual
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Reconciliation Issues */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4 text-orange-600" />
                Reconciliation Issues ({openIssues.length} open)
              </Label>
            </div>

            {issues.length === 0 ? (
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500">
                No reconciliation discrepancies flagged.
              </div>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-x-auto max-h-64 text-xs">
                <table className="w-full text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500 sticky top-0">
                    <tr>
                      <th className="py-2 px-3">Type</th>
                      <th className="py-2 px-3">Reference</th>
                      <th className="py-2 px-3">Description</th>
                      <th className="py-2 px-3 text-right">Expected / Actual</th>
                      <th className="py-2 px-3 text-center">Status</th>
                      <th className="py-2 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {issues.map((issue) => (
                      <tr key={issue.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 font-mono text-[11px] text-slate-700">
                          {issue.issue_type.replace('_', ' ')}
                        </td>
                        <td className="py-2 px-3 font-mono font-semibold text-slate-900">
                          {issue.external_reference || issue.external_id || '-'}
                        </td>
                        <td className="py-2 px-3 text-slate-700 max-w-sm">{issue.description}</td>
                        <td className="py-2 px-3 text-right font-mono text-[11px]">
                          {issue.expected_value !== null ? formatCurrency(issue.expected_value) : '-'} /{' '}
                          {issue.actual_value !== null ? formatCurrency(issue.actual_value) : '-'}
                        </td>
                        <td className="py-2 px-3 text-center">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              issue.status === 'resolved'
                                ? 'bg-emerald-100 text-emerald-800'
                                : issue.status === 'open'
                                  ? 'bg-orange-100 text-orange-800'
                                  : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {issue.status}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          {issue.status === 'open' && (
                            <div className="inline-flex gap-1">
                              <button
                                type="button"
                                onClick={() => handleUpdateIssueStatus(issue.id, 'resolved')}
                                className="text-[11px] font-semibold text-emerald-700 hover:underline px-1"
                              >
                                Resolve
                              </button>
                              <button
                                type="button"
                                onClick={() => handleUpdateIssueStatus(issue.id, 'acknowledged')}
                                className="text-[11px] font-semibold text-blue-600 hover:underline px-1"
                              >
                                Acknowledge
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Synchronization History */}
          <div className="space-y-2">
            <Label className="text-xs font-bold text-slate-800">
              Synchronization History ({syncLogs.length})
            </Label>
            <div className="border border-slate-200 rounded-xl overflow-x-auto text-xs">
              <table className="w-full text-left">
                <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                  <tr>
                    <th className="py-2 px-3">Started</th>
                    <th className="py-2 px-3">Sync Type</th>
                    <th className="py-2 px-3 text-right">Processed</th>
                    <th className="py-2 px-3 text-right">Created</th>
                    <th className="py-2 px-3 text-right">Updated</th>
                    <th className="py-2 px-3 text-right">Failed</th>
                    <th className="py-2 px-3 text-center">Status</th>
                    <th className="py-2 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {syncLogs.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="text-center py-6 text-slate-400">
                        No Tally agent synchronization runs recorded yet.
                      </td>
                    </tr>
                  ) : (
                    syncLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 text-slate-600">{formatDateTime(log.started_at)}</td>
                        <td className="py-2 px-3 capitalize font-medium text-slate-800">{log.sync_type}</td>
                        <td className="py-2 px-3 text-right font-mono">{log.records_processed}</td>
                        <td className="py-2 px-3 text-right font-mono text-emerald-700">{log.records_created}</td>
                        <td className="py-2 px-3 text-right font-mono text-blue-700">{log.records_updated}</td>
                        <td className="py-2 px-3 text-right font-mono text-rose-700">{log.records_failed}</td>
                        <td className="py-2 px-3 text-center">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              log.status === 'completed'
                                ? 'bg-emerald-100 text-emerald-800'
                                : log.status === 'failed'
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {log.status === 'completed' && <CheckCircle2 className="w-3 h-3" />}
                            {log.status === 'failed' && <XCircle className="w-3 h-3" />}
                            {log.status}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-right">
                          {isBusinessAdmin && Boolean(connection?.id) && isStaleRunningSyncLog(log) ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={recoveringSyncId !== null}
                              onClick={() => setConfirmRecoverLog(log)}
                              className="h-7 px-2 text-[11px] font-semibold text-amber-800 border-amber-300 hover:bg-amber-50"
                            >
                              {recoveringSyncId === log.id ? 'Recovering...' : 'Recover Stale Run'}
                            </Button>
                          ) : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </CardContent>
      </Card>

      <AlertDialog
        open={confirmRecoverLog !== null}
        onOpenChange={(open) => {
          if (!open && recoveringSyncId === null) {
            setConfirmRecoverLog(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Recover Stale Sync Run?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmRecoverLog
                ? `This marks the abandoned "${confirmRecoverLog.sync_type}" sync run (started ${formatDateTime(confirmRecoverLog.started_at)}) as failed for recovery. It does not rerun the sync or modify invoices, payments, customers, checkpoints, or Tally vouchers.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={recoveringSyncId !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={recoveringSyncId !== null}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirmRecoverStaleSync();
              }}
              className="bg-amber-600 hover:bg-amber-700 text-white"
            >
              {recoveringSyncId !== null ? 'Recovering...' : 'Recover Stale Run'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
