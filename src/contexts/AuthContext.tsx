import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { Business, BusinessSettings } from '@/types/database';
import { toast } from 'sonner';

interface AuthContextType {
  user: User | null;
  session: Session | null;
  currentBusiness: Business | null;
  businesses: Business[];
  settings: BusinessSettings | null;
  loading: boolean;
  needsOnboarding: boolean;
  refreshBusiness: () => Promise<void>;
  switchBusiness: (businessId: string) => Promise<void>;
  updateSettings: (newSettings: Partial<BusinessSettings>) => Promise<boolean>;
  loadDemoData: () => Promise<boolean>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [currentBusiness, setCurrentBusiness] = useState<Business | null>(null);
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [needsOnboarding, setNeedsOnboarding] = useState<boolean>(false);

  const fetchBusinessesForUser = useCallback(async (userId: string) => {
    try {
      const { data: ownedBusinesses, error: ownedError } = await supabase
        .from('businesses')
        .select('*')
        .order('created_at', { ascending: false });

      if (ownedError) throw ownedError;

      const businessList = (ownedBusinesses || []) as Business[];
      setBusinesses(businessList);

      if (businessList.length === 0) {
        setCurrentBusiness(null);
        setSettings(null);
        setNeedsOnboarding(true);
        return;
      }

      setNeedsOnboarding(false);

      // Check localStorage for previously active business ID
      const savedBusinessId = localStorage.getItem('recoverflow_active_business_id');
      const selected = businessList.find((b) => b.id === savedBusinessId) || businessList[0];
      setCurrentBusiness(selected);
      localStorage.setItem('recoverflow_active_business_id', selected.id);

      // Fetch settings for active business
      const { data: settingsData } = await supabase
        .from('business_settings')
        .select('*')
        .eq('business_id', selected.id)
        .maybeSingle();

      if (settingsData) {
        setSettings(settingsData as BusinessSettings);
      } else {
        // Create default settings if not exists
        const { data: newSettings } = await supabase
          .from('business_settings')
          .insert({
            business_id: selected.id,
            invoice_prefix: 'INV-',
            next_invoice_number: 1001,
            default_payment_terms_days: 30,
            default_tax_rate: 18.00,
          })
          .select()
          .single();
        if (newSettings) setSettings(newSettings as BusinessSettings);
      }
    } catch (err: unknown) {
      console.error('Error fetching businesses:', err);
    }
  }, []);

  useEffect(() => {
    // 1. Get initial session
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        fetchBusinessesForUser(session.user.id).finally(() => setLoading(false));
      } else {
        setLoading(false);
      }
    });

    // 2. Listen for auth state changes
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, newSession) => {
      setSession(newSession);
      setUser(newSession?.user ?? null);

      if (event === 'SIGNED_IN' && newSession?.user) {
        setLoading(true);
        await fetchBusinessesForUser(newSession.user.id);
        setLoading(false);
      } else if (event === 'SIGNED_OUT') {
        setUser(null);
        setSession(null);
        setCurrentBusiness(null);
        setBusinesses([]);
        setSettings(null);
        setNeedsOnboarding(false);
        localStorage.removeItem('recoverflow_active_business_id');
        setLoading(false);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [fetchBusinessesForUser]);

  const refreshBusiness = async () => {
    if (user) {
      await fetchBusinessesForUser(user.id);
    }
  };

  const switchBusiness = async (businessId: string) => {
    const target = businesses.find((b) => b.id === businessId);
    if (!target) return;
    setCurrentBusiness(target);
    localStorage.setItem('recoverflow_active_business_id', target.id);

    const { data: settingsData } = await supabase
      .from('business_settings')
      .select('*')
      .eq('business_id', target.id)
      .maybeSingle();

    setSettings(settingsData as BusinessSettings);
  };

  const updateSettings = async (newSettings: Partial<BusinessSettings>): Promise<boolean> => {
    if (!currentBusiness) return false;
    try {
      const { data, error } = await supabase
        .from('business_settings')
        .upsert({
          business_id: currentBusiness.id,
          ...newSettings,
          updated_at: new Date().toISOString(),
        })
        .select()
        .single();

      if (error) throw error;
      setSettings(data as BusinessSettings);
      toast.success('Settings updated successfully');
      return true;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update settings';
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
      const message = err instanceof Error ? err.message : 'Failed to load demo data';
      toast.error(message);
      return false;
    }
  };

  const signOut = async () => {
    try {
      await supabase.auth.signOut();
      toast.success('Logged out successfully');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Error signing out';
      toast.error(message);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        currentBusiness,
        businesses,
        settings,
        loading,
        needsOnboarding,
        refreshBusiness,
        switchBusiness,
        updateSettings,
        loadDemoData,
        signOut,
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
