import React, { useState, useEffect } from 'react';
import { Lock, Mail, Eye, EyeOff, ShieldCheck, AlertCircle, Database, UserPlus } from 'lucide-react';
import { BrandLogo } from './BrandLogo';
import { api, AuthStatus, HealthStatus } from '../services/api';

interface AdminLoginProps {
  onLoginSuccess: (email: string) => void;
  logoUrl?: string;
  businessName?: string;
  tagline?: string;
}

export const AdminLogin: React.FC<AdminLoginProps> = ({
  onLoginSuccess,
  logoUrl,
  businessName,
  tagline
}) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [isCheckingStatus, setIsCheckingStatus] = useState(true);

  const checkBackendStatus = async () => {
    setIsCheckingStatus(true);
    try {
      const [h, a] = await Promise.all([api.getHealth(), api.getAuthStatus()]);
      setHealth(h);
      setAuthStatus(a);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to reach backend server.');
    } finally {
      setIsCheckingStatus(false);
    }
  };

  useEffect(() => {
    checkBackendStatus();
  }, []);

  const isSetupMode = Boolean(
    health?.supabaseConfigured && health?.databaseConnected && authStatus && !authStatus.hasUsers
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage('');

    if (isSetupMode && password !== confirmPassword) {
      setErrorMessage('Password and confirmation do not match.');
      return;
    }

    setIsLoading(true);
    try {
      const data = isSetupMode
        ? await api.setupFirstAdmin(email.trim(), password)
        : await api.login(email.trim(), password);

      if (data.success && data.user?.email) {
        onLoginSuccess(data.user.email);
      } else {
        setErrorMessage(data.message || 'Authentication failed.');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to connect to authentication service.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-stone-100 p-4 relative overflow-hidden">
      <div className="absolute -top-32 -right-32 w-96 h-96 rounded-full bg-amber-100/50 blur-3xl pointer-events-none" />
      <div className="absolute -bottom-32 -left-32 w-96 h-96 rounded-full bg-amber-50/80 blur-3xl pointer-events-none" />

      <div className="w-full max-w-md bg-white border border-stone-200/90 rounded-2xl shadow-xl shadow-stone-200/50 p-8 relative z-10">
        <div className="absolute top-0 left-8 right-8 h-1 bg-gradient-to-r from-amber-200 via-amber-400 to-amber-600 rounded-t-full" />

        <div className="flex flex-col items-center text-center mb-6 pt-2">
          <BrandLogo
            logoUrl={logoUrl}
            businessName={businessName}
            tagline={tagline}
            size="lg"
            className="mb-4"
          />
          <h1 className="text-xl font-bold text-stone-900 tracking-tight">
            {isSetupMode ? 'Initialize Admin Account' : 'Admin Portal Access'}
          </h1>
          <p className="text-xs text-stone-500 mt-1 max-w-xs">
            {isSetupMode
              ? 'Create the first Supabase Auth administrator to unlock your studio portal.'
              : 'Sign in with your Supabase administrator account to manage quotations and settings.'}
          </p>
        </div>

        {/* Supabase Setup / Health Warning */}
        {!isCheckingStatus && health && (!health.supabaseConfigured || !health.databaseConnected) && (
          <div className="mb-6 p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 space-y-2">
            <div className="flex items-center gap-2 font-bold">
              <Database className="w-4 h-4 text-amber-700 shrink-0" />
              <span>Supabase Setup Required</span>
            </div>
            <p className="text-[11px] leading-relaxed text-amber-900">
              {health.message ||
                'Configure SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in .env.local and run supabase/schema.sql in your Supabase SQL Editor.'}
            </p>
            <button
              type="button"
              onClick={checkBackendStatus}
              className="text-[11px] font-semibold underline text-amber-800 hover:text-amber-950 cursor-pointer"
            >
              Re-check Supabase Connection
            </button>
          </div>
        )}

        {errorMessage && (
          <div className="mb-6 p-3 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2.5 text-xs text-red-700">
            <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
            <span>{errorMessage}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-stone-600 mb-1.5">
              Admin Email
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@yourdomain.com"
                required
                autoComplete="email"
                className="w-full pl-9 pr-3 py-2.5 bg-stone-50 border border-stone-200 rounded-lg text-sm text-stone-900 placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-all"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-stone-600 mb-1.5">
              Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isSetupMode ? 'Minimum 6 characters' : 'Enter password'}
                required
                minLength={isSetupMode ? 6 : undefined}
                autoComplete={isSetupMode ? 'new-password' : 'current-password'}
                className="w-full pl-9 pr-10 py-2.5 bg-stone-50 border border-stone-200 rounded-lg text-sm text-stone-900 placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-600 p-1"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {isSetupMode && (
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-stone-600 mb-1.5">
                Confirm Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  required
                  minLength={6}
                  autoComplete="new-password"
                  className="w-full pl-9 pr-3 py-2.5 bg-stone-50 border border-stone-200 rounded-lg text-sm text-stone-900 placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 transition-all"
                />
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={isLoading || isCheckingStatus || !health?.supabaseConfigured || !health?.databaseConnected}
            className="w-full mt-2 py-3 px-4 bg-gradient-to-r from-amber-600 via-amber-500 to-amber-600 text-white font-semibold text-sm rounded-lg shadow-md shadow-amber-500/20 hover:from-amber-700 hover:to-amber-700 active:scale-[0.99] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
          >
            {isLoading ? (
              <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : isSetupMode ? (
              <>
                <UserPlus className="w-4 h-4" />
                <span>Create Admin & Enter Portal</span>
              </>
            ) : (
              <>
                <ShieldCheck className="w-4 h-4" />
                <span>Sign In to Admin Dashboard</span>
              </>
            )}
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-stone-100 text-center">
          <p className="text-[11px] text-stone-500">
            Authenticated via Supabase Auth · PostgreSQL Persistence
          </p>
        </div>
      </div>
    </div>
  );
};
