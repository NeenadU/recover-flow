import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { extractErrorMessage, getCurrentIndianFinancialYearStart } from '@/lib/auth/onboardingRouting';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { toast } from 'sonner';
import { Building2, Sparkles, ArrowRight, ShieldCheck, LogOut, Info } from 'lucide-react';
import { BusinessType } from '@/types/database';

export const OnboardingPage: React.FC = () => {
  const { user, incompleteBusiness, refreshBusiness, signOut } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);

  // Business Profile fields
  const [businessName, setBusinessName] = useState('');
  const [businessType, setBusinessType] = useState<BusinessType>('Wholesale Distributor');
  const [contactEmail, setContactEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [seedSampleData, setSeedSampleData] = useState(true);

  useEffect(() => {
    if (incompleteBusiness) {
      setBusinessName(incompleteBusiness.name || '');
      if (incompleteBusiness.business_type) {
        setBusinessType(incompleteBusiness.business_type as BusinessType);
      }
      setContactEmail(incompleteBusiness.email || user?.email || '');
      setPhone(incompleteBusiness.phone || '');
      setAddress(incompleteBusiness.address || '');
      setGstin(incompleteBusiness.gstin || '');
    } else if (user?.email) {
      setContactEmail((prev) => prev || user.email || '');
    }
  }, [incompleteBusiness, user]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setErrorMsg(null);

    if (!user) {
      const msg = 'Session expired. Please sign in again.';
      setErrorMsg(msg);
      toast.error(msg);
      return;
    }

    const trimmedName = businessName.trim();
    const trimmedEmail = contactEmail.trim().toLowerCase();
    const trimmedPhone = phone.trim();
    const trimmedAddress = address.trim();
    const trimmedGstin = gstin.trim().toUpperCase();

    if (!trimmedName) {
      setErrorMsg('Please enter your business name.');
      return;
    }
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setErrorMsg('Please enter a valid business contact email.');
      return;
    }
    if (!trimmedPhone || trimmedPhone.replace(/\D/g, '').length < 7) {
      setErrorMsg('Please enter a valid business contact phone number.');
      return;
    }
    if (!trimmedAddress) {
      setErrorMsg('Please enter your billing and office address.');
      return;
    }

    submittingRef.current = true;
    setLoading(true);

    try {
      let businessId: string;
      const fyStart = getCurrentIndianFinancialYearStart();

      if (incompleteBusiness) {
        // Resume incomplete workspace rather than creating a duplicate businesses row
        const { error: updateError } = await supabase
          .from('businesses')
          .update({
            name: trimmedName,
            business_type: businessType,
            phone: trimmedPhone,
            email: trimmedEmail,
            address: trimmedAddress,
            gstin: trimmedGstin || null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', incompleteBusiness.id);

        if (updateError) throw updateError;
        businessId = incompleteBusiness.id;
      } else {
        const { data: businessData, error: businessError } = await supabase
          .from('businesses')
          .insert({
            name: trimmedName,
            owner_id: user.id,
            business_type: businessType,
            phone: trimmedPhone,
            email: trimmedEmail,
            address: trimmedAddress,
            gstin: trimmedGstin || null,
            currency: 'INR',
            financial_year_start: fyStart,
          })
          .select('id')
          .single();

        if (businessError) throw businessError;
        businessId = businessData.id;
      }

      // Create / confirm owner membership in business_members before inserting settings
      const { error: memberError } = await supabase.from('business_members').upsert(
        {
          business_id: businessId,
          user_id: user.id,
          role: 'owner',
        },
        { onConflict: 'business_id,user_id' }
      );

      if (memberError) throw memberError;

      // DB trigger initializes business_settings on businesses INSERT; ensure row defensively for resumed workspaces
      const { error: settingsError } = await supabase.rpc('ensure_business_settings', {
        p_business_id: businessId,
      });

      if (settingsError) throw settingsError;

      // Optionally seed sample Indian SMB demo records
      if (seedSampleData) {
        const { error: demoError } = await supabase.rpc('seed_demo_business_data', {
          p_business_id: businessId,
        });
        if (demoError) {
          console.warn('Non-critical: demo data seed returned error:', demoError.message);
        }
      }

      localStorage.setItem('recoverflow_active_business_id', businessId);
      await refreshBusiness();
      toast.success(`Welcome to RecoverFlow! Business "${trimmedName}" is ready.`);
      navigate('/dashboard', { replace: true });
    } catch (err: unknown) {
      const message = extractErrorMessage(err, 'Failed to create business workspace');
      setErrorMsg(message);
      toast.error(message);
      // Refresh in case businesses row succeeded before a later step failed so retry resumes cleanly
      await refreshBusiness().catch(() => undefined);
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 py-10">
      <div className="w-full max-w-2xl space-y-6">
        <div className="flex items-center justify-between">
          <div className="text-xs text-slate-500">
            Signed in as <span className="font-semibold text-slate-800">{user?.email}</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => signOut()}
            className="text-xs text-slate-600 hover:text-rose-600 gap-1.5"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out
          </Button>
        </div>

        <div className="text-center space-y-2">
          <div className="flex justify-center mb-3">
            <Logo size="lg" showTagline />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {incompleteBusiness ? 'Complete Your Business Setup' : 'Set Up Your Business Workspace'}
          </h1>
          <p className="text-sm text-slate-600 max-w-md mx-auto">
            Configure your enterprise ledger to isolate your customers, invoices, credit aging, and payment recovery records.
          </p>
        </div>

        <Card className="border-slate-200 shadow-xl shadow-slate-200/50 bg-white">
          <CardHeader className="border-b border-slate-100 pb-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
                <Building2 className="w-5 h-5" />
              </div>
              <div>
                <CardTitle className="text-lg font-semibold text-slate-900">Business Profile</CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Required to activate your RecoverFlow receivables workspace
                </CardDescription>
              </div>
            </div>
          </CardHeader>

          <form onSubmit={handleSubmit}>
            <CardContent className="space-y-5 pt-6">
              {incompleteBusiness && (
                <Alert className="bg-amber-50 border-amber-200 text-amber-900">
                  <Info className="h-4 w-4 text-amber-600" />
                  <AlertDescription className="text-xs">
                    We found an incomplete business workspace (&ldquo;{incompleteBusiness.name}&rdquo;). Submitting this form will complete your membership and settings without creating a duplicate workspace.
                  </AlertDescription>
                </Alert>
              )}

              {errorMsg && (
                <Alert variant="destructive">
                  <AlertDescription className="text-xs sm:text-sm">{errorMsg}</AlertDescription>
                </Alert>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="bizName" className="text-xs font-semibold text-slate-700">
                    Business / Trading Name *
                  </Label>
                  <Input
                    id="bizName"
                    required
                    placeholder="e.g. Apex Electricals & Hardware"
                    value={businessName}
                    onChange={(e) => setBusinessName(e.target.value)}
                    className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="bizType" className="text-xs font-semibold text-slate-700">
                    Business Type / Industry *
                  </Label>
                  <Select value={businessType} onValueChange={(val) => setBusinessType(val as BusinessType)}>
                    <SelectTrigger id="bizType" className="rounded-lg border-slate-200">
                      <SelectValue placeholder="Select industry" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Wholesale Distributor">Wholesale Distributor</SelectItem>
                      <SelectItem value="B2B Supplier">B2B Supplier</SelectItem>
                      <SelectItem value="Trader">Trader / Commodity</SelectItem>
                      <SelectItem value="Manufacturer">Small Manufacturer</SelectItem>
                      <SelectItem value="Retail on Credit">Retail Selling on Credit</SelectItem>
                      <SelectItem value="Services">Services / Agency</SelectItem>
                      <SelectItem value="Other">Other Enterprise</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="contactEmail" className="text-xs font-semibold text-slate-700">
                    Business Contact Email *
                  </Label>
                  <Input
                    id="contactEmail"
                    type="email"
                    required
                    placeholder="accounts@company.in"
                    value={contactEmail}
                    onChange={(e) => setContactEmail(e.target.value)}
                    className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="phone" className="text-xs font-semibold text-slate-700">
                    Business Phone / WhatsApp *
                  </Label>
                  <Input
                    id="phone"
                    required
                    placeholder="e.g. 9876543210"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="address" className="text-xs font-semibold text-slate-700">
                  Billing &amp; Office Address *
                </Label>
                <Input
                  id="address"
                  required
                  placeholder="Plot/Shop No., Market Area, City, State, PIN"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="gstin" className="text-xs font-semibold text-slate-700">
                    GSTIN Number <span className="text-slate-400 font-normal">(Optional)</span>
                  </Label>
                  <Input
                    id="gstin"
                    placeholder="27AABCU9603R1ZM"
                    value={gstin}
                    onChange={(e) => setGstin(e.target.value)}
                    className="rounded-lg border-slate-200 uppercase focus-visible:ring-blue-600 font-mono text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs font-semibold text-slate-700">
                    Currency &amp; Financial Year
                  </Label>
                  <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 flex items-center justify-between font-medium">
                    <span>INR (₹) Rupee</span>
                    <span className="text-slate-500">1 Apr – 31 Mar</span>
                  </div>
                </div>
              </div>

              {/* Seed Sample Demo Data Option */}
              <div className="pt-1">
                <div className="flex items-start space-x-3 p-3.5 rounded-xl border border-blue-100 bg-blue-50/70">
                  <Checkbox
                    id="seedSample"
                    checked={seedSampleData}
                    onCheckedChange={(checked) => setSeedSampleData(Boolean(checked))}
                    className="mt-0.5"
                  />
                  <div className="space-y-1">
                    <label
                      htmlFor="seedSample"
                      className="text-xs font-semibold text-blue-950 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                      Pre-load realistic Indian SMB sample transactions &amp; customers
                    </label>
                    <p className="text-xs text-blue-800/80">
                      Populates 4 customers, 5 sample invoices with aging buckets (overdue, partially paid, paid), and WhatsApp follow-ups so you can test dashboard workflows immediately. You can delete or reset this anytime.
                    </p>
                  </div>
                </div>
              </div>
            </CardContent>

            <CardFooter className="border-t border-slate-100 pt-4 flex flex-col sm:flex-row items-center justify-between gap-3">
              <div className="flex items-center gap-1.5 text-xs text-slate-500">
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
                Row-Level-Security Active
              </div>

              <Button
                type="submit"
                disabled={loading}
                className="w-full sm:w-auto bg-blue-600 hover:bg-blue-700 text-white font-medium px-6 py-2 rounded-lg shadow-sm"
              >
                {loading ? (
                  <span className="flex items-center gap-2">
                    <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    Initializing Workspace...
                  </span>
                ) : (
                  <span className="flex items-center gap-2">
                    {incompleteBusiness ? 'Complete Setup & Enter Dashboard' : 'Create Business & Enter Dashboard'}
                    <ArrowRight className="w-4 h-4" />
                  </span>
                )}
              </Button>
            </CardFooter>
          </form>
        </Card>
      </div>
    </div>
  );
};
