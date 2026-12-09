import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStudioExportPrefix,
  calculateQuotationFinancials,
  derivePaymentStatus
} from '../src/utils/quotationCalculations.js';

const ROOT = process.cwd();

function scanForFabricatedData() {
  const forbiddenPatterns = [
    /INITIAL_SEED_QUOTATIONS/,
    /DEFAULT_STUDIO_PROFILE/,
    /DEFAULT_SERVICES/,
    /srphotography2026/,
    /Aditya\s*&\s*Sneha/i,
    /98401\s*23456/,
    /33AABCS8891D1ZV/,
    /sr-admin-session-token/,
    /SR PHOTOGRAPHY/,
    /SR_Photography_Quotation/
  ];

  const scanDirs = ['src', 'api', 'public', 'server.ts', 'index.html'];
  const matches: string[] = [];

  function walk(target: string) {
    if (!fs.existsSync(target)) return;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) {
        walk(path.join(target, entry));
      }
      return;
    }
    if (!/\.(ts|tsx|html|css|json)$/i.test(target)) return;
    const content = fs.readFileSync(target, 'utf-8');
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(content)) {
        matches.push(`${path.relative(ROOT, target)} matched ${pattern}`);
      }
    }
  }

  for (const rel of scanDirs) {
    walk(path.join(ROOT, rel));
  }

  assert.equal(matches.length, 0, `Forbidden hardcoded/fabricated strings found:\n${matches.join('\n')}`);
  console.log('✓ Zero fabricated/hardcoded strings found across src/, public/, server.ts, index.html');
}

function verifySchemaSqlHardening() {
  const schemaPath = path.join(ROOT, 'supabase', 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf-8');
  assert.ok(!/DELETE\s+FROM\s+public\.studio_services\s*;/i.test(sql), 'DELETE FROM studio_services must have a WHERE clause for pg_safeupdate');
  assert.ok(/DELETE\s+FROM\s+public\.studio_services\s+WHERE\s+TRUE\s*;/i.test(sql), 'replace_studio_services must use WHERE TRUE');
  assert.ok(/SET\s+search_path\s*=\s*public/i.test(sql), 'Functions in schema.sql must set search_path = public');
  assert.ok(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.replace_studio_services/i.test(sql), 'replace_studio_services must revoke PUBLIC/anon execute');
  assert.ok(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.next_quotation_id/i.test(sql), 'next_quotation_id must revoke PUBLIC/anon execute');
  console.log('✓ supabase/schema.sql pg_safeupdate & RPC security checks passed');
}

function verifyFinancialCalculations() {
  const pct = calculateQuotationFinancials([{ price: 50000 }, { price: 25000 }], 'percentage', 10, 20000);
  assert.equal(pct.subtotal, 75000);
  assert.equal(pct.discountAmount, 7500);
  assert.equal(pct.finalTotal, 67500);
  assert.equal(pct.remainingBalance, 47500);
  assert.equal(derivePaymentStatus(pct.finalTotal, pct.advancePaid), 'Partially Paid');

  const capped = calculateQuotationFinancials([{ price: 10000 }], 'rupees', 25000, 10000);
  assert.equal(capped.discountAmount, 10000);
  assert.equal(capped.finalTotal, 0);
  assert.equal(capped.remainingBalance, 0);

  const paid = calculateQuotationFinancials([{ price: 12000 }], 'percentage', 150, 0);
  assert.equal(paid.discountValue, 100);
  assert.equal(paid.finalTotal, 0);
  assert.equal(derivePaymentStatus(12000, 12000), 'Fully Paid');
  assert.equal(derivePaymentStatus(12000, 0), 'Advance Pending');

  assert.equal(buildStudioExportPrefix('Lumina Weddings & Films!'), 'Lumina_Weddings_Films');
  assert.equal(buildStudioExportPrefix(''), 'Studio');
  console.log('✓ Canonical financial calculations & studio filename helper checks passed');
}

async function verifyProductionServer() {
  const port = 3199;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  const child = spawn(process.execPath, [tsxCli, 'server.ts'], {
    cwd: ROOT,
    shell: false,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      APP_URL: 'https://studio.example.com',
      ALLOW_INITIAL_ADMIN_SETUP: 'false'
    },
    stdio: 'ignore'
  });

  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`${baseUrl}/`);
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // wait for startup
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(ready, 'Production server failed to start on test port');
    console.log('✓ Production server started in NODE_ENV=production');

    // 1. Security Headers Check
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.equal(homeRes.headers.get('x-powered-by'), null, 'x-powered-by should be disabled');
    assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(homeRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(homeRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    console.log('✓ Production security headers verified');

    // 2. Strict CORS Check (reject unknown origin, allow APP_URL)
    const badCors = await fetch(`${baseUrl}/api/branding`, {
      headers: { Origin: 'https://evil.example.net' }
    });
    assert.equal(badCors.headers.get('access-control-allow-origin'), null, 'Disallowed origin must not get ACAO header');

    const goodCors = await fetch(`${baseUrl}/api/branding`, {
      headers: { Origin: 'https://studio.example.com' }
    });
    assert.equal(goodCors.headers.get('access-control-allow-origin'), 'https://studio.example.com');
    console.log('✓ Strict production CORS policy verified');

    // 3. Protected Routes Check (must fail closed, never return 200)
    const quotesRes = await fetch(`${baseUrl}/api/quotations`);
    assert.ok(quotesRes.status === 401 || quotesRes.status === 503, `Expected 401/503, got ${quotesRes.status}`);

    const dlRes = await fetch(`${baseUrl}/api/download-file/test.pdf`);
    assert.ok(dlRes.status === 401 || dlRes.status === 503, `Expected 401/503 on export download, got ${dlRes.status}`);

    const postQuoteRes = await fetch(`${baseUrl}/api/quotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer: { name: 'Test' }, services: [] })
    });
    assert.ok(
      postQuoteRes.status === 401 || postQuoteRes.status === 503,
      `Expected 401/503 on unauthenticated POST /api/quotations, got ${postQuoteRes.status}`
    );
    console.log('✓ Auth enforcement on /api/quotations and /api/download-file verified');

    // 4. Removed static fabricated files check (SPA fallback serves index.html, never standalone HTML)
    const standaloneRes = await fetch(`${baseUrl}/api/download-standalone-html`);
    const standaloneText = await standaloneRes.text();
    assert.ok(!standaloneText.includes('Aditya & Sneha'), 'Fabricated standalone HTML must not be served');
    console.log('✓ Fabricated standalone HTML route removed');

    // 5. Auth Rate Limiter Check (16th request returns 429)
    let hit429 = false;
    for (let i = 0; i < 17; i++) {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com', password: 'wrong' })
      });
      if (loginRes.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.ok(hit429, 'Auth rate limiter should return 429 after repeated requests');
    console.log('✓ Auth rate limiter (429 Too Many Requests) verified');
  } finally {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  }
}

async function main() {
  scanForFabricatedData();
  verifySchemaSqlHardening();
  verifyFinancialCalculations();
  await verifyProductionServer();
  console.log('\nALL PRODUCTION VERIFICATION CHECKS PASSED.');
}

main().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
