import { ChevronDown, ChevronRight, Lock, ShieldCheck, Store } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiClientError } from '../lib/api.js';
import { getDefaultRouteForRole, useAuth } from '../lib/auth.js';

const DEV_DEMO_ACCOUNTS = [
  { role: 'OWNER', email: 'owner@lakshmi.example', name: 'Lakshmi Owner' },
  { role: 'MANAGER', email: 'manager@lakshmi.example', name: 'Arjun Manager' },
  { role: 'CASHIER', email: 'cashier@lakshmi.example', name: 'Priya Cashier' },
  { role: 'INVENTORY_CLERK', email: 'clerk@lakshmi.example', name: 'Vikram Clerk' },
  { role: 'ACCOUNTANT', email: 'accountant@lakshmi.example', name: 'Meera Accountant' },
  { role: 'PLATFORM_ADMIN', email: 'platform@kiranaos.example', name: 'Platform Admin' },
] as const;

const DEV_DEMO_PASSWORD = 'KiranaDev123!';

export default function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [demoOpen, setDemoOpen] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!email.trim() || !password) {
      setErrorMsg('Enter both email and password.');
      return;
    }

    setSubmitting(true);
    try {
      const session = await login(email.trim(), password);
      navigate(getDefaultRouteForRole(session.user, session.memberships), { replace: true });
    } catch (err) {
      if (err instanceof ApiClientError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg('Unable to reach server. Check your network connection.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const fillDemo = (demoEmail: string) => {
    setEmail(demoEmail);
    setPassword(DEV_DEMO_PASSWORD);
    setErrorMsg(null);
  };

  return (
    <div className="min-h-screen bg-[#020617] text-[#F8FAFC] flex flex-col lg:flex-row">
      {/* Left Operational Trust Panel */}
      <div className="flex flex-col justify-between border-b border-[#334155] bg-[#0E1223] p-6 lg:w-1/2 lg:border-b-0 lg:border-r lg:p-12">
        <div>
          <Link to="/" className="inline-flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#EF4444] text-black">
              <Store className="h-5 w-5" />
            </div>
            <span className="font-heading text-xl font-bold tracking-tight">KiranaOS</span>
          </Link>

          <h1 className="mt-10 font-heading text-3xl font-bold leading-tight sm:text-4xl">
            Counter &amp; Warehouse Access
          </h1>
          <p className="mt-3 max-w-md text-sm leading-relaxed text-[#94A3B8]">
            Store-scoped RBAC with in-memory JWT sessions and HttpOnly refresh cookie rotation.
            Passwords and tokens are never written to IndexedDB or browser storage.
          </p>
        </div>

        <div className="mt-8 grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-[#334155] bg-[#020617] p-4">
            <ShieldCheck className="h-5 w-5 text-[#EF4444]" />
            <p className="mt-2 text-sm font-semibold">Tenant &amp; Store Isolation</p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Cashiers and clerks access only their assigned store branches.
            </p>
          </div>
          <div className="rounded-lg border border-[#334155] bg-[#020617] p-4">
            <Lock className="h-5 w-5 text-[#EF4444]" />
            <p className="mt-2 text-sm font-semibold">Conflict-Safe Offline Queue</p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Disconnected sales queue with monotonic device IDs and zero silent overwrites.
            </p>
          </div>
        </div>
      </div>

      {/* Right Auth Form */}
      <div className="flex flex-1 items-center justify-center p-6 lg:p-12">
        <div className="w-full max-w-md space-y-6">
          <div>
            <h2 className="font-heading text-2xl font-bold">Sign in</h2>
            <p className="mt-1 text-sm text-[#94A3B8]">
              Use your staff email and password to open your counter.
            </p>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4" noValidate>
            <div>
              <label htmlFor="login-email" className="block text-sm font-semibold text-[#F8FAFC]">
                Email address
              </label>
              <input
                id="login-email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="cashier@lakshmi.example"
                className="mt-1.5 min-h-12 w-full rounded-lg border border-[#334155] bg-[#0E1223] px-3.5 py-2.5 text-base text-[#F8FAFC] placeholder:text-[#64748B] focus:border-white focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="login-password"
                className="block text-sm font-semibold text-[#F8FAFC]"
              >
                Password
              </label>
              <input
                id="login-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                className="mt-1.5 min-h-12 w-full rounded-lg border border-[#334155] bg-[#0E1223] px-3.5 py-2.5 text-base text-[#F8FAFC] placeholder:text-[#64748B] focus:border-white focus:outline-none"
              />
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/15 px-3.5 py-2.5 text-sm font-semibold text-red-200"
              >
                {errorMsg}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="min-h-12 w-full rounded-lg bg-[#EF4444] px-4 py-3 text-base font-bold text-black transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {submitting ? 'Signing in…' : 'Sign In'}
            </button>

            <div className="flex items-center justify-between pt-1 text-xs text-[#94A3B8]">
              <Link to="/register" className="font-semibold text-[#F8FAFC] underline">
                Create Shop Account
              </Link>
              <Link to="/accept-invite" className="font-semibold text-[#94A3B8] hover:text-[#F8FAFC] underline">
                Accept Staff Invite
              </Link>
            </div>
          </form>

          {import.meta.env.DEV && (
            <div className="rounded-xl border border-[#334155] bg-[#0E1223]">
              <button
                type="button"
                aria-expanded={demoOpen}
                onClick={() => setDemoOpen((v) => !v)}
                className="flex min-h-11 w-full items-center justify-between px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-[#94A3B8] hover:text-[#F8FAFC]"
              >
                <span>Local Demo Accounts (Dev Seed)</span>
                {demoOpen ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </button>

              {demoOpen && (
                <div className="border-t border-[#334155] p-3 space-y-2">
                  <p className="text-[11px] text-[#94A3B8]">
                    Shared dev password:{' '}
                    <code className="rounded bg-[#020617] px-1.5 py-0.5 text-[#F8FAFC]">
                      {DEV_DEMO_PASSWORD}
                    </code>
                  </p>
                  <div className="grid gap-1.5">
                    {DEV_DEMO_ACCOUNTS.map((acc) => (
                      <button
                        key={acc.email}
                        type="button"
                        onClick={() => fillDemo(acc.email)}
                        className="flex min-h-11 items-center justify-between rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-left text-xs transition-colors hover:border-[#EF4444]"
                      >
                        <div>
                          <p className="font-semibold text-[#F8FAFC]">{acc.name}</p>
                          <p className="font-mono text-[11px] text-[#94A3B8]">{acc.email}</p>
                        </div>
                        <span className="rounded bg-[#1E293B] px-2 py-0.5 text-[10px] font-bold text-[#F8FAFC]">
                          {acc.role}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
