import { Store } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiClientError } from '../lib/api.js';
import { getDefaultRouteForRole, useAuth } from '../lib/auth.js';

export default function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [organisationName, setOrganisationName] = useState('');
  const [storeName, setStoreName] = useState('Main Store');
  const [storeCode, setStoreCode] = useState('MAIN');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [taxMode, setTaxMode] = useState<'INCLUSIVE' | 'EXCLUSIVE'>('INCLUSIVE');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (password.length < 10) {
      setErrorMsg('Password must be at least 10 characters.');
      return;
    }
    setSubmitting(true);
    try {
      const session = await register({
        organisationName: organisationName.trim(),
        storeName: storeName.trim(),
        storeCode: storeCode.trim(),
        fullName: fullName.trim(),
        email: email.trim(),
        phone: phone.trim() || undefined,
        password,
        currency: 'INR',
        taxMode,
        timezone: 'Asia/Kolkata',
      });
      navigate(getDefaultRouteForRole(session.user, session.memberships), { replace: true });
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to register shop.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#020617] text-[#F8FAFC] flex items-center justify-center p-6">
      <div className="w-full max-w-lg rounded-xl border border-[#334155] bg-[#0E1223] p-6 space-y-5 shadow-2xl">
        <div className="flex items-center justify-between">
          <Link to="/" className="inline-flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#EF4444] text-black">
              <Store className="h-5 w-5" />
            </div>
            <div>
              <h1 className="font-heading text-xl font-bold">Create Shop Account</h1>
              <p className="text-xs text-[#94A3B8]">Provision your KiranaOS organisation &amp; first store</p>
            </div>
          </Link>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="reg-org" className="block text-xs font-semibold text-[#94A3B8]">
                Shop / Organisation Name
              </label>
              <input
                id="reg-org"
                type="text"
                required
                minLength={2}
                value={organisationName}
                onChange={(e) => setOrganisationName(e.target.value)}
                placeholder="Lakshmi Kirana Mart"
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>
            <div>
              <label htmlFor="reg-tax" className="block text-xs font-semibold text-[#94A3B8]">
                GST / Tax Mode
              </label>
              <select
                id="reg-tax"
                value={taxMode}
                onChange={(e) => setTaxMode(e.target.value as 'INCLUSIVE' | 'EXCLUSIVE')}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              >
                <option value="INCLUSIVE">MRP Inclusive</option>
                <option value="EXCLUSIVE">Tax Exclusive</option>
              </select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="reg-store-name" className="block text-xs font-semibold text-[#94A3B8]">
                Primary Store Name
              </label>
              <input
                id="reg-store-name"
                type="text"
                required
                value={storeName}
                onChange={(e) => setStoreName(e.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>
            <div>
              <label htmlFor="reg-store-code" className="block text-xs font-semibold text-[#94A3B8]">
                Store Code
              </label>
              <input
                id="reg-store-code"
                type="text"
                required
                value={storeCode}
                onChange={(e) => setStoreCode(e.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="reg-name" className="block text-xs font-semibold text-[#94A3B8]">
                Owner Full Name
              </label>
              <input
                id="reg-name"
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Lakshmi Devi"
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>
            <div>
              <label htmlFor="reg-phone" className="block text-xs font-semibold text-[#94A3B8]">
                Phone (optional)
              </label>
              <input
                id="reg-phone"
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+919876543210"
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="reg-email" className="block text-xs font-semibold text-[#94A3B8]">
              Owner Email
            </label>
            <input
              id="reg-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="owner@myshop.in"
              className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
            />
          </div>

          <div>
            <label htmlFor="reg-pass" className="block text-xs font-semibold text-[#94A3B8]">
              Password (min 10 characters)
            </label>
            <input
              id="reg-pass"
              type="password"
              required
              minLength={10}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Create strong password"
              className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
            />
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/15 px-3 py-2 text-xs font-semibold text-red-200"
            >
              {errorMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="min-h-12 w-full rounded-lg bg-[#EF4444] px-4 py-3 text-sm font-bold text-black hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? 'Creating Shop…' : 'Create Shop & Sign In'}
          </button>

          <p className="text-center text-xs text-[#94A3B8]">
            Already registered?{' '}
            <Link to="/login" className="font-semibold text-[#F8FAFC] underline">
              Sign in
            </Link>
          </p>
        </form>
      </div>
    </div>
  );
}
