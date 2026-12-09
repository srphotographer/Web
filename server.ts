import dotenv from 'dotenv';
import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { EMPTY_STUDIO_PROFILE } from './src/constants.ts';
import { getSupabaseAdmin, getSupabaseAuthClient, getSupabaseEnv } from './src/lib/supabaseServer.ts';
import { PhotographyService, Quotation, StudioProfile } from './src/types.ts';
import {
  calculateQuotationFinancials,
  derivePaymentStatus,
  VALID_BOOKING_STATUSES,
  VALID_DISCOUNT_TYPES,
  VALID_PAYMENT_STATUSES
} from './src/utils/quotationCalculations.ts';

dotenv.config({ path: '.env.local' });
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProd = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;
const ASSETS_BUCKET = 'studio-assets';
const DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_EXPORT_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/svg+xml'
]);
const ALLOWED_EXPORT_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png']);

const DOWNLOADS_DIR = path.resolve(__dirname, 'private_downloads');
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

function cleanupExpiredDownloads(maxAgeMs = DOWNLOAD_TTL_MS): number {
  let removed = 0;
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(DOWNLOADS_DIR)) {
      const target = path.join(DOWNLOADS_DIR, entry);
      try {
        const stat = fs.statSync(target);
        if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
          fs.unlinkSync(target);
          removed += 1;
        }
      } catch {
        // Ignore transient file access errors during cleanup
      }
    }
  } catch (err) {
    console.warn('[Studio Server] Temp download cleanup error:', err);
  }
  return removed;
}

function getAllowedOrigins(): Set<string> {
  const origins = new Set<string>();
  const rawAppUrl = process.env.APP_URL?.trim();
  if (rawAppUrl && rawAppUrl !== 'MY_APP_URL') {
    for (const part of rawAppUrl.split(',')) {
      const normalized = part.trim().replace(/\/+$/, '');
      if (normalized) origins.add(normalized);
    }
  }
  if (!isProd) {
    origins.add(`http://localhost:${PORT}`);
    origins.add(`http://127.0.0.1:${PORT}`);
  }
  return origins;
}

function createAuthRateLimiter(maxRequests = 15, windowMs = 15 * 60 * 1000) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const entry = hits.get(ip);

    if (!entry || now > entry.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message: 'Too many authentication attempts. Please try again later.'
      });
    }

    entry.count += 1;
    return next();
  };
}

interface AuthenticatedRequest extends Request {
  authUser?: {
    id: string;
    email: string;
  };
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const env = getSupabaseEnv();
    if (!env.isConfigured) {
      return res.status(503).json({
        error: 'Supabase is not configured. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in .env.local.'
      });
    }

    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }

    req.authUser = {
      id: data.user.id,
      email: data.user.email || ''
    };
    next();
  } catch (err: any) {
    console.error('Auth verification error:', err);
    return res.status(500).json({ error: err?.message || 'Authentication check failed' });
  }
}

async function uploadDataUrlAssetIfNeeded(
  dataUrl: string | undefined,
  assetPrefix: 'logo' | 'signature'
): Promise<string | undefined> {
  if (dataUrl === undefined) return undefined;
  if (!dataUrl || !dataUrl.startsWith('data:image/')) {
    return dataUrl;
  }

  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    throw new Error(`Invalid image data URL for ${assetPrefix}`);
  }

  const mimeType = match[1].toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(`Unsupported image type for ${assetPrefix}. Allowed: PNG, JPEG, WebP, SVG.`);
  }

  const base64Body = match[2];
  const extRaw = mimeType === 'image/svg+xml' ? 'svg' : mimeType.split('/')[1] || 'png';
  const ext = extRaw.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'png';
  const fileName = `${assetPrefix}-${Date.now()}.${ext}`;
  const buffer = Buffer.from(base64Body, 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_ASSET_BYTES) {
    throw new Error(`${assetPrefix} image must be between 1 byte and 5 MB.`);
  }

  const supabase = getSupabaseAdmin();

  // Ensure bucket exists (no-op if already created by schema.sql)
  const { data: buckets } = await supabase.storage.listBuckets();
  if (!buckets?.some((b) => b.id === ASSETS_BUCKET)) {
    await supabase.storage.createBucket(ASSETS_BUCKET, { public: true });
  }

  const { error: uploadError } = await supabase.storage
    .from(ASSETS_BUCKET)
    .upload(fileName, buffer, {
      contentType: mimeType,
      upsert: true
    });

  if (uploadError) {
    throw new Error(`Failed to upload ${assetPrefix} to Supabase Storage: ${uploadError.message}`);
  }

  const { data: publicUrlData } = supabase.storage.from(ASSETS_BUCKET).getPublicUrl(fileName);
  return publicUrlData.publicUrl;
}

