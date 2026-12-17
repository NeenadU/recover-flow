import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { Business, BusinessMember, BusinessRole, BusinessSettings } from '@/types/database';
import {
  classifyAuthError,
  extractErrorMessage,
  parseAuthCallbackParams,
  resolveMembershipsAndPendingWorkspace,
} from '@/lib/auth/onboardingRouting';
import { toast } from 'sonner';

interface AuthContextType {
  user: User | null;
  session: Session | null;
  currentBusiness: Business | null;
  currentRole: BusinessRole | null;
  businesses: Business[];
  rolesByBusinessId: Record<string, BusinessRole>;
  incompleteBusiness: Business | null;
  settings: BusinessSettings | null;
  loading: boolean;
  needsOnboarding: boolean;
  workspaceError: string | null;
  isPasswordRecovery: boolean;
  authCallbackError: string | null;
  refreshBusiness: () => Promise<void>;
  switchBusiness: (businessId: string) => Promise<void>;
  updateSettings: (newSettings: Partial<BusinessSettings>) => Promise<boolean>;
  loadDemoData: () => Promise<boolean>;
  signOut: () => Promise<void>;
  clearPasswordRecovery: () => void;
  clearAuthCallbackError: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const ACTIVE_BUSINESS_STORAGE_KEY = 'recoverflow_active_business_id';

function cleanAuthUrlParams(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  const authQueryKeys = ['code', 'token_hash', 'type', 'error', 'error_code', 'error_description'];
  let modified = false;

  for (const key of authQueryKeys) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      modified = true;
    }
  }

  const hash = url.hash || '';
  if (
    hash.includes('access_token=') ||
    hash.includes('refresh_token=') ||
    hash.includes('error=') ||
    hash.includes('type=')
  ) {
    url.hash = '';
    modified = true;
  }

  if (modified) {
    window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [currentBusiness, setCurrentBusiness] = useState<Business | null>(null);
  const [currentRole, setCurrentRole] = useState<BusinessRole | null>(null);
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [rolesByBusinessId, setRolesByBusinessId] = useState<Record<string, BusinessRole>>({});
  const [incompleteBusiness, setIncompleteBusiness] = useState<Business | null>(null);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [needsOnboarding, setNeedsOnboarding] = useState<boolean>(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState<boolean>(false);
  const [authCallbackError, setAuthCallbackError] = useState<string | null>(null);

  const loadedUserIdRef = useRef<string | null>(null);
  const workspaceResolvedUserIdRef = useRef<string | null>(null);
  const profileSyncedUserIdRef = useRef<string | null>(null);
  const fetchPromiseRef = useRef<Promise<void> | null>(null);
  const sessionApplyPromiseRef = useRef<Promise<void> | null>(null);

  const ensureUserProfile = useCallback(async (authUser: User) => {
    if (profileSyncedUserIdRef.current === authUser.id) return;
    profileSyncedUserIdRef.current = authUser.id;

    try {
      const { data: existingProfile, error: fetchError } = await supabase
        .from('profiles')
        .select('id')
        .eq('id', authUser.id)
        .maybeSingle();

      if (fetchError) {
        console.warn('Could not check user profile:', fetchError.message);
        return;
      }

      if (!existingProfile) {
        const meta = (authUser.user_metadata || {}) as Record<string, unknown>;
        const { error: upsertError } = await supabase.from('profiles').upsert({
          id: authUser.id,
          first_name: typeof meta.first_name === 'string' ? meta.first_name : null,
          last_name: typeof meta.last_name === 'string' ? meta.last_name : null,
          email: authUser.email ?? null,
          updated_at: new Date().toISOString(),
        });

        if (upsertError) {
          console.warn('Could not initialize user profile:', upsertError.message);
        }
      }
    } catch (err) {
      console.warn('Unexpected error syncing profile:', err);
    }
  }, []);

  const loadSettingsForBusiness = useCallback(async (businessId: string, role: BusinessRole | null) => {
    const { data: settingsData, error: settingsError } = await supabase
      .from('business_settings')
      .select('*')
      .eq('business_id', businessId)
      .maybeSingle();

    if (settingsError) {
      console.warn('Error loading business settings:', settingsError.message);
      setSettings(null);
      return;
    }

    if (settingsData) {
      setSettings(settingsData as BusinessSettings);
      return;
    }

    // Backfill missing business_settings safely via server RPC (computes counter from existing invoices)
    if (role) {
      const { data: ensuredSettings, error: ensureError } = await supabase.rpc('ensure_business_settings', {
        p_business_id: businessId,
      });

      if (ensureError) {
        console.warn('Could not initialize default business settings:', ensureError.message);
        setSettings(null);
        return;
      }
      if (ensuredSettings) {
        setSettings(ensuredSettings as BusinessSettings);
      }
    } else {
      setSettings(null);
    }
  }, []);

  const fetchBusinessesForUser = useCallback(
    async (userId: string) => {
      if (fetchPromiseRef.current) {
        return fetchPromiseRef.current;
      }

      const task = (async () => {
        try {
          setWorkspaceError(null);

          const [membersResult, businessesResult] = await Promise.all([
            supabase
              .from('business_members')
              .select('id, business_id, user_id, role, created_at')
              .eq('user_id', userId)
              .order('created_at', { ascending: false }),
            supabase.from('businesses').select('*').order('created_at', { ascending: false }),
          ]);

          if (membersResult.error) throw membersResult.error;
          if (businessesResult.error) throw businessesResult.error;

          const savedBusinessId = localStorage.getItem(ACTIVE_BUSINESS_STORAGE_KEY);
          const resolution = resolveMembershipsAndPendingWorkspace({
            userId,
            memberships: (membersResult.data || []) as BusinessMember[],
            businesses: (businessesResult.data || []) as Business[],
            savedBusinessId,
          });

          setBusinesses(resolution.activeBusinesses);
          setRolesByBusinessId(resolution.rolesByBusinessId);
          setCurrentBusiness(resolution.selectedBusiness);
          setCurrentRole(resolution.selectedRole);
          setIncompleteBusiness(resolution.incompleteBusiness);
          setNeedsOnboarding(resolution.needsOnboarding);
          workspaceResolvedUserIdRef.current = userId;

          if (!resolution.selectedBusiness) {
            setSettings(null);
            localStorage.removeItem(ACTIVE_BUSINESS_STORAGE_KEY);
            return;
          }

          localStorage.setItem(ACTIVE_BUSINESS_STORAGE_KEY, resolution.selectedBusiness.id);
          await loadSettingsForBusiness(resolution.selectedBusiness.id, resolution.selectedRole);
        } catch (err: unknown) {
          console.error('Error resolving user business memberships:', err);
          setWorkspaceError(
            extractErrorMessage(err, 'Unable to load your workspace memberships. Please retry.')
          );
        } finally {
          fetchPromiseRef.current = null;
        }
      })();

      fetchPromiseRef.current = task;
      return task;
    },
    [loadSettingsForBusiness]
  );

  const applyAuthenticatedSession = useCallback(
    async (nextSession: Session | null, eventName?: string) => {
      const nextUser = nextSession?.user ?? null;
      setSession(nextSession);
      setUser(nextUser);

      if (eventName === 'PASSWORD_RECOVERY') {
        setIsPasswordRecovery(true);
      }

      if (!nextUser) {
        loadedUserIdRef.current = null;
        workspaceResolvedUserIdRef.current = null;
        profileSyncedUserIdRef.current = null;
        setCurrentBusiness(null);
        setCurrentRole(null);
        setBusinesses([]);
        setRolesByBusinessId({});
        setIncompleteBusiness(null);
        setSettings(null);
        setNeedsOnboarding(false);
        setWorkspaceError(null);
        if (eventName === 'SIGNED_OUT') {
          setIsPasswordRecovery(false);
          localStorage.removeItem(ACTIVE_BUSINESS_STORAGE_KEY);
        }
        setLoading(false);
        return;
      }

      const isDifferentUser = loadedUserIdRef.current !== nextUser.id;
      const needsWorkspaceResolution = workspaceResolvedUserIdRef.current !== nextUser.id;
      const shouldReloadWorkspace =
        isDifferentUser ||
        needsWorkspaceResolution ||
        eventName === 'SIGNED_IN' ||
        eventName === 'INITIAL_SESSION';

      if (shouldReloadWorkspace) {
        if (isDifferentUser || needsWorkspaceResolution) {
          setLoading(true);
        }
        loadedUserIdRef.current = nextUser.id;
        const work = (async () => {
          await ensureUserProfile(nextUser);
          await fetchBusinessesForUser(nextUser.id);
        })();
        sessionApplyPromiseRef.current = work;
        try {
          await work;
        } finally {
          if (sessionApplyPromiseRef.current === work) {
            sessionApplyPromiseRef.current = null;
          }
        }
      } else if (sessionApplyPromiseRef.current) {
        // Never turn off loading before an in-flight workspace verification finishes
        await sessionApplyPromiseRef.current;
      }

      setLoading(false);
    },
    [ensureUserProfile, fetchBusinessesForUser]
  );

  useEffect(() => {
    let mounted = true;
    const callbackInfo = parseAuthCallbackParams(window.location.search, window.location.hash);

    if (callbackInfo.authError) {
      setAuthCallbackError(callbackInfo.authError);
    }
    if (callbackInfo.isRecovery) {
      setIsPasswordRecovery(true);
    }

    supabase.auth
      .getSession()
      .then(async ({ data, error }) => {
        if (!mounted) return;
        if (error) {
          setAuthCallbackError(classifyAuthError(error).message);
        }
        await applyAuthenticatedSession(data.session, 'INITIAL_SESSION');
        // Clean URL auth params only once session exists or an error was extracted (do not strip PKCE ?code= before exchange)
        if (callbackInfo.hasAuthParams && (data.session || callbackInfo.authError)) {
          cleanAuthUrlParams();
        }
      })
      .catch((err) => {
        if (!mounted) return;
        setAuthCallbackError(classifyAuthError(err).message);
        setLoading(false);
      });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, newSession) => {
      if (!mounted) return;
      await applyAuthenticatedSession(newSession, event);
      if (event === 'SIGNED_IN' || event === 'PASSWORD_RECOVERY') {
        cleanAuthUrlParams();
      }
    });

    // Cross-tab email confirmation / sign-out synchronization via storage events
    const handleStorageChange = async (e: StorageEvent) => {
      if (!mounted || !e.key) return;
      if (e.key.includes('auth-token')) {
        const { data } = await supabase.auth.getSession();
        if (mounted) {
          await applyAuthenticatedSession(data.session, data.session ? 'SIGNED_IN' : 'SIGNED_OUT');
        }
      }
    };

    const handleVisibilityOrFocus = async () => {
      if (!mounted || document.visibilityState === 'hidden') return;
      // If user clicked confirmation link in another tab and returns here while unauthenticated, restore session
      if (!loadedUserIdRef.current) {
        const { data } = await supabase.auth.getSession();
        if (mounted && data.session?.user) {
          await applyAuthenticatedSession(data.session, 'SIGNED_IN');
        }
      }
    };

    window.addEventListener('storage', handleStorageChange);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      mounted = false;
      subscription.unsubscribe();
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [applyAuthenticatedSession]);

  const refreshBusiness = async () => {
    const activeUser = user || (await supabase.auth.getUser()).data.user;
    if (activeUser) {
      loadedUserIdRef.current = activeUser.id;
      await fetchBusinessesForUser(activeUser.id);
    }
  };

  const switchBusiness = async (businessId: string) => {
    const target = businesses.find((b) => b.id === businessId);
    if (!target) return;
    const role = rolesByBusinessId[target.id] || null;
    setCurrentBusiness(target);
    setCurrentRole(role);
    localStorage.setItem(ACTIVE_BUSINESS_STORAGE_KEY, target.id);
    await loadSettingsForBusiness(target.id, role);
  };

  const updateSettings = async (newSettings: Partial<BusinessSettings>): Promise<boolean> => {
    if (!currentBusiness) return false;
    try {
      const { data, error } = await supabase
        .from('business_settings')
        .upsert(
          {
            business_id: currentBusiness.id,
            ...newSettings,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'business_id' }
        )
        .select()
        .single();

      if (error) throw error;
      setSettings(data as BusinessSettings);
      toast.success('Settings updated successfully');
      return true;
    } catch (err: unknown) {
      const message = extractErrorMessage(err, 'Failed to update settings');
      toast.error(message);
      return false;
    }
  };

  const loadDemoData = async (): Promise<boolean> => {
    if (!currentBusiness) {
      toast.error('No active business found');
      return false;
    }

    try {
      const { error } = await supabase.rpc('seed_demo_business_data', {
        p_business_id: currentBusiness.id,
      });

      if (error) throw error;

      toast.success('Sample Indian SMB demo data loaded successfully!');
      await refreshBusiness();
      return true;
    } catch (err: unknown) {
      const message = extractErrorMessage(err, 'Failed to load demo data');
      toast.error(message);
      return false;
    }
  };

  const signOut = async () => {
    try {
      await supabase.auth.signOut();
      toast.success('Logged out successfully');
    } catch (err: unknown) {
      const message = extractErrorMessage(err, 'Error signing out');
      toast.error(message);
    }
  };

  const clearPasswordRecovery = () => setIsPasswordRecovery(false);
  const clearAuthCallbackError = () => setAuthCallbackError(null);

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        currentBusiness,
        currentRole,
        businesses,
        rolesByBusinessId,
        incompleteBusiness,
        settings,
        loading,
        needsOnboarding,
        workspaceError,
        isPasswordRecovery,
        authCallbackError,
        refreshBusiness,
        switchBusiness,
        updateSettings,
        loadDemoData,
        signOut,
        clearPasswordRecovery,
        clearAuthCallbackError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
