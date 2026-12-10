-- 018: per-loan running totals (loan_stats)
--
-- One row per loan holding totals that analytics, reports and exports currently
-- recompute from repayment_tracks / payments on every request. Kept current by
-- triggers, so it is always as fresh as the data it summarises.
--
-- Nothing reads this table yet: existing queries and API responses are
-- unchanged until each one is switched over. The loans table is not altered.
--
-- Safe to run more than once. Runs in one transaction: if any step fails,
-- nothing is applied. While it runs (a few seconds) writes to loans,
-- repayment_tracks and payments wait, so run it when nobody is recording
-- payments, and not at 23:35 IST (the nightly mark_unpaid_tracks job).

BEGIN;

-- 1. The table -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loan_stats (
    loan_id          uuid PRIMARY KEY REFERENCES public.loans (id) ON DELETE CASCADE,
    -- SUM(repayment_tracks.total_collected); bigint, same type SUM() gives today
    collected_amount bigint      NOT NULL DEFAULT 0,
    tracks_count     integer     NOT NULL DEFAULT 0,
    paid_weeks       integer     NOT NULL DEFAULT 0,
    partial_weeks    integer     NOT NULL DEFAULT 0,  -- all PARTIAL weeks, incl. not yet due
    unpaid_weeks     integer     NOT NULL DEFAULT 0,
    overdued_weeks   integer     NOT NULL DEFAULT 0,  -- weeks with is_overdued = true
    payments_count   integer     NOT NULL DEFAULT 0,
    last_paid_at     timestamptz,
    updated_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.loan_stats IS
  'Per-loan totals maintained by triggers on loans, repayment_tracks and payments (migration 018).';

-- Only the API (postgres role, the table owner) uses it; keep it away from the
-- Supabase REST roles.
ALTER TABLE public.loan_stats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.loan_stats FROM anon, authenticated;

-- 2. Recompute one loan from scratch --------------------------------------------
-- Locks the loan's stats row first, so when two transactions change the same
-- loan, the second waits and then recomputes from data that includes the first
-- one's committed changes (each statement takes a fresh snapshot).
CREATE OR REPLACE FUNCTION public.loan_stats_recompute(p_loan_id uuid)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
    PERFORM 1 FROM public.loan_stats WHERE loan_id = p_loan_id FOR UPDATE;

    INSERT INTO public.loan_stats AS s (
        loan_id, collected_amount, tracks_count, paid_weeks, partial_weeks,
        unpaid_weeks, overdued_weeks, payments_count, last_paid_at, updated_at
    )
    SELECT l.id,
           COALESCE(t.collected, 0),
           COALESCE(t.tracks, 0),
           COALESCE(t.paid, 0),
           COALESCE(t.partial, 0),
           COALESCE(t.unpaid, 0),
           COALESCE(t.overdued, 0),
           COALESCE(p.payments, 0),
           p.last_paid_at,
           now()
      FROM public.loans l
      LEFT JOIN LATERAL (
          SELECT SUM(rt.total_collected)                          AS collected,
                 COUNT(*)::int                                    AS tracks,
                 COUNT(*) FILTER (WHERE rt.status = 'PAID')::int    AS paid,
                 COUNT(*) FILTER (WHERE rt.status = 'PARTIAL')::int AS partial,
                 COUNT(*) FILTER (WHERE rt.status = 'UNPAID')::int  AS unpaid,
                 COUNT(*) FILTER (WHERE rt.is_overdued)::int        AS overdued
            FROM public.repayment_tracks rt
           WHERE rt.loan_id = l.id
      ) t ON true
      LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS payments, MAX(pm.paid_at) AS last_paid_at
            FROM public.payments pm
           WHERE pm.loan_id = l.id
      ) p ON true
     WHERE l.id = p_loan_id
    ON CONFLICT (loan_id) DO UPDATE SET
        collected_amount = EXCLUDED.collected_amount,
        tracks_count     = EXCLUDED.tracks_count,
        paid_weeks       = EXCLUDED.paid_weeks,
        partial_weeks    = EXCLUDED.partial_weeks,
        unpaid_weeks     = EXCLUDED.unpaid_weeks,
        overdued_weeks   = EXCLUDED.overdued_weeks,
        payments_count   = EXCLUDED.payments_count,
        last_paid_at     = EXCLUDED.last_paid_at,
        updated_at       = EXCLUDED.updated_at;
    -- A deleted loan matches no row here; its stats row goes with the loan (CASCADE).
END;
$function$;

-- 3. Trigger function for repayment_tracks and payments --------------------------
CREATE OR REPLACE FUNCTION public.loan_stats_on_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        PERFORM public.loan_stats_recompute(NEW.loan_id);
    END IF;
    IF TG_OP = 'DELETE'
       OR (TG_OP = 'UPDATE' AND OLD.loan_id IS DISTINCT FROM NEW.loan_id) THEN
        PERFORM public.loan_stats_recompute(OLD.loan_id);
    END IF;
    RETURN NULL;
