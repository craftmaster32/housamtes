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

  let body: unknown = {};
  try {
    const text = await req.text();
    if (text.length > 4000) return json({ error: 'Request too large' }, 413);
    body = text ? JSON.parse(text) : {};
  } catch {
    return json({ error: 'Body must be JSON' }, 400);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const token = readBearerToken(req.headers.get('Authorization'));
  const result = await capturePayment(supabase, token, body);
  return json(result.body, result.status);
});
