import { CheckCircle2, KeyRound, ShieldCheck, Store } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiClientError } from '../lib/api.js';

export default function AcceptInvitePage() {
  const [searchParams] = useSearchParams();
  const [inviteToken, setInviteToken] = useState(() => searchParams.get('token') ?? '');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (inviteToken.trim().length < 32) {
      setErrorMsg('Enter a valid invitation token (at least 32 characters).');
      return;
    }
    if (password && password.length < 10) {
      setErrorMsg('Password must be at least 10 characters.');
      return;
    }

    setSubmitting(true);
    try {
      await api.acceptInvite({
        inviteToken: inviteToken.trim(),
        ...(fullName.trim() ? { fullName: fullName.trim() } : {}),
        ...(password ? { password } : {}),
      });
      setAccepted(true);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.message : 'Unable to accept staff invitation.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#020617] text-[#F8FAFC] flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-6 space-y-5 shadow-2xl">
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#EF4444] text-black">
            <Store className="h-5 w-5" />
          </div>
          <div>
            <h1 className="font-heading text-xl font-bold">Accept Staff Invitation</h1>
            <p className="text-xs text-[#94A3B8]">Activate your store-scoped KiranaOS account</p>
          </div>
        </div>

        {accepted ? (
          <div className="space-y-4 rounded-lg border border-emerald-500/50 bg-emerald-950/40 p-4 text-sm">
            <div className="flex items-center gap-2 font-bold text-emerald-300">
              <CheckCircle2 className="h-5 w-5" />
              <span>Invitation Accepted</span>
            </div>
            <p className="text-xs text-[#94A3B8]">
              Your membership is now active. Sign in with your email and password to open your store workspace.
            </p>
            <Link
              to="/login"
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#EF4444] px-4 py-2.5 text-sm font-bold text-black hover:opacity-90"
            >
              Go to Sign In
            </Link>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            <div>
              <label htmlFor="inv-token" className="block text-xs font-semibold text-[#94A3B8]">
                Invitation Token
              </label>
              <div className="relative mt-1">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#94A3B8]" />
                <input
                  id="inv-token"
                  type="text"
                  required
                  value={inviteToken}
                  onChange={(e) => setInviteToken(e.target.value)}
                  placeholder="Paste invite token from owner"
                  className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] pl-9 pr-3 py-2 font-mono text-xs text-[#F8FAFC]"
                />
              </div>
            </div>

            <div>
              <label htmlFor="inv-fullname" className="block text-xs font-semibold text-[#94A3B8]">
                Full Name (optional for new user)
              </label>
              <input
                id="inv-fullname"
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Your display name"
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>

            <div>
              <label htmlFor="inv-pass" className="block text-xs font-semibold text-[#94A3B8]">
                Set Password (min 10 chars; leave blank if already active)
              </label>
              <input
                id="inv-pass"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 10 characters"
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>

            {errorMsg && (
              <p role="alert" className="rounded-lg border border-[#EF4444]/60 bg-[#EF4444]/15 px-3 py-2 text-xs font-semibold text-red-200">
                {errorMsg}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-[#EF4444] px-4 py-2.5 text-sm font-bold text-black hover:opacity-90 disabled:opacity-50"
            >
              <ShieldCheck className="h-4 w-4" />
              {submitting ? 'Activating…' : 'Activate Account'}
            </button>

            <div className="pt-1 text-center text-xs text-[#94A3B8]">
              Already activated?{' '}
              <Link to="/login" className="font-semibold text-[#F8FAFC] underline">
                Sign in
              </Link>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
