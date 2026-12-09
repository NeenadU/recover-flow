import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { toast } from 'sonner';
import { Building2, Sparkles, CheckCircle2, ArrowRight } from 'lucide-react';

export const Onboarding: React.FC = () => {
  const { user, refreshBusiness, currentBusiness } = useAuth();
  const navigate = useNavigate();

  const [businessName, setBusinessName] = useState('');
  const [businessType, setBusinessType] = useState('Wholesale Distributor');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [financialYearStart, setFinancialYearStart] = useState('2024-04-01');
  const [seedDemoData, setSeedDemoData] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (user) {
      setEmail(user.email || '');
      const meta = user.user_metadata || {};
      if (meta.initial_business_name) setBusinessName(meta.initial_business_name);
      if (meta.phone) setPhone(meta.phone);
    }
  }, [user]);

  // If user already has a business and wasn't forced here, they can proceed
  useEffect(() => {
    if (currentBusiness) {
      navigate('/');
    }
  }, [currentBusiness, navigate]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      toast.error('Session expired. Please sign in again.');
      navigate('/auth');
      return;
    }

    if (!businessName.trim()) {
      toast.error('Please enter your business or trading name');
      return;
    }

    setIsSubmitting(true);
    try {
      // 1. Create Business
      const { data: newBiz, error: bizError } = await supabase
        .from('businesses')
        .insert({
          name: businessName.trim(),
          owner_id: user.id,
          business_type: businessType,
          phone: phone.trim() || null,
          email: email.trim() || null,
          address: address.trim() || null,
          gstin: gstin.trim().toUpperCase() || null,
          currency: 'INR',
          financial_year_start: financialYearStart,
        })
        .select()
        .single();

      if (bizError) throw bizError;

      // 2. Add as business_member owner
      const { error: memberError } = await supabase.from('business_members').insert({
        business_id: newBiz.id,
        user_id: user.id,
        role: 'owner',
      });
      if (memberError) console.warn('Member insertion warning:', memberError);

      // 3. Create default business_settings
      const { error: settingsError } = await supabase.from('business_settings').insert({
        business_id: newBiz.id,
        invoice_prefix: 'INV-',
        next_invoice_number: 1001,
        default_payment_terms_days: 30,
        default_tax_rate: 18.00,
      });
      if (settingsError) console.warn('Settings warning:', settingsError);

      // 4. Optionally seed sample Indian SMB data (Sharma Electricals, Mehta Spares, etc.)
      if (seedDemoData) {
        toast.info('Seeding sample customers, invoices, and follow-ups...');
        await supabase.rpc('seed_demo_business_data', { p_business_id: newBiz.id });
      }

      toast.success('Workspace created successfully!');
      localStorage.setItem('recoverflow_active_business_id', newBiz.id);
      await refreshBusiness();
      navigate('/');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create business workspace';
      toast.error(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center items-center p-4 sm:p-6">
      <div className="w-full max-w-xl">
        <div className="flex justify-center mb-6">
          <Logo size="lg" showTagline />
        </div>

        <Card className="shadow-lg border-slate-200 bg-white">
          <CardHeader className="border-b bg-slate-50/50 pb-5">
            <div className="flex items-center gap-2 text-blue-600 font-semibold text-xs uppercase tracking-wider mb-1">
              <Building2 className="w-4 h-4" />
              <span>Step 1 of 1: Workspace Setup</span>
            </div>
            <CardTitle className="text-xl sm:text-2xl font-bold text-slate-900">
              Set up your Business Ledger
            </CardTitle>
            <CardDescription className="text-xs sm:text-sm text-slate-500">
              Configure your business details to generate tax invoices, manage customer credit, and issue WhatsApp reminders.
            </CardDescription>
          </CardHeader>

          <form onSubmit={handleSubmit}>
            <CardContent className="space-y-4 pt-6">
              <div className="space-y-1.5">
                <Label htmlFor="biz-name" className="text-xs font-semibold">
                  Business / Legal Trade Name *
                </Label>
                <Input
                  id="biz-name"
                  placeholder="e.g. Apex Engineering Supplies"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  required
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1.5">
                  <Label htmlFor="biz-type" className="text-xs font-semibold">
                    Business Type
                  </Label>
                  <Select value={businessType} onValueChange={setBusinessType}>
                    <SelectTrigger id="biz-type">
                      <SelectValue placeholder="Select type" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Wholesale Distributor">Wholesale Distributor</SelectItem>
                      <SelectItem value="B2B Supplier">B2B Supplier</SelectItem>
                      <SelectItem value="Trader">Trader / Stockist</SelectItem>
                      <SelectItem value="Manufacturer">Manufacturer</SelectItem>
                      <SelectItem value="Retail on Credit">Retail on Credit</SelectItem>
                      <SelectItem value="Services">Services / Agency</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="biz-phone" className="text-xs font-semibold">
                    Contact Phone (WhatsApp)
                  </Label>
                  <Input
                    id="biz-phone"
                    placeholder="9820123456"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1.5">
                  <Label htmlFor="biz-gstin" className="text-xs font-semibold">
                    GSTIN (Optional)
                  </Label>
                  <Input
                    id="biz-gstin"
                    placeholder="27AABCS1429B1Z8"
                    value={gstin}
                    onChange={(e) => setGstin(e.target.value)}
                    maxLength={15}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="biz-fy" className="text-xs font-semibold">
                    Financial Year Start Date
                  </Label>
                  <Input
                    id="biz-fy"
                    type="date"
                    value={financialYearStart}
                    onChange={(e) => setFinancialYearStart(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="biz-addr" className="text-xs font-semibold">
                  Billing & Shop Address
                </Label>
                <Input
                  id="biz-addr"
                  placeholder="e.g. Shop 4B, Industrial Estate, Phase 1, Mumbai"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
              </div>

              {/* Sample Demo Data toggle */}
              <div className="p-3.5 rounded-xl bg-blue-50/70 border border-blue-200/80 flex items-start gap-3">
                <Checkbox
                  id="seed-demo"
                  checked={seedDemoData}
                  onCheckedChange={(checked) => setSeedDemoData(!!checked)}
                  className="mt-0.5 data-[state=checked]:bg-blue-600"
                />
                <div className="grid gap-0.5 leading-tight">
                  <label htmlFor="seed-demo" className="text-xs font-bold text-blue-900 cursor-pointer flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                    Load sample Indian SMB data (Recommended for testing)
                  </label>
                  <p className="text-[11px] text-blue-700/80">
                    Instantly populates 4 realistic customers, 5 invoices (overdue, partially paid & due today), aging brackets, and follow-up history.
                  </p>
                </div>
              </div>
            </CardContent>

            <CardFooter className="border-t bg-slate-50/50 p-4 flex justify-between items-center">
              <span className="text-xs text-slate-500">
                Default Currency: <strong>INR (₹)</strong>
              </span>
              <Button type="submit" className="bg-blue-600 hover:bg-blue-700 font-semibold" disabled={isSubmitting}>
                {isSubmitting ? 'Configuring Ledger...' : 'Enter Dashboard'}
                <ArrowRight className="w-4 h-4 ml-1.5" />
              </Button>
            </CardFooter>
          </form>
        </Card>
      </div>
    </div>
  );
};
