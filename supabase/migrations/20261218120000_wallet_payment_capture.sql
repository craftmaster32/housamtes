-- Catch Apple Pay / Google Pay payments so they can be added as house bills.
--
-- How it works:
--   1. Each user gets a private "payment capture" key (like the NFC parking key).
--   2. An iPhone Shortcuts automation ("When I tap a Wallet card") — or an
--      Android helper app — sends the amount and shop to the payment-capture
--      Edge Function with that key.
--   3. The function saves the payment here as "pending" and pings ONLY that
--      user: "You paid ₪42 at Shufersal — add it to house bills?"
--   4. In the app the user taps Add (it becomes a normal bill) or Dismiss.
--
-- Pending payments are private: housemates never see them. Only the Edge
-- Function (service role) inserts rows; users can only read and update their own.

-- ── The private key ──────────────────────────────────────────────────────────
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS payment_capture_token uuid DEFAULT gen_random_uuid();

UPDATE profiles SET payment_capture_token = gen_random_uuid() WHERE payment_capture_token IS NULL;

ALTER TABLE profiles ALTER COLUMN payment_capture_token SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_payment_capture_token
  ON profiles(payment_capture_token);

-- profiles uses column-level SELECT grants (see protect_nfc_parking_token), so
-- this new column is NOT readable by housemates. The owner reads it here.
CREATE OR REPLACE FUNCTION public.get_my_payment_capture_token()
RETURNS uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT payment_capture_token FROM profiles WHERE id = auth.uid();
$$;

REVOKE ALL ON FUNCTION public.get_my_payment_capture_token() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_payment_capture_token() TO authenticated;

-- Rotate your own key (e.g. if you shared the shortcut by mistake).
CREATE OR REPLACE FUNCTION public.reset_my_payment_capture_token()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new_token uuid := gen_random_uuid();
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  UPDATE profiles
    SET payment_capture_token = v_new_token,
        updated_at = NOW()
  WHERE id = auth.uid();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile not found';
  END IF;

  RETURN v_new_token;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_my_payment_capture_token() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_my_payment_capture_token() TO authenticated;

