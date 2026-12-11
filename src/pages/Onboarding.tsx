import React, { useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { toast } from 'sonner';
import { Building2, Sparkles, ArrowRight, ShieldCheck } from 'lucide-react';
import { BusinessType } from '@/types/database';

export const OnboardingPage: React.FC = () => {
  const { user, refreshBusiness } = useAuth();
  const [loading, setLoading] = useState(false);

  // Form states
  const [businessName, setBusinessName] = useState('');
  const [businessType, setBusinessType] = useState<BusinessType>('Wholesale Distributor');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [seedSampleData, setSeedSampleData] = useState(true);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      toast.error('Session expired. Please log in again.');
      return;
    }

    if (!businessName.trim()) {
      toast.error('Please enter your business name');
      return;
    }

    setLoading(true);

    try {
      // 1. Create Business Workspace
      const { data: businessData, error: businessError } = await supabase
        .from('businesses')
        .insert({
          name: businessName.trim(),
          owner_id: user.id,
          business_type: businessType,
          phone: phone.trim() || null,
          email: user.email,
          address: address.trim() || null,
          gstin: gstin.trim().toUpperCase() || null,
          currency: 'INR',
          financial_year_start: '2024-04-01',
        })
        .select()
        .single();

      if (businessError) throw businessError;

      const businessId = businessData.id;

      // 2. Add owner to business_members
      await supabase.from('business_members').insert({
        business_id: businessId,
        user_id: user.id,
        role: 'owner',
      });

      // 3. Create default business settings
      await supabase.from('business_settings').insert({
        business_id: businessId,
        invoice_prefix: 'INV-',
        next_invoice_number: 1001,
        default_payment_terms_days: 30,
        default_tax_rate: 18.00,
        whatsapp_template: `Hello {customer_name},

This is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.

The outstanding balance is {amount}, and the due date was {due_date}.

Kindly let us know when we can expect the payment.

Thank you,
${businessName.trim()}`,
        signature_text: `Thank you for your business! - ${businessName.trim()}`,
      });

      // 4. Optionally seed sample Indian SMB demo records
      if (seedSampleData) {
        try {
          await supabase.rpc('seed_demo_business_data', {
            p_business_id: businessId,
          });
        } catch (demoErr) {
          console.warn('Non-critical: demo data seed returned', demoErr);
        }
      }

      toast.success(`Welcome to RecoverFlow! Business "${businessName}" created.`);
      await refreshBusiness();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to create business workspace';
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 py-12">
      <div className="w-full max-w-xl space-y-6">
        <div className="text-center space-y-2">
          <div className="flex justify-center mb-3">
            <Logo size="lg" showTagline />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Set Up Your Business Workspace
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
                  Step 1 of 1 • Takes less than 60 seconds
                </CardDescription>
              </div>
            </div>
          </CardHeader>

          <form onSubmit={handleSubmit}>
            <CardContent className="space-y-4 pt-6">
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

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="bizType" className="text-xs font-semibold text-slate-700">
                    Business Model / Industry *
                  </Label>
                  <Select value={businessType} onValueChange={(val) => setBusinessType(val as BusinessType)}>
                    <SelectTrigger className="rounded-lg border-slate-200">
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

                <div className="space-y-1.5">
                  <Label htmlFor="phone" className="text-xs font-semibold text-slate-700">
                    Business WhatsApp / Mobile
                  </Label>
                  <Input
                    id="phone"
                    placeholder="98XXXXXXXX"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                  />
                </div>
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
                    Currency & Financial Year
                  </Label>
                  <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 flex items-center justify-between font-medium">
                    <span>INR (₹) Rupee</span>
                    <span className="text-slate-500">1 Apr – 31 Mar</span>
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="address" className="text-xs font-semibold text-slate-700">
                  Billing & Office Address
                </Label>
                <Input
                  id="address"
                  placeholder="Plot/Shop No., Market Area, City, State, PIN"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                />
              </div>

              {/* Seed Sample Demo Data Option */}
              <div className="pt-2">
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
                      Pre-load realistic Indian SMB sample transactions & customers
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
                    Enter Dashboard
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