function mapQuotationRow(row: any, serviceRows: any[]): Quotation {
  const orderedServices = [...serviceRows]
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .map((s) => ({
      id: s.service_id,
      name: s.name,
      price: Number(s.price) || 0
    }));

  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    customer: {
      name: row.customer_name || '',
      mobile: row.customer_mobile || '',
      whatsapp: row.customer_whatsapp || '',
      email: row.customer_email || '',
      eventDate: row.event_date || '',
      eventLocation: row.event_location || '',
      eventType: row.event_type || 'Wedding Ceremony'
    },
    services: orderedServices,
    financials: {
      subtotal: Number(row.subtotal) || 0,
      discountType: row.discount_type === 'percentage' ? 'percentage' : 'rupees',
      discountValue: Number(row.discount_value) || 0,
      discountAmount: Number(row.discount_amount) || 0,
      finalTotal: Number(row.final_total) || 0,
      advancePaid: Number(row.advance_paid) || 0,
      remainingBalance: Number(row.remaining_balance) || 0
    },
    status: row.status || 'Quotation',
    paymentStatus: row.payment_status || 'Advance Pending',
    notes: row.notes || ''
  };
}

async function fetchStudioProfile(): Promise<StudioProfile> {
  const supabase = getSupabaseAdmin();

  const [settingsRes, servicesRes] = await Promise.all([
    supabase.from('studio_settings').select('*').eq('id', 'default').maybeSingle(),
    supabase
      .from('studio_services')
      .select('*')
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true })
  ]);

  if (settingsRes.error) {
    throw new Error(`Failed to read studio_settings: ${settingsRes.error.message}`);
  }
  if (servicesRes.error) {
    throw new Error(`Failed to read studio_services: ${servicesRes.error.message}`);
  }

  const row = settingsRes.data;
  const defaultServices: PhotographyService[] = (servicesRes.data || []).map((s: any) => ({
    id: s.id,
    name: s.name,
    price: Number(s.price) || 0,
    isCustom: Boolean(s.is_custom)
  }));

  if (!row) {
    return {
      ...EMPTY_STUDIO_PROFILE,
      defaultServices
    };
  }

  return {
    businessName: row.business_name || '',
    tagline: row.tagline || '',
    phone: row.phone || '',
    whatsapp: row.whatsapp || '',
    email: row.email || '',
    website: row.website || '',
    address: row.address || '',
    gstin: row.gstin || '',
    bankDetails:
      row.bank_details && Object.keys(row.bank_details).length > 0 ? row.bank_details : undefined,
    termsAndConditions: Array.isArray(row.terms_and_conditions) ? row.terms_and_conditions : [],
    logoDataUrl: row.logo_url || undefined,
    signatureDataUrl: row.signature_url || undefined,
    defaultServices
  };
}

function parseNonNegativeFinite(value: unknown, fieldName: string): number {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || num < 0) {
    throw new HttpValidationError(`${fieldName} must be a non-negative finite number.`);
  }
  return num;
}

class HttpValidationError extends Error {
  statusCode = 400;
}

function validateServiceList(
  rawServices: unknown,
  requireAtLeastOne: boolean
): { id: string; name: string; price: number; isCustom?: boolean }[] {
  if (!Array.isArray(rawServices)) {
    throw new HttpValidationError('services must be an array.');
  }
  if (requireAtLeastOne && rawServices.length === 0) {
    throw new HttpValidationError('At least one service must be included in the quotation.');
  }

  return rawServices.map((item: any, idx: number) => {
    const name = String(item?.name || '').trim();
    if (!name || name.length > 200) {
      throw new HttpValidationError(`Service #${idx + 1} must have a valid name (1-200 chars).`);
    }
    const price = parseNonNegativeFinite(item?.price ?? 0, `Service "${name}" price`);
    return {
      id: String(item?.id || `srv-${Date.now()}-${idx}`),
      name,
      price,
      isCustom: Boolean(item?.isCustom)
    };
  });
}

function validateBookingStatus(value: unknown, fallback: any) {
  if (value === undefined) return fallback;
  if (!VALID_BOOKING_STATUSES.includes(value as any)) {
    throw new HttpValidationError(
      `Invalid status. Expected one of: ${VALID_BOOKING_STATUSES.join(', ')}.`
    );
  }
  return value;
}

function validateDiscountType(value: unknown, fallback: 'rupees' | 'percentage') {
  if (value === undefined) return fallback;
  if (!VALID_DISCOUNT_TYPES.includes(value as any)) {
    throw new HttpValidationError('discountType must be "rupees" or "percentage".');
  }
  return value as 'rupees' | 'percentage';
}

function validatePaymentStatus(value: unknown, fallback: any) {
  if (value === undefined) return fallback;
  if (!VALID_PAYMENT_STATUSES.includes(value as any)) {
    throw new HttpValidationError(
      `Invalid paymentStatus. Expected one of: ${VALID_PAYMENT_STATUSES.join(', ')}.`
    );
  }
  return value;
}

function getQuotationIdPrefix(): string {
  const raw = process.env.QUOTATION_ID_PREFIX?.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  return raw || 'SRP';
}

