import type { Role } from '@kiranaos/contracts';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  api,
  refreshSessionToken,
  setAccessToken,
  type AuthSessionResponse,
} from './api.js';
import {
  clearSensitiveSnapshotsOnLogout,
  getSyncMetadata,
  listOfflineCommands,
} from './offline-db.js';
import type { AuthMembership, AuthOrganisation, AuthUser, StoreDto } from './types.js';

interface AuthContextValue {
  user: AuthUser | null;
  organisation: AuthOrganisation | null;
  memberships: AuthMembership[];
  stores: StoreDto[];
  activeStoreId: string | null;
  activeStore: StoreDto | null;
  activeRole: Role | 'PLATFORM_ADMIN' | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<AuthSessionResponse>;
  register: (body: {
    organisationName: string;
    organisationSlug?: string;
    storeName: string;
    storeCode: string;
    fullName: string;
    email: string;
    phone?: string;
    password: string;
    currency?: string;
    taxMode?: 'EXCLUSIVE' | 'INCLUSIVE';
    timezone?: string;
  }) => Promise<AuthSessionResponse>;
  logout: () => Promise<void>;
  setActiveStoreId: (storeId: string) => void;
  refreshStores: () => Promise<void>;
  refreshOrganisation: () => Promise<void>;
  hasRole: (...roles: Role[]) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function getDefaultRouteForRole(
  user: AuthUser | null,
  memberships: readonly AuthMembership[],
): string {
  if (!user) return '/login';
  if (user.isPlatformAdmin) return '/admin/organisations';
  const role = memberships[0]?.role;
  switch (role) {
    case 'CASHIER':
      return '/pos';
    case 'INVENTORY_CLERK':
      return '/inventory';
    case 'ACCOUNTANT':
      return '/reports';
    case 'OWNER':
    case 'MANAGER':
    default:
      return '/dashboard';
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [organisation, setOrganisation] = useState<AuthOrganisation | null>(null);
  const [memberships, setMemberships] = useState<AuthMembership[]>([]);
  const [stores, setStores] = useState<StoreDto[]>([]);
  const [activeStoreId, setActiveStoreIdState] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const loadStores = useCallback(async (nextMemberships: readonly AuthMembership[]) => {
    try {
      const res = await api.listStores();
      const rows = res.data ?? [];
      setStores(rows);
      setActiveStoreIdState((prev) => {
        if (prev && rows.some((s) => s.id === prev)) return prev;
        const scopedStoreId = nextMemberships.find((m) => m.storeId)?.storeId;
        if (scopedStoreId && rows.some((s) => s.id === scopedStoreId)) {
          return scopedStoreId;
        }
        return rows[0]?.id ?? null;
      });
    } catch {
      // Offline or unauthenticated
    }
  }, []);

  const applySession = useCallback(
    async (session: Omit<AuthSessionResponse, 'accessToken'> & { accessToken?: string }) => {
      if (session.accessToken) {
        setAccessToken(session.accessToken);
      }
      setUser(session.user);
      setOrganisation(session.organisation);
      setMemberships(session.memberships);
      await loadStores(session.memberships);
    },
    [loadStores],
  );

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const refreshed = await refreshSessionToken();
        if (active && refreshed) {
          await applySession(refreshed);
        }
      } finally {
        if (active) setIsLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [applySession]);

  const login = useCallback(
    async (email: string, password: string): Promise<AuthSessionResponse> => {
      let deviceId: string | undefined;
      try {
        const meta = await getSyncMetadata();
        deviceId = meta.deviceId;
      } catch {
        // IDB unavailable in restricted contexts
      }
      const res = await api.login({ email, password, deviceId });
      await applySession(res);
      return res;
    },
    [applySession],
  );

  const register = useCallback(
    async (body: {
      organisationName: string;
      organisationSlug?: string;
      storeName: string;
      storeCode: string;
      fullName: string;
      email: string;
      phone?: string;
      password: string;
      currency?: string;
      taxMode?: 'EXCLUSIVE' | 'INCLUSIVE';
      timezone?: string;
    }): Promise<AuthSessionResponse> => {
      const res = await api.register(body);
      await applySession(res);
      return res;
    },
    [applySession],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Ignore network errors on logout
    } finally {
      setAccessToken(null);
      setUser(null);
      setOrganisation(null);
      setMemberships([]);
      setStores([]);
      setActiveStoreIdState(null);
      const unsynced = await listOfflineCommands().catch(() => []);
      const pendingCount = unsynced.filter(
        (c) => c.status === 'LOCAL_QUEUED' || c.status === 'IN_FLIGHT' || c.status === 'CONFLICT',
      ).length;
      if (pendingCount > 0 && typeof console !== 'undefined') {
        console.warn(
          `[KiranaOS] Logging out with ${pendingCount} unsynced offline command(s) preserved safely in IndexedDB.`,
        );
      }
      await clearSensitiveSnapshotsOnLogout().catch(() => {});
    }
  }, []);

  const setActiveStoreId = useCallback((storeId: string) => {
    setActiveStoreIdState(storeId);
  }, []);

  const refreshStores = useCallback(async () => {
    await loadStores(memberships);
  }, [loadStores, memberships]);

  const refreshOrganisation = useCallback(async () => {
    try {
      const org = await api.getOrganisation();
      setOrganisation(org);
    } catch {
      // Ignore if offline or platform admin
    }
  }, []);

  const activeStore = useMemo(
    () => stores.find((s) => s.id === activeStoreId) ?? null,
    [stores, activeStoreId],
  );

  const activeRole = useMemo<Role | 'PLATFORM_ADMIN' | null>(() => {
    if (!user) return null;
    if (user.isPlatformAdmin && memberships.length === 0) return 'PLATFORM_ADMIN';
    if (activeStoreId) {
      const storeScoped = memberships.find((m) => m.storeId === activeStoreId);
      if (storeScoped) return storeScoped.role;
    }
    const orgWide = memberships.find((m) => m.storeId === null);
    return orgWide?.role ?? memberships[0]?.role ?? null;
  }, [user, memberships, activeStoreId]);

  const hasRole = useCallback(
    (...roles: Role[]): boolean => {
      if (!activeRole || activeRole === 'PLATFORM_ADMIN') return false;
      return roles.includes(activeRole);
    },
    [activeRole],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      organisation,
      memberships,
      stores,
      activeStoreId,
      activeStore,
      activeRole,
      isAuthenticated: Boolean(user),
      isLoading,
      login,
      register,
      logout,
      setActiveStoreId,
      refreshStores,
      refreshOrganisation,
      hasRole,
    }),
    [
      user,
      organisation,
      memberships,
      stores,
      activeStoreId,
      activeStore,
      activeRole,
      isLoading,
      login,
      register,
      logout,
      setActiveStoreId,
      refreshStores,
      refreshOrganisation,
      hasRole,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
