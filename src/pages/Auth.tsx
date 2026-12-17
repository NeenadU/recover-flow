import React, { useState, useEffect, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import {
  classifyAuthError,
  classifySignUpOutcome,
  CooldownAction,
  DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS,
  formatCooldownDuration,
  getRemainingCooldownSeconds,
  setAuthCooldown,
} from '@/lib/auth/onboardingRouting';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { toast } from 'sonner';
import { CheckCircle2, ArrowRight, ShieldCheck, TrendingUp, Clock, MailCheck, RefreshCw } from 'lucide-react';

export type AuthMode = 'login' | 'signup' | 'forgot_password' | 'update_password';

interface AuthPageProps {
  initialMode?: AuthMode;
}

export const AuthPage: React.FC<AuthPageProps> = ({ initialMode = 'login' }) => {
  const { authCallbackError, clearAuthCallbackError, clearPasswordRecovery, refreshBusiness, signOut } = useAuth();

  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [loading, setLoading] = useState(false);
  const [resendingConfirmation, setResendingConfirmation] = useState(false);
  const [showResendConfirmation, setShowResendConfirmation] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [submitCooldownSeconds, setSubmitCooldownSeconds] = useState(0);
  const [resendCooldownSeconds, setResendCooldownSeconds] = useState(0);
  const submittingRef = useRef(false);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (authCallbackError) {
      setErrorMsg(authCallbackError);
    }
  }, [authCallbackError]);

  useEffect(() => {
    const syncCooldowns = () => {
      const normalized = email.trim().toLowerCase();
      const action: CooldownAction | null =
        mode === 'signup' ? 'signup' : mode === 'forgot_password' ? 'forgot_password' : null;
      setSubmitCooldownSeconds(action ? getRemainingCooldownSeconds(action, normalized) : 0);
      setResendCooldownSeconds(getRemainingCooldownSeconds('resend', normalized));
    };

    syncCooldowns();
    const timer = window.setInterval(syncCooldowns, 1000);
    return () => window.clearInterval(timer);
  }, [email, mode]);

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setErrorMsg(null);
    setSuccessMsg(null);
    setShowResendConfirmation(false);
    clearAuthCallbackError();
  };

  const handleResendConfirmation = async () => {
    if (submittingRef.current || resendingConfirmation) return;

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      setErrorMsg('Please enter your registered email address first.');
      return;
    }

    const activeCooldown = getRemainingCooldownSeconds('resend', normalizedEmail);
    if (activeCooldown > 0) {
      setResendCooldownSeconds(activeCooldown);
      setErrorMsg(`Please wait ${formatCooldownDuration(activeCooldown)} before requesting another verification email.`);
      return;
    }

    submittingRef.current = true;
    setResendingConfirmation(true);
    try {
      const callbackUrl = new URL('/', window.location.origin).href;
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: normalizedEmail,
        options: { emailRedirectTo: callbackUrl },
      });

      if (error) throw error;
      const cooldown = setAuthCooldown('resend', normalizedEmail, DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS);
      setResendCooldownSeconds(cooldown);
      setErrorMsg(null);
      setShowResendConfirmation(false);
      setSuccessMsg(`A fresh verification link has been sent to ${normalizedEmail}. Please check your inbox.`);
      toast.success('Verification email resent');
    } catch (err: unknown) {
      const classified = classifyAuthError(err);
      if (classified.retryAfterSeconds) {
        const cooldown = setAuthCooldown('resend', normalizedEmail, classified.retryAfterSeconds);
        setResendCooldownSeconds(cooldown);
      }
      setErrorMsg(classified.message);
      toast.error(classified.message);
    } finally {
      submittingRef.current = false;
      setResendingConfirmation(false);
    }
  };

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    setErrorMsg(null);
    setSuccessMsg(null);
    setShowResendConfirmation(false);
    clearAuthCallbackError();

    const normalizedEmail = email.trim().toLowerCase();
    if (mode === 'signup' || mode === 'forgot_password') {
      const cooldownAction: CooldownAction = mode === 'signup' ? 'signup' : 'forgot_password';
      const remaining = getRemainingCooldownSeconds(cooldownAction, normalizedEmail);
      if (remaining > 0) {
        setSubmitCooldownSeconds(remaining);
        const msg = `Please wait ${formatCooldownDuration(remaining)} before sending another email request.`;
        setErrorMsg(msg);
        return;
      }
    }

    submittingRef.current = true;
    setLoading(true);

    try {
      const callbackUrl = new URL('/', window.location.origin).href;

      if (mode === 'signup') {
        if (!normalizedEmail || !password || !firstName.trim()) {
          setErrorMsg('Please fill in your first name, business email, and password.');
          return;
        }
        if (password.length < 6) {
          setErrorMsg('Password must be at least 6 characters long.');
          return;
        }

        const { data, error } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
          options: {
            emailRedirectTo: callbackUrl,
            data: {
              first_name: firstName.trim(),
              last_name: lastName.trim(),
            },
          },
        });

        const outcome = classifySignUpOutcome({
          email: normalizedEmail,
          user: data?.user,
          session: data?.session,
          error,
        });

        if (outcome.status === 'error') {
          if (outcome.retryAfterSeconds) {
            const cooldown = setAuthCooldown('signup', normalizedEmail, outcome.retryAfterSeconds);
            setSubmitCooldownSeconds(cooldown);
          }
          setErrorMsg(outcome.message);
          toast.error(outcome.message);
          return;
        }

        if (outcome.status === 'authenticated' && data.user && data.session) {
          const { error: profileError } = await supabase.from('profiles').upsert({
            id: data.user.id,
            first_name: firstName.trim(),
            last_name: lastName.trim() || null,
            email: normalizedEmail,
            updated_at: new Date().toISOString(),
          });
          if (profileError) {
            console.warn('Non-blocking profile upsert notice:', profileError.message);
          }

          setPassword('');
          toast.success('Account created! Let us set up your business.');
          setSuccessMsg(outcome.message);
          return;
        }

        // Verification required (either new unconfirmed account or obfuscated duplicate email)
        const cooldown = setAuthCooldown('signup', normalizedEmail, DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS);
        setSubmitCooldownSeconds(cooldown);
        setPassword('');
        setSuccessMsg(outcome.message);
        toast.info('Please check your email for verification instructions.');
      } else if (mode === 'login') {
        if (!normalizedEmail || !password) {
          setErrorMsg('Please enter both your email address and password.');
          return;
        }

        const { error } = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password,
        });

        if (error) {
          const classified = classifyAuthError(error);
          setErrorMsg(classified.message);
          setShowResendConfirmation(classified.isUnconfirmedEmail);
          toast.error(classified.message);
          return;
        }

        toast.success('Welcome back!');
      } else if (mode === 'forgot_password') {
        if (!normalizedEmail) {
          setErrorMsg('Please enter your registered email address.');
          return;
        }

        const { error } = await supabase.auth.resetPasswordForEmail(normalizedEmail, {
          redirectTo: callbackUrl,
        });

        if (error) {
          const classified = classifyAuthError(error);
          if (classified.retryAfterSeconds) {
            const cooldown = setAuthCooldown('forgot_password', normalizedEmail, classified.retryAfterSeconds);
            setSubmitCooldownSeconds(cooldown);
          }
          setErrorMsg(classified.message);
          toast.error(classified.message);
          return;
        }

        const cooldown = setAuthCooldown('forgot_password', normalizedEmail, DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS);
        setSubmitCooldownSeconds(cooldown);
        setSuccessMsg(
          `If ${normalizedEmail} is registered in RecoverFlow, a password reset link has been sent to your inbox.`
        );
        toast.success('Password reset instructions sent');
      } else if (mode === 'update_password') {
        if (password.length < 6) {
          setErrorMsg('New password must be at least 6 characters long.');
          return;
        }
        if (password !== confirmPassword) {
          setErrorMsg('Passwords do not match. Please re-enter them.');
          return;
        }

        const { error } = await supabase.auth.updateUser({ password });
        if (error) {
          const classified = classifyAuthError(error);
          setErrorMsg(classified.message);
          toast.error(classified.message);
          return;
        }

        setPassword('');
        setConfirmPassword('');
        clearPasswordRecovery();
        await refreshBusiness();
        toast.success('Password updated successfully!');
      }
    } catch (err: unknown) {
      const classified = classifyAuthError(err);
      if (classified.retryAfterSeconds && (mode === 'signup' || mode === 'forgot_password')) {
        const cooldown = setAuthCooldown(mode, normalizedEmail, classified.retryAfterSeconds);
        setSubmitCooldownSeconds(cooldown);
      }
      setErrorMsg(classified.message);
      toast.error(classified.message);
    } finally {
      submittingRef.current = false;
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
                {mode === 'signup' && 'Create your RecoverFlow account'}
                {mode === 'forgot_password' && 'Reset your password'}
                {mode === 'update_password' && 'Set a new password'}
              </CardTitle>
              <CardDescription className="text-slate-500">
                {mode === 'login' && 'Enter your registered credentials to access your receivable ledger.'}
                {mode === 'signup' && 'Register your account first, then configure your business workspace.'}
                {mode === 'forgot_password' && 'Enter your email to receive password recovery instructions.'}
                {mode === 'update_password' && 'Choose a new password for your RecoverFlow account.'}
              </CardDescription>
            </CardHeader>

            <CardContent>
              {errorMsg && (
                <Alert variant="destructive" className="mb-4">
                  <AlertDescription className="space-y-2">
                    <p>{errorMsg}</p>
                    {showResendConfirmation && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={resendingConfirmation || resendCooldownSeconds > 0}
                        onClick={handleResendConfirmation}
                        className="mt-2 h-8 text-xs bg-white text-slate-900 border-slate-300 hover:bg-slate-50"
                      >
                        {resendingConfirmation ? (
                          <span className="flex items-center gap-1.5">
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            Sending...
                          </span>
                        ) : resendCooldownSeconds > 0 ? (
                          `Resend available in ${formatCooldownDuration(resendCooldownSeconds)}`
                        ) : (
                          'Resend confirmation email'
                        )}
                      </Button>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {successMsg && (
                <Alert className="mb-4 bg-emerald-50 border-emerald-200 text-emerald-900">
                  <MailCheck className="h-4 w-4 text-emerald-600" />
                  <AlertDescription className="text-xs sm:text-sm leading-relaxed">
                    {successMsg}
                  </AlertDescription>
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

                {mode !== 'update_password' && (
                  <div className="space-y-1.5">
                    <Label htmlFor="email" className="text-xs font-semibold text-slate-700">Business Email Address *</Label>
                    <Input
                      id="email"
                      type="email"
                      required
                      autoComplete="email"
                      placeholder="name@company.in"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                    />
                  </div>
                )}

                {(mode === 'login' || mode === 'signup') && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="password" className="text-xs font-semibold text-slate-700">Password *</Label>
                      {mode === 'login' && (
                        <button
                          type="button"
                          onClick={() => switchMode('forgot_password')}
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
                      minLength={6}
                      autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                      placeholder="••••••••"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                    />
                  </div>
                )}

                {mode === 'update_password' && (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="newPassword" className="text-xs font-semibold text-slate-700">New Password *</Label>
                      <Input
                        id="newPassword"
                        type="password"
                        required
                        minLength={6}
                        autoComplete="new-password"
                        placeholder="Minimum 6 characters"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="confirmPassword" className="text-xs font-semibold text-slate-700">Confirm New Password *</Label>
                      <Input
                        id="confirmPassword"
                        type="password"
                        required
                        minLength={6}
                        autoComplete="new-password"
                        placeholder="Re-enter new password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="rounded-lg border-slate-200 focus-visible:ring-blue-600"
                      />
                    </div>
                  </>
                )}

                <Button
                  type="submit"
                  disabled={
                    loading ||
                    ((mode === 'signup' || mode === 'forgot_password') && submitCooldownSeconds > 0)
                  }
                  className="w-full bg-blue-600 hover:bg-blue-700 text-white font-medium py-2.5 rounded-lg shadow-sm transition-all"
                >
                  {loading ? (
                    <span className="flex items-center gap-2">
                      <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      Processing...
                    </span>
                  ) : (mode === 'signup' || mode === 'forgot_password') && submitCooldownSeconds > 0 ? (
                    <span className="flex items-center justify-center gap-2">
                      Wait {formatCooldownDuration(submitCooldownSeconds)} before retrying
                    </span>
                  ) : (
                    <span className="flex items-center justify-center gap-2">
                      {mode === 'login' && 'Sign In to Workspace'}
                      {mode === 'signup' && 'Create Account'}
                      {mode === 'forgot_password' && 'Send Password Reset Email'}
                      {mode === 'update_password' && 'Update Password & Continue'}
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
                    onClick={() => switchMode('signup')}
                    className="font-semibold text-blue-600 hover:text-blue-700 hover:underline"
                  >
                    Create Account
                  </button>
                </p>
              )}

              {mode === 'signup' && (
                <p>
                  Already have an account?{' '}
                  <button
                    type="button"
                    onClick={() => switchMode('login')}
                    className="font-semibold text-blue-600 hover:text-blue-700 hover:underline"
                  >
                    Sign In
                  </button>
                </p>
              )}

              {mode === 'forgot_password' && (
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="font-semibold text-blue-600 hover:text-blue-700 hover:underline text-xs"
                >
                  Back to Sign In
                </button>
              )}

              {mode === 'update_password' && (
                <button
                  type="button"
                  onClick={async () => {
                    clearPasswordRecovery();
                    await signOut();
                  }}
                  className="font-semibold text-slate-500 hover:text-slate-700 hover:underline text-xs"
                >
                  Cancel and Sign Out
                </button>
              )}
            </CardFooter>
          </Card>
        </div>
      </div>
    </div>
  );
};
