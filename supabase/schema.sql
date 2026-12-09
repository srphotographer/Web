-- =============================================================================
-- Photography Studio Quotation System - Supabase PostgreSQL Schema
-- Run this script in your Supabase Project -> SQL Editor.
-- =============================================================================

-- 1. Studio Settings (Single row 'default' holds studio branding & profile)
CREATE TABLE IF NOT EXISTS public.studio_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  business_name TEXT NOT NULL DEFAULT '',
  tagline TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  gstin TEXT NOT NULL DEFAULT '',
  bank_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  terms_and_conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
  logo_url TEXT NOT NULL DEFAULT '',
  signature_url TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Studio Services Catalog (Default & custom catalog items managed in Settings)
CREATE TABLE IF NOT EXISTS public.studio_services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price NUMERIC(12, 2) NOT NULL DEFAULT 0,
  is_custom BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Quotations (Real client quotations & bookings)
CREATE TABLE IF NOT EXISTS public.quotations (
  id TEXT PRIMARY KEY,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Customer & Event Details
  customer_name TEXT NOT NULL,
  customer_mobile TEXT NOT NULL DEFAULT '',
  customer_whatsapp TEXT NOT NULL DEFAULT '',
  customer_email TEXT NOT NULL DEFAULT '',
  event_date TEXT NOT NULL DEFAULT '',
  event_location TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL DEFAULT 'Wedding Ceremony',

  -- Financials (INR)
  subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
  discount_type TEXT NOT NULL DEFAULT 'rupees' CHECK (discount_type IN ('rupees', 'percentage')),
  discount_value NUMERIC(12, 2) NOT NULL DEFAULT 0,
  discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  final_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  advance_paid NUMERIC(12, 2) NOT NULL DEFAULT 0,
  remaining_balance NUMERIC(12, 2) NOT NULL DEFAULT 0,

  -- Workflow Status
  status TEXT NOT NULL DEFAULT 'Quotation' CHECK (status IN ('Quotation', 'Confirmed Booking', 'Completed', 'Cancelled')),
  payment_status TEXT NOT NULL DEFAULT 'Advance Pending' CHECK (payment_status IN ('Advance Pending', 'Partially Paid', 'Fully Paid')),
  notes TEXT NOT NULL DEFAULT ''
);

-- 4. Quotation Services Line Items (Normalized relational services per quotation)
CREATE TABLE IF NOT EXISTS public.quotation_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id TEXT NOT NULL REFERENCES public.quotations(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price NUMERIC(12, 2) NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_quotations_created_at ON public.quotations (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quotations_status ON public.quotations (status);
CREATE INDEX IF NOT EXISTS idx_quotation_services_qid ON public.quotation_services (quotation_id, sort_order);

-- Automatic updated_at trigger
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_quotations_updated_at ON public.quotations;
CREATE TRIGGER trg_quotations_updated_at
  BEFORE UPDATE ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_studio_settings_updated_at ON public.studio_settings;
CREATE TRIGGER trg_studio_settings_updated_at
  BEFORE UPDATE ON public.studio_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- Enable Row Level Security (RLS) on all tables
ALTER TABLE public.studio_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.studio_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_services ENABLE ROW LEVEL SECURITY;

-- Policies: Authenticated admin users can read/write; anonymous users have zero table access
DROP POLICY IF EXISTS "Authenticated users manage studio_settings" ON public.studio_settings;
CREATE POLICY "Authenticated users manage studio_settings"
  ON public.studio_settings
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated users manage studio_services" ON public.studio_services;
CREATE POLICY "Authenticated users manage studio_services"
  ON public.studio_services
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated users manage quotations" ON public.quotations;
CREATE POLICY "Authenticated users manage quotations"
  ON public.quotations
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated users manage quotation_services" ON public.quotation_services;
CREATE POLICY "Authenticated users manage quotation_services"
  ON public.quotation_services
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- Storage bucket for uploaded studio logo and signature assets
INSERT INTO storage.buckets (id, name, public)
VALUES ('studio-assets', 'studio-assets', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Public read studio-assets" ON storage.objects;
CREATE POLICY "Public read studio-assets"
  ON storage.objects
  FOR SELECT
  TO public
  USING (bucket_id = 'studio-assets');

DROP POLICY IF EXISTS "Authenticated upload studio-assets" ON storage.objects;
CREATE POLICY "Authenticated upload studio-assets"
  ON storage.objects
  FOR ALL
  TO authenticated
  USING (bucket_id = 'studio-assets')
  WITH CHECK (bucket_id = 'studio-assets');

-- =============================================================================
-- Atomic RPC Helpers (Concurrency-safe ID generation & transactional catalog sync)
-- =============================================================================

CREATE OR REPLACE FUNCTION public.next_quotation_id(p_year INTEGER)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prefix TEXT := 'SRP-' || p_year::TEXT || '-';
  v_max INTEGER := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(v_prefix));

  SELECT COALESCE(MAX(
    CASE
      WHEN substring(id from length(v_prefix) + 1) ~ '^[0-9]+$'
      THEN substring(id from length(v_prefix) + 1)::INTEGER
      ELSE 0
    END
  ), 0)
  INTO v_max
  FROM public.quotations
  WHERE id LIKE v_prefix || '%';

  RETURN v_prefix || lpad((v_max + 1)::TEXT, 4, '0');
END;
$$;

REVOKE ALL ON FUNCTION public.next_quotation_id(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.next_quotation_id(INTEGER) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.replace_studio_services(p_services JSONB)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.studio_services WHERE TRUE;

  IF p_services IS NOT NULL AND jsonb_typeof(p_services) = 'array' AND jsonb_array_length(p_services) > 0 THEN
    INSERT INTO public.studio_services (id, name, price, is_custom, sort_order)
    SELECT
      COALESCE(NULLIF(item->>'id', ''), 'srv-' || row_number() OVER ()),
      COALESCE(item->>'name', ''),
      COALESCE((item->>'price')::NUMERIC(12, 2), 0),
      COALESCE((item->>'is_custom')::BOOLEAN, FALSE),
      COALESCE((item->>'sort_order')::INTEGER, (row_number() OVER () - 1)::INTEGER)
    FROM jsonb_array_elements(p_services) AS item;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.replace_studio_services(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.replace_studio_services(JSONB) TO authenticated, service_role;