async function generateNextQuotationId(): Promise<string> {
  const supabase = getSupabaseAdmin();
  const currentYear = new Date().getFullYear();
  const configuredPrefix = getQuotationIdPrefix();

  if (configuredPrefix === 'SRP') {
    const { data: rpcId, error: rpcErr } = await supabase.rpc('next_quotation_id', {
      p_year: currentYear
    });

    if (!rpcErr && typeof rpcId === 'string' && rpcId.trim()) {
      return rpcId.trim();
    }
  }

  const prefix = `${configuredPrefix}-${currentYear}-`;
  const { data, error } = await supabase
    .from('quotations')
    .select('id')
    .like('id', `${prefix}%`);

  if (error) {
    throw new Error(`Failed to generate quotation ID: ${error.message}`);
  }

  let maxNum = 0;
  for (const row of data || []) {
    const suffix = String(row.id || '').slice(prefix.length);
    const parsed = Number.parseInt(suffix, 10);
    if (!Number.isNaN(parsed) && parsed > maxNum) {
      maxNum = parsed;
    }
  }

  return `${prefix}${String(maxNum + 1).padStart(4, '0')}`;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const allowedOrigins = getAllowedOrigins();
  const authRateLimiter = createAuthRateLimiter();

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProd) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Strict CORS (never wildcard in production)
  app.use((req, res, next) => {
    const origin = req.headers.origin?.replace(/\/+$/, '');
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      return origin && allowedOrigins.has(origin) ? res.sendStatus(204) : res.sendStatus(403);
    }
    next();
  });

  app.use(express.json({ limit: '25mb' }));
  app.use(express.static(path.resolve(__dirname, 'public')));

  // --- Health & Configuration Status ---
  app.get('/api/health', async (_req, res) => {
    const env = getSupabaseEnv();
    if (!env.isConfigured) {
      return res.status(503).json({
        ok: false,
        supabaseConfigured: false,
        databaseConnected: false,
        message:
          'Missing SUPABASE_URL, SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY in .env.local'
      });
    }

    try {
      const supabase = getSupabaseAdmin();
      const { error } = await supabase.from('studio_settings').select('id').limit(1);
      if (error) {
        return res.status(503).json({
          ok: false,
          supabaseConfigured: true,
          databaseConnected: false,
          message: `Database query failed (ensure supabase/schema.sql has been executed): ${error.message}`
        });
      }

      const authSettingsRes = await fetch(`${env.url.replace(/\/+$/, '')}/auth/v1/settings`, {
        headers: { apikey: env.anonKey }
      });
      if (!authSettingsRes.ok) {
        return res.status(503).json({
          ok: false,
          supabaseConfigured: true,
          databaseConnected: false,
          message: `SUPABASE_ANON_KEY validation failed (HTTP ${authSettingsRes.status}). Check your anon/publishable key in .env.`
        });
      }

      const warnings: string[] = [];
      if (isProd) {
        const hasPublicOrigin = Array.from(allowedOrigins).some(
          (origin) => !origin.includes('localhost') && !origin.includes('127.0.0.1')
        );
        if (!hasPublicOrigin) {
          warnings.push('APP_URL should be set to your production HTTPS origin.');
        }
        if (process.env.ALLOW_INITIAL_ADMIN_SETUP !== 'false') {
          warnings.push('Set ALLOW_INITIAL_ADMIN_SETUP="false" after creating the initial admin account.');
        }
      }

      return res.json({
        ok: true,
        supabaseConfigured: true,
        databaseConnected: true,
        ...(warnings.length > 0 ? { warnings } : {})
      });
    } catch (err: any) {
      return res.status(503).json({
        ok: false,
        supabaseConfigured: true,
        databaseConnected: false,
        message: err?.message || 'Unable to connect to Supabase'
      });
    }
  });

  // --- Public Branding (no sensitive data, no fabricated defaults) ---
  app.get('/api/branding', async (_req, res) => {
    const env = getSupabaseEnv();
    if (!env.isConfigured) {
      return res.json({ businessName: '', tagline: '', logoDataUrl: undefined });
    }
    try {
      const supabase = getSupabaseAdmin();
      const { data } = await supabase
        .from('studio_settings')
        .select('business_name, tagline, logo_url')
        .eq('id', 'default')
        .maybeSingle();

      return res.json({
        businessName: data?.business_name || '',
        tagline: data?.tagline || '',
        logoDataUrl: data?.logo_url || undefined
      });
    } catch {
      return res.json({ businessName: '', tagline: '', logoDataUrl: undefined });
    }
  });

  // --- Export Download Routes (Private & Authenticated) ---
  app.post('/api/save-download', requireAuth, (req, res) => {
    try {
      const { dataUrl, filename } = req.body;
      if (!dataUrl || typeof dataUrl !== 'string') {
        return res.status(400).json({ error: 'No export data provided' });
      }
      const safeFilename = path.basename(String(filename || 'Quotation.jpg')).replace(/[^a-zA-Z0-9._-]/g, '_');
      const ext = path.extname(safeFilename).toLowerCase();
      if (!ALLOWED_EXPORT_EXTENSIONS.has(ext)) {
        return res.status(400).json({ error: 'Unsupported export file extension' });
      }
      const base64Data = dataUrl.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(base64Data, 'base64');
      if (buffer.byteLength === 0 || buffer.byteLength > MAX_EXPORT_BYTES) {
        return res.status(400).json({ error: 'Export file exceeds 20 MB size limit' });
      }
      const filePath = path.resolve(DOWNLOADS_DIR, safeFilename);
      if (!filePath.startsWith(DOWNLOADS_DIR + path.sep)) {
        return res.status(400).json({ error: 'Invalid filename' });
      }
      fs.writeFileSync(filePath, buffer);
      res.json({
        success: true,
        downloadUrl: `/api/download-file/${encodeURIComponent(safeFilename)}`,
        filename: safeFilename
      });
    } catch (err) {
      console.error('Error saving download file:', err);
      res.status(500).json({ error: 'Failed to save download file' });
    }
  });

  app.get('/api/download-file/:filename', requireAuth, (req, res) => {
    try {
      const safeFilename = path.basename(String(req.params.filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = path.resolve(DOWNLOADS_DIR, safeFilename);
      if (!filePath.startsWith(DOWNLOADS_DIR + path.sep) || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'Download file not found' });
      }
      res.download(filePath, safeFilename);
    } catch (err) {
      console.error('Error serving download file:', err);
      res.status(500).json({ error: 'Error downloading file' });
    }
  });

  // --- Supabase Auth Routes ---
  app.get('/api/auth/status', async (_req, res) => {
    const env = getSupabaseEnv();
    if (!env.isConfigured) {
      return res.json({ supabaseConfigured: false, hasUsers: false });
    }
    try {
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1 });
      if (error) {
        return res.status(500).json({
          supabaseConfigured: true,
          hasUsers: false,
          error: error.message
        });
      }
      return res.json({
        supabaseConfigured: true,
        hasUsers: (data?.users?.length || 0) > 0
      });
    } catch (err: any) {
      return res.status(500).json({
        supabaseConfigured: true,
        hasUsers: false,
        error: err?.message || 'Failed to inspect auth status'
      });
    }
  });

  // Initial Admin Bootstrap (only succeeds when zero users exist in Supabase Auth and setup is enabled)
  app.post('/api/auth/setup', authRateLimiter, async (req, res) => {
    try {
      if (process.env.ALLOW_INITIAL_ADMIN_SETUP === 'false') {
        return res.status(403).json({
          success: false,
          message: 'Initial admin setup is disabled.'
        });
      }
      const env = getSupabaseEnv();
      if (!env.isConfigured) {
        return res.status(503).json({
          success: false,
          message: 'Supabase environment variables are not configured in .env.local.'
        });
      }

      const email = String(req.body?.email || '').trim();
      const password = String(req.body?.password || '');

      if (!email || !email.includes('@')) {
        return res.status(400).json({ success: false, message: 'A valid admin email is required.' });
      }
      if (password.length < 6) {
        return res.status(400).json({
          success: false,
          message: 'Password must be at least 6 characters.'
        });
      }

      const adminClient = getSupabaseAdmin();
      const { data: existing, error: listErr } = await adminClient.auth.admin.listUsers({
        page: 1,
        perPage: 1
      });
      if (listErr) {
        return res.status(500).json({ success: false, message: listErr.message });
      }
      if ((existing?.users?.length || 0) > 0) {
        return res.status(403).json({
          success: false,
          message: 'An admin account already exists. Please sign in.'
        });
      }

      const { error: createErr } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true
      });
      if (createErr) {
        return res.status(400).json({ success: false, message: createErr.message });
      }

      const authClient = getSupabaseAuthClient();
      const { data: sessionData, error: signInErr } = await authClient.auth.signInWithPassword({
        email,
        password
      });
      if (signInErr || !sessionData.session) {
        return res.status(500).json({
          success: false,
          message: signInErr?.message || 'Account created, but automatic sign-in failed.'
        });
      }

      return res.status(201).json({
        success: true,
        user: {
          id: sessionData.user.id,
          email: sessionData.user.email
        },
        accessToken: sessionData.session.access_token,
        refreshToken: sessionData.session.refresh_token,
        expiresAt: sessionData.session.expires_at
      });
    } catch (err: any) {
      console.error('Setup error:', err);
      return res.status(500).json({ success: false, message: err?.message || 'Setup failed' });
    }
  });

  app.post('/api/auth/login', authRateLimiter, async (req, res) => {
    try {
      const env = getSupabaseEnv();
      if (!env.isConfigured) {
        return res.status(503).json({
          success: false,
          message: 'Supabase is not configured. Add SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY to .env.local.'
        });
      }

      const email = String(req.body?.email || req.body?.username || '').trim();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        return res.status(400).json({
          success: false,
          message: 'Email and password are required.'
        });
      }

      const authClient = getSupabaseAuthClient();
      const { data, error } = await authClient.auth.signInWithPassword({ email, password });

      if (error || !data?.session || !data?.user) {
        return res.status(401).json({
          success: false,
          message: error?.message || 'Invalid email or password'
        });
      }

      return res.json({
        success: true,
        user: {
          id: data.user.id,
          email: data.user.email
        },
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: data.session.expires_at
      });
    } catch (err: any) {
      console.error('Login error:', err);
      return res.status(500).json({
        success: false,
        message: err?.message || 'Authentication failed'
      });
    }
  });

  app.post('/api/auth/refresh', authRateLimiter, async (req, res) => {
    try {
      const refreshToken = String(req.body?.refreshToken || '');
      if (!refreshToken) {
        return res.status(400).json({ success: false, message: 'Refresh token is required' });
      }
      const authClient = getSupabaseAuthClient();
      const { data, error } = await authClient.auth.refreshSession({ refresh_token: refreshToken });
      if (error || !data?.session || !data?.user) {
        return res.status(401).json({ success: false, message: 'Session refresh failed' });
      }
      return res.json({
        success: true,
        user: {
          id: data.user.id,
          email: data.user.email
        },
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        expiresAt: data.session.expires_at
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Refresh failed' });
    }
  });

  app.post('/api/auth/change-password', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { currentPassword, newPassword } = req.body;
      const email = req.authUser?.email;
      const userId = req.authUser?.id;

      if (!email || !userId) {
        return res.status(401).json({ success: false, message: 'Not authenticated' });
      }
      if (!currentPassword || !newPassword || String(newPassword).length < 6) {
        return res.status(400).json({
          success: false,
          message: 'Current password and new password (min 6 characters) are required'
        });
      }

      // Verify current password against Supabase Auth
      const authClient = getSupabaseAuthClient();
      const { error: verifyErr } = await authClient.auth.signInWithPassword({
        email,
        password: currentPassword
      });
      if (verifyErr) {
        return res.status(400).json({ success: false, message: 'Current password is incorrect' });
      }

      const adminClient = getSupabaseAdmin();
      const { error: updateErr } = await adminClient.auth.admin.updateUserById(userId, {
        password: newPassword
      });
      if (updateErr) {
        return res.status(400).json({ success: false, message: updateErr.message });
      }

      return res.json({ success: true, message: 'Admin password updated successfully in Supabase Auth' });
    } catch (err: any) {
      console.error('Password change error:', err);
      return res.status(500).json({ success: false, message: err?.message || 'Failed to update password' });
    }
  });

  // --- Quotations API (Supabase PostgreSQL) ---
  app.get('/api/quotations', requireAuth, async (_req, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const { data: quoteRows, error: quoteErr } = await supabase
        .from('quotations')
        .select('*')
        .order('created_at', { ascending: false });

      if (quoteErr) {
        return res.status(500).json({ error: quoteErr.message });
      }

      const ids = (quoteRows || []).map((q) => q.id);
      let servicesByQuotation: Record<string, any[]> = {};

      if (ids.length > 0) {
        const { data: serviceRows, error: srvErr } = await supabase
          .from('quotation_services')
          .select('*')
          .in('quotation_id', ids)
          .order('sort_order', { ascending: true });

        if (srvErr) {
          return res.status(500).json({ error: srvErr.message });
        }

        servicesByQuotation = (serviceRows || []).reduce<Record<string, any[]>>((acc, item) => {
          if (!acc[item.quotation_id]) acc[item.quotation_id] = [];
          acc[item.quotation_id].push(item);
          return acc;
        }, {});
      }

      const mapped = (quoteRows || []).map((row) =>
        mapQuotationRow(row, servicesByQuotation[row.id] || [])
      );
      return res.json(mapped);
    } catch (err: any) {
      console.error('GET /api/quotations error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to fetch quotations' });
    }
  });

  app.get('/api/quotations/:id', requireAuth, async (req, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const { data: row, error } = await supabase
        .from('quotations')
        .select('*')
        .eq('id', req.params.id)
        .maybeSingle();

      if (error) return res.status(500).json({ error: error.message });
      if (!row) return res.status(404).json({ error: 'Quotation not found' });

      const { data: serviceRows, error: srvErr } = await supabase
        .from('quotation_services')
        .select('*')
        .eq('quotation_id', row.id)
        .order('sort_order', { ascending: true });

      if (srvErr) return res.status(500).json({ error: srvErr.message });

      return res.json(mapQuotationRow(row, serviceRows || []));
    } catch (err: any) {
      console.error('GET /api/quotations/:id error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to fetch quotation' });
    }
  });

  app.post('/api/quotations', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const payload = req.body || {};

      const customer = payload.customer || {};
      const customerName = String(customer.name || '').trim();
      if (!customerName || customerName.length > 200) {
        return res.status(400).json({ error: 'customer.name is required (1-200 characters).' });
      }

      const financialsInput = payload.financials || {};
      const validatedServices = validateServiceList(payload.services, true);
      const discountType = validateDiscountType(financialsInput.discountType, 'rupees');
      const discountValue = parseNonNegativeFinite(financialsInput.discountValue ?? 0, 'discountValue');
      const advancePaid = parseNonNegativeFinite(financialsInput.advancePaid ?? 0, 'advancePaid');
      const status = validateBookingStatus(payload.status, 'Quotation');

      const computedFinancials = calculateQuotationFinancials(
        validatedServices,
        discountType,
        discountValue,
        advancePaid
      );
      const paymentStatus = payload.paymentStatus
        ? validatePaymentStatus(payload.paymentStatus, 'Advance Pending')
        : derivePaymentStatus(computedFinancials.finalTotal, computedFinancials.advancePaid);

      const hasExplicitId =
        payload.id &&
        !String(payload.id).includes('PREVIEW') &&
        !String(payload.id).includes('DRAFT') &&
        !String(payload.id).includes('PENDING');

      let newId = hasExplicitId ? String(payload.id).trim() : await generateNextQuotationId();
      let insertedRow: any = null;
      let insertErr: any = null;

      for (let attempt = 0; attempt < (hasExplicitId ? 1 : 3); attempt++) {
        const resInsert = await supabase
          .from('quotations')
          .insert({
            id: newId,
            created_by: req.authUser?.id || null,
            customer_name: customerName,
            customer_mobile: String(customer.mobile || '').trim(),
            customer_whatsapp: String(customer.whatsapp || '').trim(),
            customer_email: String(customer.email || '').trim(),
            event_date: String(customer.eventDate || '').trim(),
            event_location: String(customer.eventLocation || '').trim(),
            event_type: String(customer.eventType || 'Wedding Ceremony').trim() || 'Wedding Ceremony',
            subtotal: computedFinancials.subtotal,
            discount_type: computedFinancials.discountType,
            discount_value: computedFinancials.discountValue,
            discount_amount: computedFinancials.discountAmount,
            final_total: computedFinancials.finalTotal,
            advance_paid: computedFinancials.advancePaid,
            remaining_balance: computedFinancials.remainingBalance,
            status,
            payment_status: paymentStatus,
            notes: String(payload.notes || '')
          })
          .select('*')
          .single();

        insertedRow = resInsert.data;
        insertErr = resInsert.error;
        if (!insertErr || insertErr.code !== '23505') break;
        newId = await generateNextQuotationId();
      }

      if (insertErr) {
        return res.status(500).json({ error: insertErr.message });
      }

      const serviceInserts = validatedServices.map((s, idx) => ({
        quotation_id: newId,
        service_id: s.id,
        name: s.name,
        price: s.price,
        sort_order: idx
      }));

      const { data: insertedServices, error: srvErr } = await supabase
        .from('quotation_services')
        .insert(serviceInserts)
        .select('*');

      if (srvErr) {
        await supabase.from('quotations').delete().eq('id', newId);
        return res.status(500).json({ error: srvErr.message });
      }

      return res.status(201).json(mapQuotationRow(insertedRow, insertedServices || []));
    } catch (err: any) {
      if (err instanceof HttpValidationError) {
        return res.status(400).json({ error: err.message });
      }
      console.error('POST /api/quotations error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to create quotation' });
    }
  });

  app.put('/api/quotations/:id', requireAuth, async (req, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const targetId = req.params.id;
      const payload = req.body || {};

      const { data: existing, error: fetchErr } = await supabase
        .from('quotations')
        .select('*')
        .eq('id', targetId)
        .maybeSingle();

      if (fetchErr) return res.status(500).json({ error: fetchErr.message });
      if (!existing) return res.status(404).json({ error: 'Quotation not found' });

      const updateFields: Record<string, any> = {};
      if (payload.customer) {
        if (payload.customer.name !== undefined) {
          const nextName = String(payload.customer.name || '').trim();
          if (!nextName || nextName.length > 200) {
            return res.status(400).json({ error: 'customer.name must be 1-200 characters.' });
          }
          updateFields.customer_name = nextName;
        }
        if (payload.customer.mobile !== undefined) updateFields.customer_mobile = String(payload.customer.mobile || '').trim();
        if (payload.customer.whatsapp !== undefined) updateFields.customer_whatsapp = String(payload.customer.whatsapp || '').trim();
        if (payload.customer.email !== undefined) updateFields.customer_email = String(payload.customer.email || '').trim();
        if (payload.customer.eventDate !== undefined) updateFields.event_date = String(payload.customer.eventDate || '').trim();
        if (payload.customer.eventLocation !== undefined) updateFields.event_location = String(payload.customer.eventLocation || '').trim();
        if (payload.customer.eventType !== undefined) {
          updateFields.event_type = String(payload.customer.eventType || 'Wedding Ceremony').trim() || 'Wedding Ceremony';
        }
      }

      const validatedServices =
        payload.services !== undefined ? validateServiceList(payload.services, true) : null;

      if (validatedServices !== null || payload.financials !== undefined) {
        let servicesForCalc = validatedServices;
        if (!servicesForCalc) {
          const { data: existingSrvRows, error: existingSrvErr } = await supabase
            .from('quotation_services')
            .select('service_id, name, price')
            .eq('quotation_id', targetId);
          if (existingSrvErr) return res.status(500).json({ error: existingSrvErr.message });
          servicesForCalc = (existingSrvRows || []).map((s: any) => ({
            id: s.service_id,
            name: s.name,
            price: Number(s.price) || 0
          }));
        }

        const finInput = payload.financials || {};
        const discountType = validateDiscountType(
          finInput.discountType,
          existing.discount_type === 'percentage' ? 'percentage' : 'rupees'
        );
        const discountValue = parseNonNegativeFinite(
          finInput.discountValue !== undefined ? finInput.discountValue : existing.discount_value,
          'discountValue'
        );
        const advancePaid = parseNonNegativeFinite(
          finInput.advancePaid !== undefined ? finInput.advancePaid : existing.advance_paid,
          'advancePaid'
        );

        const computedFinancials = calculateQuotationFinancials(
          servicesForCalc,
          discountType,
          discountValue,
          advancePaid
        );
        updateFields.subtotal = computedFinancials.subtotal;
        updateFields.discount_type = computedFinancials.discountType;
        updateFields.discount_value = computedFinancials.discountValue;
        updateFields.discount_amount = computedFinancials.discountAmount;
        updateFields.final_total = computedFinancials.finalTotal;
        updateFields.advance_paid = computedFinancials.advancePaid;
        updateFields.remaining_balance = computedFinancials.remainingBalance;

        if (payload.paymentStatus !== undefined) {
          updateFields.payment_status = validatePaymentStatus(payload.paymentStatus, existing.payment_status);
        } else {
          updateFields.payment_status = derivePaymentStatus(
            computedFinancials.finalTotal,
            computedFinancials.advancePaid
          );
        }
      } else if (payload.paymentStatus !== undefined) {
        updateFields.payment_status = validatePaymentStatus(payload.paymentStatus, existing.payment_status);
      }

      if (payload.status !== undefined) {
        updateFields.status = validateBookingStatus(payload.status, existing.status);
      }
      if (payload.notes !== undefined) {
        updateFields.notes = String(payload.notes || '');
      }

      let updatedRow = existing;
      if (Object.keys(updateFields).length > 0) {
        const { data: savedRow, error: updateErr } = await supabase
          .from('quotations')
          .update(updateFields)
          .eq('id', targetId)
          .select('*')
          .single();

        if (updateErr) return res.status(500).json({ error: updateErr.message });
        updatedRow = savedRow;
      }

      if (validatedServices !== null) {
        const { error: delErr } = await supabase
          .from('quotation_services')
          .delete()
          .eq('quotation_id', targetId);
        if (delErr) return res.status(500).json({ error: delErr.message });

        const serviceInserts = validatedServices.map((s, idx) => ({
          quotation_id: targetId,
          service_id: s.id,
          name: s.name,
          price: s.price,
          sort_order: idx
        }));
        const { error: insErr } = await supabase
          .from('quotation_services')
          .insert(serviceInserts);
        if (insErr) return res.status(500).json({ error: insErr.message });
      }

      const { data: finalServices, error: srvReadErr } = await supabase
        .from('quotation_services')
        .select('*')
        .eq('quotation_id', targetId)
        .order('sort_order', { ascending: true });

      if (srvReadErr) return res.status(500).json({ error: srvReadErr.message });

      return res.json(mapQuotationRow(updatedRow, finalServices || []));
    } catch (err: any) {
      if (err instanceof HttpValidationError) {
        return res.status(400).json({ error: err.message });
      }
      console.error('PUT /api/quotations/:id error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to update quotation' });
    }
  });

  app.post('/api/quotations/:id/duplicate', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const sourceId = req.params.id;

      const { data: sourceRow, error: fetchErr } = await supabase
        .from('quotations')
        .select('*')
        .eq('id', sourceId)
        .maybeSingle();

      if (fetchErr) return res.status(500).json({ error: fetchErr.message });
      if (!sourceRow) return res.status(404).json({ error: 'Source quotation not found' });

      const { data: sourceServices, error: srvFetchErr } = await supabase
        .from('quotation_services')
        .select('*')
        .eq('quotation_id', sourceId)
        .order('sort_order', { ascending: true });

      if (srvFetchErr) return res.status(500).json({ error: srvFetchErr.message });

      let newId = await generateNextQuotationId();
      let dupRow: any = null;
      let dupErr: any = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        const resDup = await supabase
          .from('quotations')
          .insert({
            id: newId,
            created_by: req.authUser?.id || null,
            customer_name: `${sourceRow.customer_name} (Copy)`,
            customer_mobile: sourceRow.customer_mobile,
            customer_whatsapp: sourceRow.customer_whatsapp,
            customer_email: sourceRow.customer_email,
            event_date: sourceRow.event_date,
            event_location: sourceRow.event_location,
            event_type: sourceRow.event_type,
            subtotal: sourceRow.subtotal,
            discount_type: sourceRow.discount_type,
            discount_value: sourceRow.discount_value,
            discount_amount: sourceRow.discount_amount,
            final_total: sourceRow.final_total,
            advance_paid: sourceRow.advance_paid,
            remaining_balance: sourceRow.remaining_balance,
            status: 'Quotation',
            payment_status: 'Advance Pending',
            notes: sourceRow.notes
          })
          .select('*')
          .single();

        dupRow = resDup.data;
        dupErr = resDup.error;
        if (!dupErr || dupErr.code !== '23505') break;
        newId = await generateNextQuotationId();
      }

      if (dupErr) return res.status(500).json({ error: dupErr.message });

      let dupServices: any[] = [];
      if (sourceServices && sourceServices.length > 0) {
        const inserts = sourceServices.map((s: any, idx: number) => ({
          quotation_id: newId,
          service_id: s.service_id,
          name: s.name,
          price: s.price,
          sort_order: idx
        }));
        const { data: insertedSrv, error: srvInsErr } = await supabase
          .from('quotation_services')
          .insert(inserts)
          .select('*');

        if (srvInsErr) {
          await supabase.from('quotations').delete().eq('id', newId);
          return res.status(500).json({ error: srvInsErr.message });
        }
        dupServices = insertedSrv || [];
      }

      return res.status(201).json(mapQuotationRow(dupRow, dupServices));
    } catch (err: any) {
      console.error('POST /api/quotations/:id/duplicate error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to duplicate quotation' });
    }
  });

  app.delete('/api/quotations/:id', requireAuth, async (req, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const { data: existing, error: fetchErr } = await supabase
        .from('quotations')
        .select('id')
        .eq('id', req.params.id)
        .maybeSingle();

      if (fetchErr) return res.status(500).json({ error: fetchErr.message });
      if (!existing) return res.status(404).json({ error: 'Quotation not found' });

      const { error: delErr } = await supabase
        .from('quotations')
        .delete()
        .eq('id', req.params.id);

      if (delErr) return res.status(500).json({ error: delErr.message });

      return res.json({
        success: true,
        message: `Quotation ${req.params.id} deleted permanently from Supabase`
      });
    } catch (err: any) {
      console.error('DELETE /api/quotations/:id error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to delete quotation' });
    }
  });

  // --- Studio Settings & Services Catalog API ---
  app.get('/api/settings', requireAuth, async (_req, res) => {
    try {
      const profile = await fetchStudioProfile();
      return res.json(profile);
    } catch (err: any) {
      console.error('GET /api/settings error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to fetch studio settings' });
    }
  });

  app.put('/api/settings', requireAuth, async (req, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const body = req.body || {};
      const current = await fetchStudioProfile();

      const uploadedLogoUrl =
        body.logoDataUrl !== undefined
          ? await uploadDataUrlAssetIfNeeded(body.logoDataUrl, 'logo')
          : current.logoDataUrl;

      const uploadedSignatureUrl =
        body.signatureDataUrl !== undefined
          ? await uploadDataUrlAssetIfNeeded(body.signatureDataUrl, 'signature')
          : current.signatureDataUrl;

      if (body.termsAndConditions !== undefined && !Array.isArray(body.termsAndConditions)) {
        return res.status(400).json({ error: 'termsAndConditions must be an array of strings.' });
      }
      const validatedDefaultServices =
        body.defaultServices !== undefined ? validateServiceList(body.defaultServices, false) : null;

      const mergedRow = {
        id: 'default',
        business_name: body.businessName ?? current.businessName ?? '',
        tagline: body.tagline ?? current.tagline ?? '',
        phone: body.phone ?? current.phone ?? '',
        whatsapp: body.whatsapp ?? current.whatsapp ?? '',
        email: body.email ?? current.email ?? '',
        website: body.website ?? current.website ?? '',
        address: body.address ?? current.address ?? '',
        gstin: body.gstin ?? current.gstin ?? '',
        bank_details: body.bankDetails ?? current.bankDetails ?? {},
        terms_and_conditions:
          body.termsAndConditions !== undefined
            ? body.termsAndConditions.map((t: unknown) => String(t ?? '').trim()).filter(Boolean)
            : current.termsAndConditions || [],
        logo_url: uploadedLogoUrl ?? '',
        signature_url: uploadedSignatureUrl ?? ''
      };

      const { error: upsertErr } = await supabase
        .from('studio_settings')
        .upsert(mergedRow, { onConflict: 'id' });

      if (upsertErr) {
        return res.status(500).json({ error: upsertErr.message });
      }

      if (validatedDefaultServices !== null) {
        const serviceRows = validatedDefaultServices.map((s, idx) => ({
          id: s.id,
          name: s.name,
          price: s.price,
          is_custom: Boolean(s.isCustom),
          sort_order: idx
        }));

        const { error: rpcErr } = await supabase.rpc('replace_studio_services', {
          p_services: serviceRows
        });

        if (rpcErr) {
          return res.status(500).json({ error: rpcErr.message });
        }
      }

      const updatedProfile = await fetchStudioProfile();
      return res.json(updatedProfile);
    } catch (err: any) {
      if (err instanceof HttpValidationError || /unsupported image|between 1 byte|invalid image/i.test(err?.message || '')) {
        return res.status(400).json({ error: err.message });
      }
      console.error('PUT /api/settings error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to update studio settings' });
    }
  });

  // Vite Integration: Dev vs Prod
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  cleanupExpiredDownloads();
  const cleanupTimer = setInterval(() => {
    cleanupExpiredDownloads();
  }, 60 * 60 * 1000);
  cleanupTimer.unref();

  const server = app.listen(PORT, '0.0.0.0', () => {
    const env = getSupabaseEnv();
    console.log(`[Studio Server] Running on http://localhost:${PORT}`);
    if (!env.isConfigured) {
      console.warn(
        '[Studio Server] WARNING: Supabase env vars missing. Configure SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in .env.local.'
      );
    } else {
      console.log('[Studio Server] Supabase backend configured:', env.url);
    }
  });

  const shutdown = (signal: string) => {
    console.log(`[Studio Server] Received ${signal}, shutting down gracefully...`);
    clearInterval(cleanupTimer);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
