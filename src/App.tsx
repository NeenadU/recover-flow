import React from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { resolveWorkspaceRoutingState } from "@/lib/auth/onboardingRouting";
import { AuthPage } from "@/pages/Auth";
import { OnboardingPage } from "@/pages/Onboarding";
import { AppLayout } from "@/components/layout/AppLayout";
import Index from "@/pages/Index";
import { CustomersPage } from "@/pages/Customers";
import { InvoicesPage } from "@/pages/Invoices";
import { PaymentsPage } from "@/pages/Payments";
import { FollowUpsPage } from "@/pages/FollowUps";
import { ReportsPage } from "@/pages/Reports";
import { SettingsPage } from "@/pages/Settings";
import { CsvImportExport } from "@/pages/CsvImportExport";
import { Logo } from "@/components/brand/Logo";
import { AlertTriangle, RefreshCw, LogOut } from "lucide-react";

const queryClient = new QueryClient();

const WorkspaceErrorView: React.FC<{
  message: string;
  onRetry: () => Promise<void>;
  onSignOut: () => Promise<void>;
}> = ({ message, onRetry, onSignOut }) => {
  const [retrying, setRetrying] = React.useState(false);

  const handleRetry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6">
      <div className="mb-6">
        <Logo size="lg" />
      </div>
      <Card className="w-full max-w-md border-rose-200 shadow-lg bg-white">
        <CardHeader>
          <div className="flex items-center gap-2 text-rose-600 mb-1">
            <AlertTriangle className="w-5 h-5" />
            <CardTitle className="text-lg">Workspace Loading Error</CardTitle>
          </div>
          <CardDescription>
            RecoverFlow could not verify your business memberships. No data was modified.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-100 text-xs text-rose-800 break-words">
            {message}
          </div>
          <div className="flex items-center gap-2">
            <Button onClick={handleRetry} disabled={retrying} className="flex-1 bg-blue-600 hover:bg-blue-700 text-white">
              <RefreshCw className={`w-4 h-4 mr-2 ${retrying ? 'animate-spin' : ''}`} />
              {retrying ? 'Retrying...' : 'Retry'}
            </Button>
            <Button variant="outline" onClick={onSignOut}>
              <LogOut className="w-4 h-4 mr-2" />
              Sign Out
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};

const AuthenticatedApp: React.FC = () => {
  const {
    user,
    currentBusiness,
    loading,
    needsOnboarding,
    workspaceError,
    isPasswordRecovery,
    refreshBusiness,
    signOut,
  } = useAuth();
  const location = useLocation();

  const decision = resolveWorkspaceRoutingState({
    loading,
    hasUser: Boolean(user),
    isPasswordRecovery,
    workspaceError,
    needsOnboarding,
    hasActiveBusiness: Boolean(currentBusiness),
    currentPath: location.pathname,
  });

  if (decision.action === 'loading') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-slate-50 gap-4">
        <Logo size="lg" />
        <div className="flex items-center gap-2 text-xs text-slate-500 font-medium">
          <span className="w-4 h-4 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
          Loading workspace &amp; financial ledger...
        </div>
      </div>
    );
  }

  if (decision.action === 'render_auth') {
    return <AuthPage initialMode="login" />;
  }

  if (decision.action === 'render_reset_password') {
    return <AuthPage initialMode="update_password" />;
  }

  if (decision.action === 'render_workspace_error') {
    return (
      <WorkspaceErrorView
        message={workspaceError || 'Unknown error'}
        onRetry={refreshBusiness}
        onSignOut={signOut}
      />
    );
  }

  if (decision.action === 'render_onboarding') {
    return <OnboardingPage />;
  }

  if (decision.action === 'redirect') {
    return <Navigate to={decision.to} replace />;
  }

  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route path="/dashboard" element={<Index />} />
        <Route path="/customers" element={<CustomersPage />} />
        <Route path="/invoices" element={<InvoicesPage />} />
        <Route path="/payments" element={<PaymentsPage />} />
        <Route path="/follow-ups" element={<FollowUpsPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/import-export" element={<CsvImportExport />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
};

const App: React.FC = () => {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster position="top-right" richColors />
        <AuthProvider>
          <BrowserRouter>
            <AuthenticatedApp />
          </BrowserRouter>
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
};

export default App;