END;
$function$;

-- Deferred to COMMIT: the stats row is locked only for the instant the
-- transaction commits, not while a payment transaction is still running, which
-- keeps waits and deadlocks with the nightly job away. (Inside the writing
-- transaction itself loan_stats still shows the old values until it commits.)
DROP TRIGGER IF EXISTS loan_stats_tracks_trg ON public.repayment_tracks;
CREATE CONSTRAINT TRIGGER loan_stats_tracks_trg
    AFTER INSERT OR UPDATE OR DELETE ON public.repayment_tracks
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.loan_stats_on_change();

DROP TRIGGER IF EXISTS loan_stats_payments_trg ON public.payments;
CREATE CONSTRAINT TRIGGER loan_stats_payments_trg
    AFTER INSERT OR UPDATE OR DELETE ON public.payments
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.loan_stats_on_change();

-- 4. Every new loan starts with an all-zero row -------------------------------------
CREATE OR REPLACE FUNCTION public.loan_stats_on_new_loan()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    INSERT INTO public.loan_stats (loan_id) VALUES (NEW.id)
    ON CONFLICT (loan_id) DO NOTHING;
    RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS loan_stats_new_loan_trg ON public.loans;
CREATE TRIGGER loan_stats_new_loan_trg
    AFTER INSERT ON public.loans
    FOR EACH ROW EXECUTE FUNCTION public.loan_stats_on_new_loan();

-- 5. Backfill existing loans (also repairs any drift when re-run) -------------------
INSERT INTO public.loan_stats AS s (
    loan_id, collected_amount, tracks_count, paid_weeks, partial_weeks,
    unpaid_weeks, overdued_weeks, payments_count, last_paid_at, updated_at
)
SELECT l.id,
       COALESCE(t.collected, 0),
       COALESCE(t.tracks, 0),
       COALESCE(t.paid, 0),
       COALESCE(t.partial, 0),
       COALESCE(t.unpaid, 0),
       COALESCE(t.overdued, 0),
       COALESCE(p.payments, 0),
       p.last_paid_at,
       now()
  FROM public.loans l
  LEFT JOIN (
      SELECT rt.loan_id,
             SUM(rt.total_collected)                          AS collected,
             COUNT(*)::int                                    AS tracks,
             COUNT(*) FILTER (WHERE rt.status = 'PAID')::int    AS paid,
             COUNT(*) FILTER (WHERE rt.status = 'PARTIAL')::int AS partial,
             COUNT(*) FILTER (WHERE rt.status = 'UNPAID')::int  AS unpaid,
             COUNT(*) FILTER (WHERE rt.is_overdued)::int        AS overdued
        FROM public.repayment_tracks rt
       GROUP BY rt.loan_id
  ) t ON t.loan_id = l.id
  LEFT JOIN (
      SELECT pm.loan_id, COUNT(*)::int AS payments, MAX(pm.paid_at) AS last_paid_at
        FROM public.payments pm
       GROUP BY pm.loan_id
  ) p ON p.loan_id = l.id
ON CONFLICT (loan_id) DO UPDATE SET
    collected_amount = EXCLUDED.collected_amount,
    tracks_count     = EXCLUDED.tracks_count,
    paid_weeks       = EXCLUDED.paid_weeks,
    partial_weeks    = EXCLUDED.partial_weeks,
    unpaid_weeks     = EXCLUDED.unpaid_weeks,
    overdued_weeks   = EXCLUDED.overdued_weeks,
    payments_count   = EXCLUDED.payments_count,
    last_paid_at     = EXCLUDED.last_paid_at,
    updated_at       = EXCLUDED.updated_at;

COMMIT;

-- 6. Check (run after the COMMIT; read-only) ---------------------------------------
-- Expect: loans = stats_rows, and mismatches = 0.
SELECT
    (SELECT COUNT(*) FROM public.loans)      AS loans,
    (SELECT COUNT(*) FROM public.loan_stats) AS stats_rows,
    (SELECT COUNT(*)
       FROM public.loans l
       LEFT JOIN public.loan_stats s ON s.loan_id = l.id
      WHERE s.loan_id IS NULL
         OR s.collected_amount <> COALESCE((SELECT SUM(rt.total_collected) FROM public.repayment_tracks rt WHERE rt.loan_id = l.id), 0)
         OR s.tracks_count     <> (SELECT COUNT(*) FROM public.repayment_tracks rt WHERE rt.loan_id = l.id)
         OR s.payments_count   <> (SELECT COUNT(*) FROM public.payments pm WHERE pm.loan_id = l.id)
         OR s.last_paid_at IS DISTINCT FROM (SELECT MAX(pm.paid_at) FROM public.payments pm WHERE pm.loan_id = l.id)
    ) AS mismatches;
