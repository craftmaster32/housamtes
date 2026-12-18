// Housemates — payment-capture Edge Function
// Called by an iPhone Shortcuts automation ("When I tap a Wallet card") or an
// Android helper app right after an Apple Pay / Google Pay payment.
// Auth:   Authorization: Bearer <payment_capture_token>  (from profiles.payment_capture_token)
// Body:   { "amount": "₪42.50", "merchant": "Shufersal", "card": "Visa", "source": "apple_pay" }
// Action: Saves a private pending payment and pings only that user, who can add
//         it to house bills with one tap in the app.
// Deployed with verify_jwt OFF (the phone sends the capture key, not a login token).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { capturePayment, readBearerToken } from './capture.ts';

const MAX_BODY_BYTES = 4000;

/**
 * Reads the body but stops (and returns null) once it passes `maxBytes`, so a
 * huge upload is never held in memory — anyone can call this address.
 */
async function readLimited(req: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > maxBytes) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return json({ error: 'Server configuration error' }, 500);
  }

  let text: string | null;
  try {
    text = await readLimited(req, MAX_BODY_BYTES);
  } catch {
    return json({ error: 'Could not read request' }, 400);
  }
  if (text === null) return json({ error: 'Request too large' }, 413);
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    return json({ error: 'Body must be JSON' }, 400);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const token = readBearerToken(req.headers.get('Authorization'));
  const result = await capturePayment(supabase, token, body);
  return json(result.body, result.status);
});
