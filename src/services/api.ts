import { Quotation, StudioProfile } from '../types';

const SESSION_STORAGE_KEY = 'sr_supabase_session';

export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  expiresAt?: number;
  user: {
    id: string;
    email: string;
  };
}

export interface HealthStatus {
  ok: boolean;
  supabaseConfigured: boolean;
  databaseConnected: boolean;
  message?: string;
}

export interface AuthStatus {
  supabaseConfigured: boolean;
  hasUsers: boolean;
  error?: string;
}

export interface PublicBranding {
  businessName: string;
  tagline: string;
  logoDataUrl?: string;
}

export function getStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.accessToken && parsed?.user?.email) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredSession(session: StoredSession): void {
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearStoredSession(): void {
  localStorage.removeItem(SESSION_STORAGE_KEY);
  localStorage.removeItem('sr_admin_auth');
}

export function getAccessToken(): string | null {
  return getStoredSession()?.accessToken || null;
}

let onUnauthorizedCallback: (() => void) | null = null;
export function setOnUnauthorized(cb: (() => void) | null) {
  onUnauthorizedCallback = cb;
}

async function tryRefreshSession(): Promise<string | null> {
  const session = getStoredSession();
  if (!session?.refreshToken) return null;

  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: session.refreshToken })
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.success && data?.accessToken) {
      saveStoredSession({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        user: data.user
      });
      return data.accessToken;
    }
    return null;
  } catch {
    return null;
  }
}

async function authFetch(url: string, init: RequestInit = {}, retryOn401 = true): Promise<Response> {
  const token = getAccessToken();
  const headers = new Headers(init.headers || {});
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(url, { ...init, headers });

  if (res.status === 401 && retryOn401) {
    const newToken = await tryRefreshSession();
    if (newToken) {
      headers.set('Authorization', `Bearer ${newToken}`);
      return await fetch(url, { ...init, headers });
    }
    clearStoredSession();
    if (onUnauthorizedCallback) {
      onUnauthorizedCallback();
    }
  }

  return res;
}

async function parseJsonSafe<T>(res: Response, fallbackMessage: string): Promise<T> {
  const raw = await res.text();
  if (!raw) {
    throw new Error(`${fallbackMessage} (HTTP ${res.status})`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    const snippet = raw.replace(/\s+/g, ' ').trim().slice(0, 140);
    throw new Error(`Server returned non-JSON response (HTTP ${res.status}): ${snippet || fallbackMessage}`);
  }
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const raw = await res.text();
    if (!raw) return `${fallback} (HTTP ${res.status})`;
    const body = JSON.parse(raw);
    return body?.error || body?.message || fallback;
  } catch {
    return `${fallback} (HTTP ${res.status})`;
  }
}

export const api = {
  // System & Public Branding
  async getHealth(): Promise<HealthStatus> {
    const res = await fetch('/api/health');
    return await parseJsonSafe<HealthStatus>(res, 'Health check failed');
  },

  async getBranding(): Promise<PublicBranding> {
    const res = await fetch('/api/branding');
    if (!res.ok) {
      return { businessName: '', tagline: '', logoDataUrl: undefined };
    }
    try {
      return await parseJsonSafe<PublicBranding>(res, 'Failed to load branding');
    } catch {
      return { businessName: '', tagline: '', logoDataUrl: undefined };
    }
  },

  async getAuthStatus(): Promise<AuthStatus> {
    const res = await fetch('/api/auth/status');
    return await parseJsonSafe<AuthStatus>(res, 'Auth status check failed');
  },

  // Quotations (Real Supabase PostgreSQL)
  async getQuotations(): Promise<Quotation[]> {
    const res = await authFetch('/api/quotations');
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to fetch quotations from Supabase'));
    }
    return await res.json();
  },

  async createQuotation(quotation: Partial<Quotation>): Promise<Quotation> {
    const res = await authFetch('/api/quotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(quotation)
    });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to create quotation in Supabase'));
    }
    return await res.json();
  },

  async updateQuotation(id: string, updates: Partial<Quotation>): Promise<Quotation> {
    const res = await authFetch(`/api/quotations/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates)
    });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to update quotation in Supabase'));
    }
    return await res.json();
  },

  async duplicateQuotation(id: string): Promise<Quotation> {
    const res = await authFetch(`/api/quotations/${encodeURIComponent(id)}/duplicate`, {
      method: 'POST'
    });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to duplicate quotation in Supabase'));
    }
    return await res.json();
  },

  async deleteQuotation(id: string): Promise<boolean> {
    const res = await authFetch(`/api/quotations/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to delete quotation from Supabase'));
    }
    return true;
  },

  // Studio Settings (Real Supabase PostgreSQL + Storage)
  async getSettings(): Promise<StudioProfile> {
    const res = await authFetch('/api/settings');
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to fetch studio settings from Supabase'));
    }
    return await res.json();
  },

  async updateSettings(settings: Partial<StudioProfile>): Promise<StudioProfile> {
    const res = await authFetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, 'Failed to update studio settings in Supabase'));
    }
    return await res.json();
  },

  // Supabase Auth
  async setupFirstAdmin(
    email: string,
    password: string
  ): Promise<{ success: boolean; message?: string; user?: { id: string; email: string } }> {
    const res = await fetch('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await parseJsonSafe<{
      success: boolean;
      message?: string;
      user?: { id: string; email: string };
      accessToken?: string;
      refreshToken?: string;
      expiresAt?: number;
    }>(res, 'Admin setup failed');
    if (res.ok && data.success && data.accessToken && data.user) {
      saveStoredSession({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken || '',
        expiresAt: data.expiresAt,
        user: data.user
      });
    }
    return data;
  },

  async login(
    email: string,
    password: string
  ): Promise<{ success: boolean; message?: string; user?: { id: string; email: string } }> {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await parseJsonSafe<{
      success: boolean;
      message?: string;
      user?: { id: string; email: string };
      accessToken?: string;
      refreshToken?: string;
      expiresAt?: number;
    }>(res, 'Sign in failed');
    if (res.ok && data.success && data.accessToken && data.user) {
      saveStoredSession({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken || '',
        expiresAt: data.expiresAt,
        user: data.user
      });
    }
    return data;
  },

  logout(): void {
    clearStoredSession();
  },

  async changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string }> {
    const res = await authFetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword })
    });
    return await parseJsonSafe<{ success: boolean; message: string }>(res, 'Failed to update password');
  }
};
