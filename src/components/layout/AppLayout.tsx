import React, { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { Logo } from '@/components/brand/Logo';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  LayoutDashboard,
  Users,
  FileText,
  CreditCard,
  MessageSquareWarning,
  BarChart3,
  FileSpreadsheet,
  Settings,
  LogOut,
  Building2,
  PlusCircle,
  Menu,
  X,
  Sparkles,
  ChevronDown,
  UserCheck,
} from 'lucide-react';

export const AppLayout: React.FC = () => {
  const { currentBusiness, currentRole, businesses, switchBusiness, user, signOut, loadDemoData } = useAuth();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [loadingDemo, setLoadingDemo] = useState(false);
  const navigate = useNavigate();

  const roleLabel = currentRole
    ? `${currentRole.charAt(0).toUpperCase()}${currentRole.slice(1)} Access`
    : 'Member Access';

  const navItems = [
    { name: 'Overview', to: '/dashboard', icon: LayoutDashboard },
    { name: 'Customers', to: '/customers', icon: Users },
    { name: 'Invoices', to: '/invoices', icon: FileText },
    { name: 'Payments', to: '/payments', icon: CreditCard },
    { name: 'Follow-ups', to: '/follow-ups', icon: MessageSquareWarning, highlight: true },
    { name: 'Reports', to: '/reports', icon: BarChart3 },
    { name: 'Import / Export', to: '/import-export', icon: FileSpreadsheet },
    { name: 'Settings', to: '/settings', icon: Settings },
  ];

  const handleDemoClick = async () => {
    setLoadingDemo(true);
    await loadDemoData();
    setLoadingDemo(false);
  };

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Fixed Sidebar */}
      <aside className="hidden lg:flex w-64 flex-col justify-between bg-white border-r border-slate-200/80 shrink-0 select-none">
        <div>
          {/* Brand Logo header */}
          <div className="h-16 flex items-center px-6 border-b border-slate-100">
            <Logo size="md" />
          </div>

          {/* Active Business Switcher */}
          <div className="px-4 py-3 border-b border-slate-100">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button className="w-full flex items-center justify-between p-2 rounded-xl border border-slate-200/80 bg-slate-50/70 hover:bg-slate-100/70 transition-all text-left group">
                  <div className="flex items-center gap-2.5 overflow-hidden">
                    <div className="w-8 h-8 rounded-lg bg-blue-600 text-white flex items-center justify-center font-bold text-xs shrink-0 shadow-sm">
                      {currentBusiness?.name?.[0]?.toUpperCase() || 'B'}
                    </div>
                    <div className="overflow-hidden">
                      <p className="text-xs font-semibold text-slate-900 truncate">
                        {currentBusiness?.name || 'My Business'}
                      </p>
                      <p className="text-[10px] text-slate-500 truncate">
                        {currentBusiness?.business_type || 'Active Workspace'}
                      </p>
                    </div>
                  </div>
                  <ChevronDown className="w-4 h-4 text-slate-400 group-hover:text-slate-600 shrink-0" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56 p-1">
                <DropdownMenuLabel className="text-[10px] text-slate-500 uppercase tracking-wider px-2 py-1.5">
                  Business Workspaces
                </DropdownMenuLabel>
                {businesses.map((biz) => (
                  <DropdownMenuItem
                    key={biz.id}
                    onClick={() => switchBusiness(biz.id)}
                    className={`flex items-center gap-2 text-xs py-2 px-2 rounded-lg cursor-pointer ${
                      biz.id === currentBusiness?.id ? 'bg-blue-50 text-blue-700 font-semibold' : ''
                    }`}
                  >
                    <Building2 className="w-4 h-4 text-slate-500" />
                    <span className="truncate">{biz.name}</span>
                    {biz.id === currentBusiness?.id && (
                      <span className="ml-auto text-[10px] bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded font-bold">
                        ACTIVE
                      </span>
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {/* Main Navigation links */}
          <nav className="p-3 space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/dashboard'}
                  className={({ isActive }) =>
                    `flex items-center justify-between px-3.5 py-2.5 rounded-xl text-xs font-medium transition-all ${
                      isActive
                        ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/25 font-semibold'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                    }`
                  }
                >
                  {({ isActive }) => (
                    <>
                      <div className="flex items-center gap-3">
                        <Icon className={`w-4 h-4 ${isActive ? 'text-white' : 'text-slate-500'}`} />
                        <span>{item.name}</span>
                      </div>
                      {item.highlight && !isActive && (
                        <span className="flex h-2 w-2 rounded-full bg-amber-500 ring-2 ring-white" />
                      )}
                    </>
                  )}
                </NavLink>
              );
            })}
          </nav>
        </div>

        {/* Sidebar Footer / Quick Demo Data loader & Account */}
        <div className="p-3 border-t border-slate-100 space-y-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleDemoClick}
            disabled={loadingDemo}
            className="w-full text-xs flex items-center justify-center gap-1.5 border-dashed border-blue-300 text-blue-700 bg-blue-50/50 hover:bg-blue-100/60 rounded-xl"
          >
            <Sparkles className="w-3.5 h-3.5 text-blue-600" />
            {loadingDemo ? 'Loading Sample...' : 'Reset / Load Demo Data'}
          </Button>

          <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-100">
            <div className="flex items-center gap-2 overflow-hidden">
              <div className="w-7 h-7 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center font-bold text-xs shrink-0">
                {user?.email?.[0]?.toUpperCase() || 'U'}
              </div>
              <div className="truncate">
                <p className="text-xs font-medium text-slate-800 truncate">{user?.email}</p>
                <p className="text-[10px] text-emerald-600 font-medium flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  {roleLabel}
                </p>
              </div>
            </div>
            <button
              onClick={() => signOut()}
              title="Sign Out"
              className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 transition-colors"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Container */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Top Navbar */}
        <header className="h-16 bg-white border-b border-slate-200/80 px-4 sm:px-6 flex items-center justify-between shrink-0 sticky top-0 z-20">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              className="lg:hidden p-2 rounded-lg text-slate-600 hover:bg-slate-100"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
            <div className="lg:hidden">
              <Logo size="sm" />
            </div>

            <div className="hidden sm:flex items-center gap-2 text-xs font-semibold text-slate-700">
              <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                {currentBusiness?.name || 'Workspace'}
              </span>
              <span className="text-slate-400">•</span>
              <span className="text-slate-500 font-normal">Indian SMB Receivables Ledger</span>
            </div>
          </div>

          {/* Right Header Actions */}
          <div className="flex items-center gap-2 sm:gap-3">
            <Button
              size="sm"
              onClick={() => navigate('/invoices?action=new')}
              className="bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-medium gap-1.5 shadow-sm"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">New Invoice</span>
              <span className="sm:hidden">Invoice</span>
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button className="flex items-center gap-2 pl-2 pr-1 py-1 rounded-full hover:bg-slate-100 border border-slate-200 transition-colors">
                  <div className="w-7 h-7 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-xs">
                    {user?.email?.[0]?.toUpperCase() || 'U'}
                  </div>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-400 mr-1" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48 p-1">
                <DropdownMenuLabel className="text-xs font-normal text-slate-500">
                  Signed in as
                  <p className="font-semibold text-slate-900 truncate">{user?.email}</p>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => navigate('/settings')} className="text-xs cursor-pointer">
                  <Settings className="w-3.5 h-3.5 mr-2" />
                  Business Settings
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => navigate('/customers')} className="text-xs cursor-pointer">
                  <UserCheck className="w-3.5 h-3.5 mr-2" />
                  Customer Directory
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => signOut()} className="text-xs text-rose-600 font-medium cursor-pointer">
                  <LogOut className="w-3.5 h-3.5 mr-2" />
                  Sign Out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {/* Mobile Navigation Drawer */}
        {mobileMenuOpen && (
          <div className="lg:hidden bg-white border-b border-slate-200 p-4 space-y-3 z-30 shadow-lg">
            <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">
              Workspace: {currentBusiness?.name}
            </div>
            <div className="space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.to === '/dashboard'}
                    onClick={() => setMobileMenuOpen(false)}
                    className={({ isActive }) =>
                      `flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium ${
                        isActive
                          ? 'bg-blue-600 text-white font-semibold'
                          : 'text-slate-600 hover:bg-slate-100'
                      }`
                    }
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.name}</span>
                  </NavLink>
                );
              })}
            </div>

            <div className="pt-2 border-t border-slate-100 flex flex-col gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setMobileMenuOpen(false);
                  handleDemoClick();
                }}
                className="text-xs justify-center"
              >
                <Sparkles className="w-3.5 h-3.5 mr-1 text-blue-600" />
                Reset / Load Demo Records
              </Button>
            </div>
          </div>
        )}

        {/* Dynamic Route Content */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
          <div className="max-w-7xl mx-auto">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
};
