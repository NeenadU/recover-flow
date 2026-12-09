import React, { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import { ArrowRight, CheckCircle2, ShieldCheck, TrendingUp, Clock, AlertCircle } from 'lucide-react';

export const Auth: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [activeTab, setActiveTab] = useState<'signin' | 'signup'>('signin');
  const [loading, setLoading] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [showForgot, setShowForgot] = useState(false);

  // Form states
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [phone, setPhone] = useState('');

  const callbackUrl = new URL('/auth/callback', window.location.origin).href;

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) {
      toast.error('Please enter both email and password');
      return;
    }

    setLoading(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error) throw error;

      toast.success('Signed in successfully!');
      navigate('/');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Invalid login credentials';
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password || !fullName) {
      toast.error('Please fill in all required fields');
      return;
    }

    if (password.length < 6) {
      toast.error('Password must be at least 6 characters');
      return;
    }

    setLoading(true);
    try {
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: callbackUrl,
          data: {
            full_name: fullName,
            initial_business_name: businessName || `${fullName}'s Business`,
            phone: phone,
          },
        },
      });

      if (error) throw error;

      if (data.session) {
        toast.success('Account created! Setting up your workspace...');
        navigate('/onboarding');
      } else {
        toast.success('Registration successful! Please check your email or proceed to sign in.');
        setActiveTab('signin');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error creating account';
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email) {
      toast.error('Please enter your registered email');
      return;
    }

    setLoading(true);
    try {
      const resetUrl = new URL('/reset-password', window.location.origin).href;
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: resetUrl,
      });
      if (error) throw error;

      setResetSent(true);
      toast.success('Password recovery instructions sent to your email');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to send recovery email';
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  // Quick guest / test account helper
  const handleQuickDemoAccess = async () => {
    setLoading(true);
    const demoEmail = `demo_trader_${Math.floor(1000 + Math.random() * 9000)}@recoverflow.test`;
    const demoPassword = 'Password123!';
    try {
      const { data, error } = await supabase.auth.signUp({
        email: demoEmail,
        password: demoPassword,
        options: {
          data: {
            full_name: 'Rajesh Sharma',
            initial_business_name: 'Sharma Electricals & Hardware',
            phone: '9820123456',
          },
        },
      });

      if (error) throw error;
      toast.success('Instant demo workspace created!');
      navigate('/onboarding');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Could not generate demo session';
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 via-white to-slate-100 flex flex-col justify-between">
      {/* Top Navbar */}
      <header className="px-6 py-4 border-b bg-white/80 backdrop-blur-sm sticky top-0 z-50">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <Logo size="md" showTagline />
          <div className="flex items-center gap-3">
            <span className="text-xs hidden sm:inline text-slate-500 font-medium">
              Receivables Software for Indian SMBs
            </span>
            <Button
              variant="outline"
              size="sm"
              className="text-xs border-blue-200 text-blue-700 hover:bg-blue-50"
              onClick={handleQuickDemoAccess}
              disabled={loading}
            >
              1-Click Demo Sandbox
            </Button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="flex-1 max-w-7xl mx-auto w-full px-4 sm:px-6 py-8 sm:py-12 flex flex-col lg:flex-row items-center justify-center gap-10 lg:gap-16">
        {/* Left Side: Value Proposition for Indian Businesses */}
        <div className="flex-1 max-w-xl space-y-6 text-center lg:text-left">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-blue-50 border border-blue-200 text-blue-700 text-xs font-semibold">
            <TrendingUp className="w-3.5 h-3.5" />
            <span>Built for Wholesalers, Distributors & Manufacturers</span>
          </div>

          <h1 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold tracking-tight text-slate-900 leading-[1.15]">
            Stop chasing payments manually.{' '}
            <span className="text-blue-600 block mt-1">Recover your money faster.</span>
          </h1>

          <p className="text-base sm:text-lg text-slate-600 leading-relaxed">
            RecoverFlow gives Indian business owners crystal-clear visibility into overdue invoices,
            customer credit limits, and 1-click WhatsApp payment follow-ups.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 pt-2">
            <div className="flex items-start gap-3 p-3.5 rounded-xl bg-white border border-slate-200/80 shadow-xs">
              <div className="p-2 rounded-lg bg-emerald-50 text-emerald-600 shrink-0">
                <CheckCircle2 className="w-4 h-4" />
              </div>
              <div className="text-left">
                <h4 className="text-xs font-bold text-slate-900">Instant WhatsApp Reminders</h4>
                <p className="text-xs text-slate-500">Prefilled polite Hindi/English payment notices</p>
              </div>
            </div>

            <div className="flex items-start gap-3 p-3.5 rounded-xl bg-white border border-slate-200/80 shadow-xs">
              <div className="p-2 rounded-lg bg-blue-50 text-blue-600 shrink-0">
                <Clock className="w-4 h-4" />
              </div>
              <div className="text-left">
                <h4 className="text-xs font-bold text-slate-900">Aging Breakdown</h4>
                <p className="text-xs text-slate-500">Track 0-30, 30-60, 90+ days overdue ledgers</p>
              </div>
            </div>

            <div className="flex items-start gap-3 p-3.5 rounded-xl bg-white border border-slate-200/80 shadow-xs">
              <div className="p-2 rounded-lg bg-amber-50 text-amber-600 shrink-0">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div className="text-left">
                <h4 className="text-xs font-bold text-slate-900">Multi-Tenant Isolation</h4>
                <p className="text-xs text-slate-500">Bank-grade RLS protection for all your records</p>
              </div>
            </div>

            <div className="flex items-start gap-3 p-3.5 rounded-xl bg-white border border-slate-200/80 shadow-xs">
              <div className="p-2 rounded-lg bg-purple-50 text-purple-600 shrink-0">
                <TrendingUp className="w-4 h-4" />
              </div>
              <div className="text-left">
                <h4 className="text-xs font-bold text-slate-900">Partial Payment Tracking</h4>
                <p className="text-xs text-slate-500">UPI, Cheque, NEFT & Cash with receipts</p>
              </div>
            </div>
          </div>
        </div>

        {/* Right Side: Auth Card */}
        <div className="w-full max-w-md">
          <Card className="shadow-xl border-slate-200/80 backdrop-blur-sm bg-white/95">
            <CardHeader className="space-y-1 pb-4">
              <CardTitle className="text-2xl font-bold tracking-tight text-slate-900 text-center">
                {showForgot ? 'Reset your password' : activeTab === 'signin' ? 'Sign in to your business' : 'Create your business account'}
              </CardTitle>
              <CardDescription className="text-center text-xs text-slate-500">
                {showForgot
                  ? 'We will send you a secure link to reset your password'
                  : activeTab === 'signin'
                  ? 'Enter your credentials to access your receivable ledger'
                  : 'Start tracking outstanding invoices and collecting faster'}
              </CardDescription>
            </CardHeader>

            <CardContent>
              {showForgot ? (
                resetSent ? (
                  <div className="text-center space-y-4 py-4">
                    <div className="w-12 h-12 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto">
                      <CheckCircle2 className="w-6 h-6" />
                    </div>
                    <p className="text-sm text-slate-700">
                      We sent password reset instructions to <strong>{email}</strong>. Please check your inbox.
                    </p>
                    <Button
                      variant="outline"
                      className="w-full"
                      onClick={() => {
                        setShowForgot(false);
                        setResetSent(false);
                      }}
                    >
                      Back to Sign In
                    </Button>
                  </div>
                ) : (
                  <form onSubmit={handleResetPassword} className="space-y-4">
                    <div className="space-y-1.5">
                      <Label htmlFor="reset-email">Email Address</Label>
                      <Input
                        id="reset-email"
                        type="email"
                        placeholder="you@company.com"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        required
                      />
                    </div>
                    <Button type="submit" className="w-full bg-blue-600 hover:bg-blue-700" disabled={loading}>
                      {loading ? 'Sending link...' : 'Send Reset Link'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      className="w-full text-xs text-slate-500"
                      onClick={() => setShowForgot(false)}
                    >
                      Back to Sign In
                    </Button>
                  </form>
                )
              ) : (
                <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as 'signin' | 'signup')}>
                  <TabsList className="grid w-full grid-cols-2 mb-4 bg-slate-100 p-1">
                    <TabsTrigger value="signin" className="text-xs font-semibold data-[state=active]:bg-white data-[state=active]:shadow-xs">
                      Sign In
                    </TabsTrigger>
                    <TabsTrigger value="signup" className="text-xs font-semibold data-[state=active]:bg-white data-[state=active]:shadow-xs">
                      Register Business
                    </TabsTrigger>
                  </TabsList>

                  {/* Sign In Form */}
                  <TabsContent value="signin">
                    <form onSubmit={handleSignIn} className="space-y-3.5">
                      <div className="space-y-1.5">
                        <Label htmlFor="signin-email">Business Email</Label>
                        <Input
                          id="signin-email"
                          type="email"
                          placeholder="owner@enterprise.in"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          required
                        />
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <Label htmlFor="signin-password">Password</Label>
                          <button
                            type="button"
                            onClick={() => setShowForgot(true)}
                            className="text-xs text-blue-600 hover:underline font-medium"
                          >
                            Forgot password?
                          </button>
                        </div>
                        <Input
                          id="signin-password"
                          type="password"
                          placeholder="••••••••"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          required
                        />
                      </div>

                      <Button
                        type="submit"
                        className="w-full bg-blue-600 hover:bg-blue-700 text-white font-medium py-2 shadow-sm"
                        disabled={loading}
                      >
                        {loading ? 'Signing in...' : 'Sign In to Dashboard'}
                      </Button>
                    </form>
                  </TabsContent>

                  {/* Sign Up Form */}
                  <TabsContent value="signup">
                    <form onSubmit={handleSignUp} className="space-y-3">
                      <div className="space-y-1">
                        <Label htmlFor="signup-name">Owner / Manager Name *</Label>
                        <Input
                          id="signup-name"
                          type="text"
                          placeholder="e.g. Suresh Kumar"
                          value={fullName}
                          onChange={(e) => setFullName(e.target.value)}
                          required
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor="signup-bizname">Business / Firm Name</Label>
                        <Input
                          id="signup-bizname"
                          type="text"
                          placeholder="e.g. Kumar Steel & Tubes"
                          value={businessName}
                          onChange={(e) => setBusinessName(e.target.value)}
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <Label htmlFor="signup-phone">Phone Number</Label>
                          <Input
                            id="signup-phone"
                            type="tel"
                            placeholder="98XXXXXXXX"
                            value={phone}
                            onChange={(e) => setPhone(e.target.value)}
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor="signup-email">Work Email *</Label>
                          <Input
                            id="signup-email"
                            type="email"
                            placeholder="suresh@kumarsteel.in"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            required
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor="signup-password">Password (min 6 chars) *</Label>
                        <Input
                          id="signup-password"
                          type="password"
                          placeholder="••••••••"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          required
                        />
                      </div>

                      <Button
                        type="submit"
                        className="w-full bg-blue-600 hover:bg-blue-700 text-white font-medium py-2 shadow-sm mt-2"
                        disabled={loading}
                      >
                        {loading ? 'Creating workspace...' : 'Register Business & Continue'}
                      </Button>
                    </form>
                  </TabsContent>
                </Tabs>
              )}
            </CardContent>

            <CardFooter className="flex flex-col gap-2 border-t pt-4 bg-slate-50/50 rounded-b-xl text-center">
              <p className="text-xs text-slate-500">
                Testing without an account?
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={handleQuickDemoAccess}
                className="w-full text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border-slate-300"
                disabled={loading}
              >
                Launch Instant Demo Business (Sharma Electricals)
              </Button>
            </CardFooter>
          </Card>
        </div>
      </main>

      {/* Footer */}
      <footer className="py-4 border-t text-center text-xs text-slate-400 bg-white">
        RecoverFlow &copy; {new Date().getFullYear()} &bull; Accounts Receivable Management for Indian SMBs &bull; All data isolated with PostgreSQL RLS
      </footer>
    </div>
  );
};
