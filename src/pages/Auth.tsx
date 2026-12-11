import React, { useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { toast } from 'sonner';
import { CheckCircle2, ArrowRight, ShieldCheck, TrendingUp, Users, Clock } from 'lucide-react';

type AuthMode = 'login' | 'signup' | 'forgot_password';

export const AuthPage: React.FC = () => {
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    setLoading(true);

    try {
      const callbackUrl = new URL('/', window.location.origin).href;

      if (mode === 'signup') {
        if (!email || !password || !firstName) {
          setErrorMsg('Please fill in your name, email, and password.');
          setLoading(false);
          return;
        }

        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: {
            emailRedirectTo: callbackUrl,
            data: {
              first_name: firstName,
              last_name: lastName,
            },
          },
        });

        if (error) throw error;

        // Auto-create profile record if session returned immediately
        if (data.user) {
          await supabase.from('profiles').upsert({
            id: data.user.id,
            first_name: firstName,
            last_name: lastName,
            email: email,
          });
        }

        toast.success('Account created successfully! Welcome to RecoverFlow.');
        setSuccessMsg('Account registered! Redirecting to setup your business...');
      } else if (mode === 'login') {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });

        if (error) throw error;
        toast.success('Welcome back!');
      } else if (mode === 'forgot_password') {
        const resetUrl = new URL('/', window.location.origin).href;
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: resetUrl,
        });

        if (error) throw error;
        setSuccessMsg('Password reset link sent to your email. Please check your inbox.');
        toast.success('Password reset email sent');
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'An error occurred during authentication';
      setErrorMsg(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col lg:flex-row">
      {/* Left Branding / Value Proposition Column */}
      <div className="hidden lg:flex lg:w-1/2 bg-slate-900 text-white p-12 flex-col justify-between relative overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,_var(--tw-gradient-stops))] from-blue-900/40 via-slate-900 to-slate-950 -z-10" />
        
        <div>
          <Logo light size="lg" showTagline />
          
          <div className="mt-16 max-w-lg space-y-6">
            <h1 className="text-4xl font-extrabold tracking-tight leading-tight text-white">
              Stop chasing payments manually. <span className="text-blue-400">Collect 3x faster</span> with automated aging workflows.
            </h1>
            <p className="text-slate-300 text-lg leading-relaxed">
              Designed specifically for Indian wholesalers, distributors, manufacturers, and traders selling on credit.
            </p>
          </div>

          <div className="mt-12 space-y-4 max-w-md">
            <div className="flex items-center gap-3 bg-slate-800/60 border border-slate-700/60 p-3.5 rounded-xl backdrop-blur-sm">
              <div className="w-10 h-10 rounded-lg bg-blue-500/20 text-blue-400 flex items-center justify-center shrink-0">
                <Clock className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">Real-Time Overdue Aging</p>
                <p className="text-xs text-slate-400">Categorize receivables into 0-30, 31-60, 61-90 & 90+ day buckets</p>
              </div>
            </div>

            <div className="flex items-center gap-3 bg-slate-800/60 border border-slate-700/60 p-3.5 rounded-xl backdrop-blur-sm">
              <div className="w-10 h-10 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center shrink-0">
                <TrendingUp className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">1-Click WhatsApp Reminders</p>
                <p className="text-xs text-slate-400">Personalized polite payment notices pre-filled in customer WhatsApp</p>
              </div>
            </div>

            <div className="flex items-center gap-3 bg-slate-800/60 border border-slate-700/60 p-3.5 rounded-xl backdrop-blur-sm">
              <div className="w-10 h-10 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">Multi-Tenant Business Isolation</p>
                <p className="text-xs text-slate-400">Enterprise PostgreSQL RLS guarantees strict ledger data privacy</p>
              </div>
            </div>
          </div>
        </div>

        <div className="pt-8 border-t border-slate-800 text-xs text-slate-400 flex items-center justify-between">
          <span>Trusted by Indian Wholesale & B2B Enterprises</span>
          <span className="flex items-center gap-1.5 font-medium text-emerald-400">
            <CheckCircle2 className="w-4 h-4" /> GST & UPI Compliant
          </span>
        </div>
      </div>

      {/* Right Form Column */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-12">
        <div className="w-full max-w-md space-y-6">
          <div className="lg:hidden flex justify-center mb-4">
            <Logo size="md" showTagline />
          </div>

          <Card className="border-slate-200 shadow-xl shadow-slate-200/50 bg-white">
            <CardHeader className="space-y-1 pb-4">
              <CardTitle className="text-2xl font-bold text-slate-900">
                {mode === 'login' && 'Sign in to RecoverFlow'}
                {mode === 'signup' && 'Create your business account'}
                {mode === 'forgot_password' && 'Reset your password'}
              </CardTitle>
              <CardDescription className="text-slate-500">
                {mode === 'login' && 'Enter your registered credentials to access your receivable ledger.'}
                {mode === 'signup' && 'Start managing credit receivables and collecting faster today.'}
                {mode === 'forgot_password' && 'Enter your email to receive recovery instructions.'}
              </CardDescription>
            </CardHeader>

            <CardContent>
              {errorMsg && (
                <Alert variant="destructive" className="mb-4">
                  <AlertDescription>{errorMsg}</AlertDescription>
                </Alert>
              )}

              {successMsg && (
                <Alert className="mb-4 bg-emerald-50 border-emerald-200 text-emerald-800">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  <AlertDescription>{successMsg}</AlertDescription>
                </Alert>
              )}

              <form onSubmit={handleAuth} className="space-y-4">
                {mode === 'signup' && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="firstName" className="text-xs font-semibold text-slate-700">First Name *</Label>
                      <Input
                        id="firstName"
                        required
                        placeholder="e.g. Ramesh"
                        value={firstName}
                        onChange={(e) => setFirstName(e.target.value)}
                        className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="lastName" className="text-xs font-semibold text-slate-700">Last Name</Label>
                      <Input
                        id="lastName"
                        placeholder="e.g. Gupta"
                        value={lastName}
                        onChange={(e) => setLastName(e.target.value)}
                        className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                      />
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="email" className="text-xs font-semibold text-slate-700">Business Email Address *</Label>
                  <Input
                    id="email"
                    type="email"
                    required
                    placeholder="name@company.in"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                  />
                </div>

                {mode !== 'forgot_password' && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="password" className="text-xs font-semibold text-slate-700">Password *</Label>
                      {mode === 'login' && (
                        <button
                          type="button"
                          onClick={() => {
                            setMode('forgot_password');
                            setErrorMsg(null);
                          }}
                          className="text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline"
                        >
                          Forgot password?
                        </button>
                      )}
                    </div>
                    <Input
                      id="password"
                      type="password"
                      required
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                    />
                  </div>
                )}

                <Button
                  type="submit"
                  disabled={loading}
                  className="w-full bg-blue-600 hover:bg-blue-700 text-white font-medium py-2.5 rounded-lg shadow-sm transition-all"
                >
                  {loading ? (
                    <span className="flex items-center gap-2">
                      <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      Processing...
                    </span>
                  ) : (
                    <span className="flex items-center justify-center gap-2">
                      {mode === 'login' && 'Sign In to Workspace'}
                      {mode === 'signup' && 'Create Business Workspace'}
                      {mode === 'forgot_password' && 'Send Password Reset Email'}
                      <ArrowRight className="w-4 h-4" />
                    </span>
                  )}
                </Button>
              </form>
            </CardContent>

            <CardFooter className="pt-2 border-t border-slate-100 flex flex-col items-center gap-2 text-sm text-slate-600">
              {mode === 'login' && (
                <p>
                  Don&apos;t have a workspace yet?{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setMode('signup');
                      setErrorMsg(null);
                    }}
                    className="font-semibold text-blue-600 hover:text-blue-700 hover:underline"
                  >
                    Register Business
                  </button>
                </p>
              )}

              {mode === 'signup' && (
                <p>
                  Already have an account?{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setMode('login');
                      setErrorMsg(null);
                    }}
                    className="font-semibold text-blue-600 hover:text-blue-700 hover:underline"
                  >
                    Sign In
                  </button>
                </p>
              )}

              {mode === 'forgot_password' && (
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setErrorMsg(null);
                  }}
                  className="font-semibold text-blue-600 hover:text-blue-700 hover:underline text-xs"
                >
                  Back to Sign In
                </button>
              )}
            </CardFooter>
          </Card>
        </div>
      </div>
    </div>
  );
};
