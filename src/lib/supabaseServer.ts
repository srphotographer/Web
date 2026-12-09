import { createClient, SupabaseClient } from '@supabase/supabase-js';

/**
 * Checks whether required Supabase environment variables are present.
 */
export function getSupabaseEnv() {
  const url = process.env.SUPABASE_URL?.trim() || '';
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim() || '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';

  return {
    url,
    anonKey,
    serviceRoleKey,
    isConfigured: Boolean(url && anonKey && serviceRoleKey)
  };
}

let cachedAdminClient: SupabaseClient | null = null;
let cachedAuthClient: SupabaseClient | null = null;

/**
 * Server-side Supabase Admin client (uses Service Role Key for DB & Storage operations
 * after verifying the user's Supabase JWT in Express middleware).
 */
export function getSupabaseAdmin(): SupabaseClient {
  const { url, serviceRoleKey } = getSupabaseEnv();
  if (!url || !serviceRoleKey) {
    throw new Error(
      'Supabase is not configured. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in .env.local.'
    );
  }
  if (!cachedAdminClient) {
    cachedAdminClient = createClient(url, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });
  }
  return cachedAdminClient;
}

/**
 * Server-side Supabase Auth client (uses Anon Key for signInWithPassword / refreshSession).
 */
export function getSupabaseAuthClient(): SupabaseClient {
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) {
    throw new Error(
      'Supabase Auth is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY in .env.local.'
    );
  }
  if (!cachedAuthClient) {
    cachedAuthClient = createClient(url, anonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });
  }
  return cachedAuthClient;
}
