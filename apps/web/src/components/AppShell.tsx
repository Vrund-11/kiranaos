import type { Role } from '@kiranaos/contracts';
import {
  BarChart3,
  Bell,
  Boxes,
  Building2,
  ClipboardCheck,
  CreditCard,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  Receipt,
  ShieldCheck,
  ShoppingCart,
  Store,
  X,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useSync } from '../lib/sync-engine.js';
import { ConflictDrawer } from './ConflictDrawer.js';
import { SyncStatusControls } from './SyncStatusControls.js';

interface NavItem {
  to: string;
  label: string;
  icon: typeof ShoppingCart;
  roles?: Array<Role | 'PLATFORM_ADMIN'>;
}

const NAV_ITEMS: NavItem[] = [
  {
    to: '/admin/organisations',
    label: 'Organisations & DLQ',
    icon: ShieldCheck,
    roles: ['PLATFORM_ADMIN'],
  },
  {
    to: '/dashboard',
    label: 'Dashboard',
    icon: LayoutDashboard,
    roles: ['OWNER', 'MANAGER'],
  },
  { to: '/pos', label: 'POS Terminal', icon: ShoppingCart, roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  {
    to: '/sales',
    label: 'Sales History',
    icon: Receipt,
    roles: ['OWNER', 'MANAGER', 'CASHIER', 'ACCOUNTANT'],
  },
  {
    to: '/products',
    label: 'Products',
    icon: Package,
    roles: ['OWNER', 'MANAGER', 'INVENTORY_CLERK'],
  },
  {
    to: '/purchases',
    label: 'Purchases',
    icon: ClipboardCheck,
    roles: ['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'],
  },
  {
    to: '/inventory',
    label: 'Inventory',
    icon: Boxes,
    roles: ['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'],
  },
  {
    to: '/credit',
    label: 'Credit Ledger',
    icon: CreditCard,
    roles: ['OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER'],
  },
  {
    to: '/reports',
    label: 'Reports',
    icon: BarChart3,
    roles: ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  },
  {
    to: '/stores',
    label: 'Stores & Staff',
    icon: Building2,
    roles: ['OWNER', 'MANAGER'],
  },
  {
    to: '/notifications',
    label: 'Notifications',
    icon: Bell,
    roles: ['OWNER', 'MANAGER', 'CASHIER', 'INVENTORY_CLERK', 'ACCOUNTANT'],
  },
];

export function AppShell({ children }: { children: ReactNode }) {
  const {
    user,
    organisation,
    stores,
    activeStoreId,
    activeRole,
    isAuthenticated,
    setActiveStoreId,
    logout,
  } = useAuth();
  const { queuedCommands, conflictCommands, isOnline } = useSync();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const navigate = useNavigate();

  const isPlatformAdmin = activeRole === 'PLATFORM_ADMIN';

  useEffect(() => {
    if (!isAuthenticated || !isOnline || isPlatformAdmin) {
      setUnreadCount(0);
      return;
    }
    let cancelled = false;
    const fetchUnread = async () => {
      try {
        const res = await api.listNotifications(true);
        if (!cancelled) {
          setUnreadCount((res.data ?? []).length);
        }
      } catch {
        // Ignore transient badge poll error
      }
    };
    void fetchUnread();
    const timer = setInterval(() => void fetchUnread(), 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isAuthenticated, isOnline, isPlatformAdmin, activeStoreId]);

  const visibleNav = NAV_ITEMS.filter((item) => {
    if (!item.roles) return true;
    if (!activeRole) return false;
    return item.roles.includes(activeRole);
  });

  const handleLogout = async () => {
    const unsyncedCount = queuedCommands.length + conflictCommands.length;
    if (
      unsyncedCount > 0 &&
      typeof window !== 'undefined' &&
      !window.confirm(
        `You have ${unsyncedCount} unsynced offline command(s) in IndexedDB. They will remain preserved safely, but cached snapshots will be cleared. Continue sign out?`,
      )
    ) {
      return;
    }
    await logout();
    navigate('/login');
  };

  return (
    <div className="min-h-screen bg-[#020617] text-[#F8FAFC]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-[#EF4444] focus:px-4 focus:py-2 focus:text-sm focus:font-bold focus:text-black"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-30 border-b border-[#334155] bg-[#0F172A] no-print">
        <div className="mx-auto flex max-w-[1600px] items-center justify-between gap-2 px-2.5 py-2.5 sm:gap-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] text-[#F8FAFC] lg:hidden"
            >
              {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>

            <Link
              to={
                isPlatformAdmin
                  ? '/admin/organisations'
                  : activeRole === 'OWNER' || activeRole === 'MANAGER'
                    ? '/dashboard'
                    : '/pos'
              }
              className="flex min-w-0 items-center gap-2 sm:gap-2.5"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#EF4444] text-black">
                <Store className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <span className="font-heading text-sm font-bold tracking-tight sm:text-base">KiranaOS</span>
                {organisation ? (
                  <p className="hidden truncate text-[11px] leading-none text-[#94A3B8] sm:block">
                    {organisation.name}
                  </p>
                ) : isPlatformAdmin ? (
                  <p className="hidden truncate text-[11px] leading-none text-[#94A3B8] sm:block">
                    Platform Console
                  </p>
                ) : null}
              </div>
            </Link>

            {!isPlatformAdmin && stores.length > 0 && (
              <div className="hidden md:flex items-center gap-2 pl-2">
                <label htmlFor="store-switcher" className="sr-only">
                  Active Store
                </label>
                <select
                  id="store-switcher"
                  value={activeStoreId ?? ''}
                  onChange={(e) => setActiveStoreId(e.target.value)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#020617] px-3 py-1.5 text-xs font-semibold text-[#F8FAFC] focus:border-white focus:outline-none"
                >
                  {stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.code})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
            {!isPlatformAdmin && <SyncStatusControls />}

            {!isPlatformAdmin && (
              <Link
                to="/notifications"
                aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
                className="relative inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] text-[#F8FAFC] hover:bg-[#334155]"
              >
                <Bell className="h-4 w-4" />
                {unreadCount > 0 && (
                  <span className="absolute -right-1 -top-1 inline-flex min-w-5 items-center justify-center rounded-full bg-[#EF4444] px-1 py-0.5 text-[10px] font-bold leading-none text-black tabular-nums">
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </Link>
            )}

            <div className="hidden sm:flex flex-col items-end text-right leading-tight">
              <span className="text-xs font-semibold text-[#F8FAFC]">{user?.fullName}</span>
              <span className="text-[11px] text-[#94A3B8]">{activeRole ?? 'STAFF'}</span>
            </div>

            <button
              type="button"
              onClick={() => void handleLogout()}
              aria-label="Sign out"
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] md:px-3"
            >
              <LogOut className="h-4 w-4" />
              <span className="hidden md:inline">Sign out</span>
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto flex max-w-[1600px]">
        <aside
          className={`${
            mobileMenuOpen ? 'fixed inset-y-16 left-0 z-40 block w-64' : 'hidden'
          } shrink-0 border-r border-[#334155] bg-[#0E1223] p-3 lg:static lg:block lg:w-56 no-print`}
        >
          {!isPlatformAdmin && stores.length > 0 && (
            <div className="mb-3 md:hidden">
              <label htmlFor="store-switcher-mobile" className="block text-xs text-[#94A3B8] mb-1">
                Active Store
              </label>
              <select
                id="store-switcher-mobile"
                value={activeStoreId ?? ''}
                onChange={(e) => setActiveStoreId(e.target.value)}
                className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs font-semibold text-[#F8FAFC]"
              >
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <nav aria-label="Primary navigation" className="space-y-1">
            {visibleNav.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  onClick={() => setMobileMenuOpen(false)}
                  className={({ isActive }) =>
                    `flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 text-sm font-semibold transition-colors ${
                      isActive
                        ? 'bg-[#EF4444] text-black'
                        : 'text-[#94A3B8] hover:bg-[#1E293B] hover:text-[#F8FAFC]'
                    }`
                  }
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </NavLink>
              );
            })}
          </nav>
        </aside>

        <main id="main-content" className="min-w-0 flex-1 p-4 lg:p-6">
          {children}
        </main>
      </div>

      <ConflictDrawer />
    </div>
  );
}
