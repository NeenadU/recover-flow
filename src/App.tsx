import React from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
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

const queryClient = new QueryClient();

const AuthenticatedApp: React.FC = () => {
  const { user, loading, needsOnboarding } = useAuth();

  if (loading) {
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

  if (!user) {
    return <AuthPage />;
  }

  if (needsOnboarding) {
    return <OnboardingPage />;
  }

  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route path="/" element={<Index />} />
        <Route path="/customers" element={<CustomersPage />} />
        <Route path="/invoices" element={<InvoicesPage />} />
        <Route path="/payments" element={<PaymentsPage />} />
        <Route path="/follow-ups" element={<FollowUpsPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/import-export" element={<CsvImportExport />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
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
