import React, { useState } from 'react';
import { NavLink, useNavigate, useLocation } from 'react-router-dom';
import { 
  LayoutDashboard, 
  Users, 
  ReceiptText, 
  CreditCard, 
  PhoneCall, 
  FileSpreadsheet, 
  BarChart3, 
  Settings, 
  LogOut, 
  Building2, 
  Plus, 
  Menu, 
  X, 
  Sparkles,
  ChevronDown,
  Bell
} from 'lucide-react';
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
import { Badge } from '@/components/ui/badge';

interface AppLayoutProps {
  children: React.ReactNode;
}

export const AppLayout: React.FC<AppLayoutProps> = ({ children }) => {
  const { user, currentBusiness, businesses, switchBusiness, loadDemoData, signOut } = useAuth();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [loadingDemo, setLoadingDemo] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();

  const navItems = [
    { label: 'Overview', path: '/', icon: LayoutDashboard },
    { label: 'Customers', path: '/customers', icon: Users },
    { label: 'Invoices', path: '/invoices', icon: ReceiptText },
    { label: 'Payments', path: '/payments', icon: CreditCard },
    { label: 'Follow-ups', path: '/follow-ups', icon: PhoneCall, badge: 'WhatsApp' },
    { label: 'Reports', path: '/reports', icon: BarChart3 },
    { label: 'Import / Export', path: '/import-export', icon: FileSpreadsheet },
    { label: 'Settings', path: '/settings', icon: Settings },
  ];

  const handleLoadDemo = async () => {
    setLoadingDemo(true);
    await loadDemoData();
    setLoadingDemo(false);
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col md:flex-row">
      {/* Mobile Top Header */}
      <header className="md:hidden flex items-center justify-between px-4 py-3 bg-white border-b border-slate-200 sticky top-0 z-40">
        <Logo size="sm" />
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="text-slate-600"
          >
            {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </Button>
        </div>
      </header>

      {/* Sidebar for Desktop & Mobile Overlay */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 bg-slate-900 text-slate-200 flex flex-col transition-transform duration-200 ease-in-out md:static md:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Sidebar Brand Header */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between">
          <Logo size="sm" light showTagline />
          <button
            onClick={() => setMobileMenuOpen(false)}
            className="md:hidden text-slate-400 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Business Selector */}
        <div className="p-3 border-b border-slate-800">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button className="w-full flex items-center justify-between px-3 py-2 text-left rounded-lg bg-slate-800/80 hover:bg-slate-800 border border-slate-700/60 transition-colors">
                <div className="flex items-center gap-2.5 truncate">
                  <div className="w-7 h-7 rounded-md bg-blue-600/30 text-blue-400 flex items-center justify-center font-bold text-xs shrink-0">
                    <Building2 className="w-4 h-4" />
                  </div>
                  <div className="truncate">
                    <p className="text-xs font-semibold text-white truncate">
                      {currentBusiness?.name || 'Workspace'}
                    </p>
                    <p className="text-[10px] text-slate-400 truncate">
                      {currentBusiness?.business_type || 'Indian SMB'}
                    </p>
                  </div>
                </div>
                <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 ml-1" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-56 bg-slate-900 border-slate-800 text-slate-200" align="start">
              <DropdownMenuLabel className="text-xs text-slate-400">Your Businesses</DropdownMenuLabel>
              {businesses.map((biz) => (
                <DropdownMenuItem
                  key={biz.id}
                  onClick={() => switchBusiness(biz.id)}
                  className={`cursor-pointer text-xs ${
                    biz.id === currentBusiness?.id ? 'bg-blue-600/20 text-blue-400 font-semibold' : 'hover:bg-slate-800'
                  }`}
                >
                  <Building2 className="w-3.5 h-3.5 mr-2" />
                  <span className="truncate">{biz.name}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator className="bg-slate-800" />
              <DropdownMenuItem
                onClick={() => navigate('/onboarding')}
                className="cursor-pointer text-xs text-blue-400 hover:bg-slate-800"
              >
                <Plus className="w-3.5 h-3.5 mr-2" />
                Add New Business
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Navigation Items */}
        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = location.pathname === item.path;
            return (
              <NavLink
                key={item.path}
                to={item.path}
                onClick={() => setMobileMenuOpen(false)}
                className={`flex items-center justify-between px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                    : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                }`}
              >
                <div className="flex items-center gap-3">
                  <Icon className={`w-4 h-4 ${isActive ? 'text-white' : 'text-slate-400'}`} />
                  <span>{item.label}</span>
                </div>
                {item.badge && (
                  <Badge className="bg-emerald-500/20 text-emerald-300 border-emerald-500/30 text-[10px] font-medium px-1.5 py-0 h-4">
                    {item.badge}
                  </Badge>
                )}
              </NavLink>
            );
          })}
        </nav>

        {/* Demo Data Quick Load Button */}
        <div className="p-3 border-t border-slate-800">
          <button
            onClick={handleLoadDemo}
            disabled={loadingDemo}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-emerald-950/60 border border-emerald-600/30 text-emerald-400 hover:bg-emerald-900/60 hover:text-emerald-300 text-xs font-medium transition-colors disabled:opacity-50"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>{loadingDemo ? 'Loading Sample...' : 'Load Sample Indian Data'}</span>
          </button>
        </div>

        {/* Sidebar Footer / User Profile */}
        <div className="p-3 border-t border-slate-800 bg-slate-950/40">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5 truncate">
              <div className="w-8 h-8 rounded-full bg-blue-600/30 border border-blue-500/30 text-blue-300 flex items-center justify-center font-bold text-xs uppercase">
                {user?.email?.charAt(0) || 'U'}
              </div>
              <div className="truncate">
                <p className="text-xs font-medium text-slate-200 truncate">
                  {user?.user_metadata?.first_name || user?.email?.split('@')[0]}
                </p>
                <p className="text-[10px] text-slate-400 truncate">{user?.email}</p>
              </div>
            </div>
            <Button
              variant="ghost"
              size="icon"
              onClick={signOut}
              title="Sign Out"
              className="text-slate-400 hover:text-rose-400 hover:bg-slate-800 h-8 w-8"
            >
              <LogOut className="w-4 h-4" />
            </Button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-y-auto">
        {/* Desktop Top Navbar */}
        <header className="hidden md:flex items-center justify-between h-16 px-8 bg-white border-b border-slate-200 sticky top-0 z-30">
          <div className="flex items-center gap-4">
            <h1 className="text-lg font-bold text-slate-900">
              {currentBusiness?.name || 'RecoverFlow'}
            </h1>
            {currentBusiness?.gstin && (
              <span className="text-xs px-2 py-0.5 bg-slate-100 text-slate-600 rounded-md font-mono border border-slate-200">
                GSTIN: {currentBusiness.gstin}
              </span>
            )}
          </div>

          <div className="flex items-center gap-3">
            <Button
              size="sm"
              variant="outline"
              onClick={() => navigate('/invoices?action=new')}
              className="rounded-lg border-slate-200 text-slate-700 hover:text-blue-600 hover:border-blue-200 gap-1.5 h-9"
            >
              <Plus className="w-4 h-4" />
              <span>Create Invoice</span>
            </Button>

            <Button
              size="sm"
              onClick={() => navigate('/payments?action=record')}
              className="rounded-lg bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-500/20 gap-1.5 h-9"
            >
              <CreditCard className="w-4 h-4" />
              <span>Record Payment</span>
            </Button>

            <div className="h-5 w-px bg-slate-200 mx-1" />

            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate('/follow-ups')}
              className="relative text-slate-500 hover:text-slate-900 h-9 w-9"
              title="Today's Reminders"
            >
              <Bell className="w-4 h-4" />
              <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-rose-500 ring-2 ring-white" />
            </Button>
          </div>
        </header>

        {/* Main Routed Page Content */}
        <main className="flex-1 p-4 md:p-8 max-w-7xl mx-auto w-full">
          {children}
        </main>
      </div>

      {/* Mobile Menu Backdrop */}
      {mobileMenuOpen && (
        <div
          onClick={() => setMobileMenuOpen(false)}
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-40 md:hidden"
        />
      )}
    </div>
  );
};