-- ── Payments waiting to be added ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pending_payments (
  id          uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  house_id    uuid NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  amount      numeric(10,2) NOT NULL CHECK (amount > 0),
  merchant    text NOT NULL CHECK (char_length(merchant) BETWEEN 1 AND 120),
  card        text CHECK (card IS NULL OR char_length(card) <= 80),
  source      text NOT NULL DEFAULT 'apple_pay'
                CHECK (source IN ('apple_pay', 'google_pay', 'other')),
  status      text NOT NULL DEFAULT 'pending'
                -- pending = waiting for you; added = became a house bill;
                -- personal = "just me", counts only in your own spending;
                -- dismissed = not an expense to track.
                CHECK (status IN ('pending', 'added', 'personal', 'dismissed')),
  paid_at     timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz DEFAULT now(),
  updated_at  timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pending_payments_user_status
  ON pending_payments(user_id, status);
CREATE INDEX IF NOT EXISTS idx_pending_payments_house_id ON pending_payments(house_id);

DROP TRIGGER IF EXISTS trg_pending_payments_updated_at ON pending_payments;
CREATE TRIGGER trg_pending_payments_updated_at
  BEFORE UPDATE ON pending_payments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE pending_payments ENABLE ROW LEVEL SECURITY;

-- Only you can see your own captured payments, and only for a house you live in.
DROP POLICY IF EXISTS "users can read own pending payments" ON pending_payments;
CREATE POLICY "users can read own pending payments" ON pending_payments FOR SELECT
  USING (
    user_id = (SELECT auth.uid())
    AND house_id IN (SELECT public.get_my_house_ids())
  );

-- You can decide what a waiting payment is: added, just me, or dismissed.
-- Only a waiting one, and never back to waiting, so a payment can't be turned
-- into a bill twice. Amount, shop and owner are locked by the column grant below.
DROP POLICY IF EXISTS "users can update own pending payments" ON pending_payments;
CREATE POLICY "users can update own pending payments" ON pending_payments FOR UPDATE
  USING (
    user_id = (SELECT auth.uid())
    AND house_id IN (SELECT public.get_my_house_ids())
    AND status = 'pending'
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND house_id IN (SELECT public.get_my_house_ids())
    AND status IN ('added', 'personal', 'dismissed')
  );

-- No INSERT or DELETE policy: only the Edge Function (service role) adds rows,
-- and rows are dismissed rather than deleted.
REVOKE ALL ON pending_payments FROM anon, authenticated;
GRANT SELECT ON pending_payments TO authenticated;
GRANT UPDATE (status) ON pending_payments TO authenticated;

-- ── Save one captured payment safely ─────────────────────────────────────────
-- Apple's trigger can fire twice at once. A per-user lock makes the duplicate
-- check, the daily cap and the insert happen one request at a time, so two
-- identical requests give one row. Returns the row id and what happened:
-- 'created', 'duplicate' (same amount + shop recently) or 'limited' (daily cap).
--
-- p_status is what the person chose on the phone: 'pending' (ask me later),
-- 'personal' (just me) or 'added' (shared). For 'added', p_bill holds the bill
-- (worked out by the Edge Function) and the bill is made in the same locked
-- step, so a payment reported twice never becomes two bills. Before making the
-- bill it re-checks, under the house's settle-up lock, that the payer still
-- lives there ('not_member': nothing saved) and that the day isn't settled
-- ('settled': saved as waiting instead, so the app can warn first).
CREATE OR REPLACE FUNCTION public.capture_pending_payment(
  p_user_id        uuid,
  p_house_id       uuid,
  p_amount         numeric,
  p_merchant       text,
  p_card           text,
  p_source         text,
  p_paid_at        timestamptz,
  p_window_seconds integer,
  p_max_per_day    integer,
  p_status         text  DEFAULT 'pending',
  p_bill           jsonb DEFAULT NULL
)
RETURNS TABLE (payment_id uuid, outcome text, bill_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_bill_id uuid;
  v_status text := p_status;
  v_outcome text := 'created';
  v_bill_date date;
BEGIN
  IF p_status NOT IN ('pending', 'personal', 'added') THEN
    RAISE EXCEPTION 'Unknown payment status';
  END IF;
  IF (p_status = 'added') <> (p_bill IS NOT NULL) THEN
    RAISE EXCEPTION 'A shared payment needs its bill, and only a shared one';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('pending_payments:' || p_user_id::text));

  SELECT pp.id INTO v_id
  FROM pending_payments pp
  WHERE pp.user_id = p_user_id
    AND pp.amount = p_amount
    AND pp.merchant = p_merchant
    AND pp.created_at >= now() - make_interval(secs => p_window_seconds)
  ORDER BY pp.created_at DESC
  LIMIT 1;
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, 'duplicate'::text, NULL::uuid;
    RETURN;
  END IF;

  IF (SELECT count(*) FROM pending_payments pp
      WHERE pp.user_id = p_user_id AND pp.created_at >= now() - interval '24 hours')
     >= p_max_per_day THEN
    RETURN QUERY SELECT NULL::uuid, 'limited'::text, NULL::uuid;
    RETURN;
  END IF;

  IF p_bill IS NOT NULL THEN
    -- Same lock as recording a settle-up, so a settle-up can't land between
    -- this check and the bill.
    PERFORM pg_advisory_xact_lock(hashtextextended('settle-up:' || p_house_id::text, 0));
    -- Lock the house first, then the payer's membership row, in the same order
    -- leave_house uses (house, then member), so the two can never deadlock.
    -- Holding the member row means leaving the house waits for this step (or
    -- has already happened and is seen here). KEY SHARE only blocks a delete.
    PERFORM 1 FROM houses h WHERE h.id = p_house_id FOR KEY SHARE;
    PERFORM 1 FROM house_members hm
    WHERE hm.house_id = p_house_id AND hm.user_id = p_user_id
    FOR KEY SHARE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT NULL::uuid, 'not_member'::text, NULL::uuid;
      RETURN;
    END IF;
    v_bill_date := (p_bill ->> 'date')::date;
    IF EXISTS (
      SELECT 1 FROM settlement_payments sp
      WHERE sp.house_id = p_house_id AND sp.covers_until IS NOT NULL
        AND sp.covers_until >= v_bill_date
    ) THEN
      v_status := 'pending';
      v_outcome := 'settled';
    END IF;
  END IF;

  IF v_status = 'added' THEN
    -- The payer is always the person whose key it is; the amount is the payment's.
    INSERT INTO bills (house_id, title, amount, paid_by, split_between, split_amounts,
                       split_type, category, date)
    SELECT p_house_id, r.title, p_amount, p_user_id, r.split_between, NULL,
           'equal', r.category, r.date
    FROM jsonb_populate_record(NULL::bills, p_bill) r
    RETURNING id INTO v_bill_id;
  END IF;

  INSERT INTO pending_payments (house_id, user_id, amount, merchant, card, source, paid_at, status)
  VALUES (p_house_id, p_user_id, p_amount, p_merchant, p_card, p_source, p_paid_at, v_status)
  RETURNING id INTO v_id;

  RETURN QUERY SELECT v_id, v_outcome, v_bill_id;
END;
$$;

REVOKE ALL ON FUNCTION public.capture_pending_payment(
  uuid, uuid, numeric, text, text, text, timestamptz, integer, integer, text, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_pending_payment(
  uuid, uuid, numeric, text, text, text, timestamptz, integer, integer, text, jsonb
) TO service_role;

-- ── Turn a payment into a bill, all or nothing ───────────────────────────────
-- Locks the payment, makes the bill and marks the payment added in ONE
-- transaction. So a lost network reply, a second tap, a second phone or the
-- app closing half-way can never give two bills, and never loses the payment.
-- Runs as the caller (SECURITY INVOKER): the bill goes through the normal
-- bills rules (RLS, triggers) exactly like a bill typed in the app.
-- Returns the new bill id and 'added', or NULL and 'already' if it was handled.
CREATE OR REPLACE FUNCTION public.add_pending_payment_as_bill(p_payment_id uuid, p_bill jsonb)
RETURNS TABLE (bill_id uuid, outcome text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_payment pending_payments%ROWTYPE;
  v_bill_id uuid;
BEGIN
  -- Locking needs the update rule, which only allows a waiting payment. So a
  -- payment already decided (by another tap, phone or the Shortcut) isn't
  -- lockable: tell that apart from one that doesn't exist.
  SELECT * INTO v_payment
  FROM pending_payments
  WHERE id = p_payment_id AND user_id = auth.uid()
  FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM pending_payments WHERE id = p_payment_id AND user_id = auth.uid()) THEN
      RETURN QUERY SELECT NULL::uuid, 'already'::text;
      RETURN;
    END IF;
    RAISE EXCEPTION 'Payment not found';
  END IF;
  IF v_payment.status <> 'pending' THEN
    RETURN QUERY SELECT NULL::uuid, 'already'::text;
    RETURN;
  END IF;

  -- jsonb_populate_record gives every field the bills column's own type.
  INSERT INTO bills (house_id, title, amount, paid_by, split_between, split_amounts,
                     split_type, category, date)
  SELECT v_payment.house_id, r.title, r.amount, r.paid_by, r.split_between, r.split_amounts,
         r.split_type, r.category, r.date
  FROM jsonb_populate_record(NULL::bills, p_bill) r
  RETURNING id INTO v_bill_id;

  UPDATE pending_payments SET status = 'added' WHERE id = p_payment_id;
  -- E.g. the payer left the house mid-step: undo the bill too.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment could not be marked added';
  END IF;

  RETURN QUERY SELECT v_bill_id, 'added'::text;
END;
$$;

REVOKE ALL ON FUNCTION public.add_pending_payment_as_bill(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_pending_payment_as_bill(uuid, jsonb) TO authenticated;
