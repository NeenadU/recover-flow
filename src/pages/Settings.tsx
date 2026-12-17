import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { IntegrationsTab } from '@/components/settings/IntegrationsTab';
import { Card, CardContent, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import {
  Building2,
  FileText,
  MessageSquare,
  Sparkles,
  ShieldCheck,
  CreditCard,
  UserCheck,
  Plug,
} from 'lucide-react';

export const SettingsPage: React.FC = () => {
  const { currentBusiness, settings, updateSettings, refreshBusiness, loadDemoData, user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') || 'profile';

  // Business profile form
  const [bizName, setBizName] = useState('');
  const [bizPhone, setBizPhone] = useState('');
  const [bizAddress, setBizAddress] = useState('');
  const [bizGstin, setBizGstin] = useState('');
  const [isSavingBiz, setIsSavingBiz] = useState(false);

  // Invoice settings
  const [invoicePrefix, setInvoicePrefix] = useState('INV-');
  const [nextInvoiceNum, setNextInvoiceNum] = useState(1001);
  const [defaultTerms, setDefaultTerms] = useState(30);
  const [defaultTaxRate, setDefaultTaxRate] = useState(18.00);

  // Reminder settings
  const [whatsappTemplate, setWhatsappTemplate] = useState('');
  const [signatureText, setSignatureText] = useState('');

  // Password update
  const [newPassword, setNewPassword] = useState('');
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);

  useEffect(() => {
    if (currentBusiness) {
      setBizName(currentBusiness.name || '');
      setBizPhone(currentBusiness.phone || '');
      setBizAddress(currentBusiness.address || '');
      setBizGstin(currentBusiness.gstin || '');
    }
    if (settings) {
      setInvoicePrefix(settings.invoice_prefix || 'INV-');
      setNextInvoiceNum(settings.next_invoice_number || 1001);
      setDefaultTerms(settings.default_payment_terms_days || 30);
      setDefaultTaxRate(Number(settings.default_tax_rate) || 18.00);
      setWhatsappTemplate(
        settings.whatsapp_template ||
`Hello {customer_name},

This is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.

The outstanding amount is {amount}, and the due date was {due_date}.

Kindly let us know when we can expect the payment.

Thank you,
{business_name}`
      );
      setSignatureText(settings.signature_text || 'Thank you for your business!');
    }
  }, [currentBusiness, settings]);

  const handleSaveBusiness = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness) return;
    setIsSavingBiz(true);

    try {
      const { error } = await supabase
        .from('businesses')
        .update({
          name: bizName.trim(),
          phone: bizPhone.trim() || null,
          address: bizAddress.trim() || null,
          gstin: bizGstin.trim().toUpperCase() || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', currentBusiness.id);

      if (error) throw error;
      toast.success('Business profile updated');
      await refreshBusiness();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update business';
      toast.error(msg);
    } finally {
      setIsSavingBiz(false);
    }
  };

  const handleSaveInvoiceSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    await updateSettings({
      invoice_prefix: invoicePrefix.trim(),
      next_invoice_number: Number(nextInvoiceNum),
      default_payment_terms_days: Number(defaultTerms),
      default_tax_rate: Number(defaultTaxRate),
    });
  };

  const handleSaveReminders = async (e: React.FormEvent) => {
    e.preventDefault();
    await updateSettings({
      whatsapp_template: whatsappTemplate,
      signature_text: signatureText,
    });
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPassword || newPassword.length < 6) {
      toast.error('Password must be at least 6 characters');
      return;
    }

    setIsUpdatingPassword(true);
    try {
      const { error } = await supabase.auth.updateUser({
        password: newPassword,
      });

      if (error) throw error;
      toast.success('Password updated successfully');
      setNewPassword('');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update password';
      toast.error(msg);
    } finally {
      setIsUpdatingPassword(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">
          Settings & Preferences
        </h1>
        <p className="text-xs text-slate-500 mt-0.5">
          Configure business profile details, GST, invoice numbering series, and automated reminder templates
        </p>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(val) => setSearchParams({ tab: val })}
        className="w-full"
      >
        <TabsList className="bg-slate-100 p-1 rounded-2xl flex flex-wrap h-auto gap-1">
          <TabsTrigger value="profile" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <Building2 className="w-3.5 h-3.5" />
            Business Profile
          </TabsTrigger>
          <TabsTrigger value="invoices" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5" />
            Invoice Prefixes & Terms
          </TabsTrigger>
          <TabsTrigger value="reminders" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <MessageSquare className="w-3.5 h-3.5" />
            WhatsApp Message Template
          </TabsTrigger>
          <TabsTrigger value="integrations" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <Plug className="w-3.5 h-3.5" />
            Integrations
          </TabsTrigger>
          <TabsTrigger value="account" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <UserCheck className="w-3.5 h-3.5" />
            Account & Security
          </TabsTrigger>
          <TabsTrigger value="subscription" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <CreditCard className="w-3.5 h-3.5" />
            SaaS Plan
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Business Profile */}
        <TabsContent value="profile" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
            <CardHeader className="border-b border-slate-100 pb-3">
              <CardTitle className="text-base font-bold text-slate-900">Business Details</CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Printed on customer invoices and WhatsApp reminder signatures
              </CardDescription>
            </CardHeader>
            <form onSubmit={handleSaveBusiness}>
              <CardContent className="space-y-4 pt-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">Business / Trade Name</Label>
                    <Input
                      value={bizName}
                      onChange={(e) => setBizName(e.target.value)}
                      className="text-xs h-9 rounded-lg"
                      required
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">WhatsApp / Mobile Number</Label>
                    <Input
                      value={bizPhone}
                      onChange={(e) => setBizPhone(e.target.value)}
                      className="text-xs h-9 rounded-lg font-mono"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">GSTIN Number</Label>
                    <Input
                      value={bizGstin}
                      onChange={(e) => setBizGstin(e.target.value)}
                      className="text-xs h-9 rounded-lg font-mono uppercase"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">Industry / Classification</Label>
                    <Input
                      value={currentBusiness?.business_type || 'B2B Enterprise'}
                      disabled
                      className="text-xs h-9 rounded-lg bg-slate-50 text-slate-500"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Office / Billing Address</Label>
                  <Input
                    value={bizAddress}
                    onChange={(e) => setBizAddress(e.target.value)}
                    className="text-xs h-9 rounded-lg"
                  />
                </div>
              </CardContent>
              <CardFooter className="border-t border-slate-100 pt-3">
                <Button type="submit" disabled={isSavingBiz} className="bg-blue-600 hover:bg-blue-700 text-white text-xs">
                  {isSavingBiz ? 'Saving...' : 'Save Profile Changes'}
                </Button>
              </CardFooter>
            </form>
          </Card>
        </TabsContent>

        {/* Tab 2: Invoice Settings */}
        <TabsContent value="invoices" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
            <CardHeader className="border-b border-slate-100 pb-3">
              <CardTitle className="text-base font-bold text-slate-900">Invoice Numbering & Default Rules</CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Configure auto-incrementing serial prefixes and credit payment durations
              </CardDescription>
            </CardHeader>
            <form onSubmit={handleSaveInvoiceSettings}>
              <CardContent className="space-y-4 pt-4">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">Invoice Prefix</Label>
                    <Input
                      value={invoicePrefix}
                      onChange={(e) => setInvoicePrefix(e.target.value)}
                      className="text-xs h-9 rounded-lg font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">Next Invoice Serial Number</Label>
                    <Input
                      type="number"
                      min={1}
                      required
                      value={nextInvoiceNum}
                      onChange={(e) => setNextInvoiceNum(Number(e.target.value))}
                      className="text-xs h-9 rounded-lg font-mono"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">Default Credit Terms (Days)</Label>
                    <Input
                      type="number"
                      min={0}
                      max={365}
                      required
                      value={defaultTerms}
                      onChange={(e) => setDefaultTerms(Number(e.target.value))}
                      className="text-xs h-9 rounded-lg font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-semibold text-slate-700">Standard GST Tax Rate (%)</Label>
                    <Input
                      type="number"
                      min={0}
                      max={100}
                      step="0.01"
                      required
                      value={defaultTaxRate}
                      onChange={(e) => setDefaultTaxRate(Number(e.target.value))}
                      className="text-xs h-9 rounded-lg font-mono"
                    />
                  </div>
                </div>
              </CardContent>
              <CardFooter className="border-t border-slate-100 pt-3">
                <Button type="submit" className="bg-blue-600 hover:bg-blue-700 text-white text-xs">
                  Save Invoice Settings
                </Button>
              </CardFooter>
            </form>
          </Card>
        </TabsContent>

        {/* Tab 3: Reminder Template */}
        <TabsContent value="reminders" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
            <CardHeader className="border-b border-slate-100 pb-3">
              <CardTitle className="text-base font-bold text-slate-900">WhatsApp Reminder Template</CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Variables supported: {'{customer_name}'}, {'{invoice_number}'}, {'{invoice_date}'}, {'{due_date}'}, {'{amount}'}, {'{business_name}'}
              </CardDescription>
            </CardHeader>
            <form onSubmit={handleSaveReminders}>
              <CardContent className="space-y-4 pt-4">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Default Follow-up Message</Label>
                  <Textarea
                    rows={7}
                    value={whatsappTemplate}
                    onChange={(e) => setWhatsappTemplate(e.target.value)}
                    className="text-xs font-mono leading-relaxed rounded-xl border-slate-200"
                  />
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Official Sign-off / Signature</Label>
                  <Input
                    value={signatureText}
                    onChange={(e) => setSignatureText(e.target.value)}
                    className="text-xs h-9 rounded-lg"
                  />
                </div>
              </CardContent>
              <CardFooter className="border-t border-slate-100 pt-3">
                <Button type="submit" className="bg-blue-600 hover:bg-blue-700 text-white text-xs">
                  Save Template
                </Button>
              </CardFooter>
            </form>
          </Card>
        </TabsContent>

        {/* Tab 4: Integrations (Excel/CSV & TallyPrime) */}
        <TabsContent value="integrations" className="pt-4">
          <IntegrationsTab />
        </TabsContent>

        {/* Tab 5: Account & Security */}
        <TabsContent value="account" className="pt-4 space-y-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
            <CardHeader className="border-b border-slate-100 pb-3">
              <CardTitle className="text-base font-bold text-slate-900">Security & Credentials</CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Logged in as {user?.email}
              </CardDescription>
            </CardHeader>
            <form onSubmit={handleUpdatePassword}>
              <CardContent className="space-y-4 pt-4 max-w-md">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Change Password</Label>
                  <Input
                    type="password"
                    placeholder="Enter new secure password (min 6 chars)"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    className="text-xs h-9 rounded-lg"
                  />
                </div>
                <Button type="submit" disabled={isUpdatingPassword} size="sm" className="bg-slate-900 hover:bg-black text-white text-xs">
                  {isUpdatingPassword ? 'Updating...' : 'Update Password'}
                </Button>
              </CardContent>
            </form>
          </Card>

          {/* Quick Demo Data Reset Card */}
          <Card className="border-blue-200 bg-blue-50/50 rounded-2xl p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <span className="text-xs font-bold text-blue-900 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-blue-600" />
                  Testing & Demonstration Data
                </span>
                <p className="text-xs text-blue-800/80 mt-0.5">
                  Re-seed realistic sample customers, overdue invoices, and WhatsApp activity log anytime to evaluate the platform.
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={loadDemoData}
                className="text-xs bg-white border-blue-300 text-blue-700 hover:bg-blue-50 shrink-0"
              >
                Reload Demo Records
              </Button>
            </div>
          </Card>
        </TabsContent>

        {/* Tab 5: SaaS Subscription */}
        <TabsContent value="subscription" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
            <CardHeader className="border-b border-slate-100 pb-3">
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle className="text-base font-bold text-slate-900">Current SaaS Plan</CardTitle>
                  <CardDescription className="text-xs text-slate-500">
                    RecoverFlow Enterprise SMB Tier
                  </CardDescription>
                </div>
                <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
                  ACTIVE
                </span>
              </div>
            </CardHeader>
            <CardContent className="space-y-4 pt-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                  <span className="text-[10px] text-slate-500 uppercase font-semibold">Tier</span>
                  <span className="text-base font-bold text-slate-900 block mt-1">Growth SMB</span>
                  <span className="text-[11px] text-slate-500 block">Unlimited Invoices</span>
                </div>
                <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                  <span className="text-[10px] text-slate-500 uppercase font-semibold">Tenancy</span>
                  <span className="text-base font-bold text-slate-900 block mt-1">Isolated RLS</span>
                  <span className="text-[11px] text-emerald-600 block font-medium">Postgres Secured</span>
                </div>
                <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                  <span className="text-[10px] text-slate-500 uppercase font-semibold">WhatsApp Gateway</span>
                  <span className="text-base font-bold text-emerald-600 block mt-1">Click-to-Chat</span>
                  <span className="text-[11px] text-slate-500 block">Direct URL Integration</span>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
};
