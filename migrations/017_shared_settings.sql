-- 017: shared app settings (docs: "Shared app settings backend spec")
-- Safe to run more than once. Run it right after deploying the settings code:
-- until it runs, the API uses the default for every setting, including limits
-- (₹500 minimum principal, 20% maximum fee) instead of the saved loan_limits.
-- After it runs, the loan_limits row is unused and can be deleted.

-- 1. The settings record. Copies the limits a super admin already saved; every
--    other group is left out, so the API fills it with the default (same as today).
INSERT INTO public.app_settings (key, value, updated_by, updated_at)
SELECT 'settings',
       jsonb_build_object('version', 1, 'limits', COALESCE(l.value, '{}'::jsonb)),
       l.updated_by,
       now()
FROM (SELECT 1) AS one
LEFT JOIN public.app_settings l ON l.key = 'loan_limits'
ON CONFLICT (key) DO NOTHING;

-- 2. Nightly job: flip a loan to OVERDUE only after the term AND
--    settings.schedule.overdue_grace_weeks have passed. With the default grace
--    of 0 this is exactly the previous behaviour. Only the two marked parts
--    (v_grace_weeks and the overdue date) differ from the current function.
CREATE OR REPLACE FUNCTION public.mark_unpaid_tracks()
 RETURNS TABLE(tracks_inserted integer, loans_flipped integer)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_today  date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
    -- settings.schedule.overdue_grace_weeks; 0 (the old behaviour) when unset
    v_grace_weeks integer := COALESCE((
        SELECT (value -> 'schedule' ->> 'overdue_grace_weeks')::integer
        FROM public.app_settings WHERE key = 'settings'
    ), 0);
    v_tracks integer;
    v_loans  integer;
BEGIN
    -- 1. Create UNPAID tracks for every past week that has no row yet.
    --    Weeks beyond total_weeks get is_overdued = true.
    INSERT INTO public.repayment_tracks
        (loan_id, week_number, total_collected, target_amount, status, is_overdued)
    SELECT
        l.id,
        w.week_number,
        0,
        l.weekly_payable_amount,
        'UNPAID'::public.payment_status,
        w.week_number > l.total_weeks
    FROM public.loans l
    CROSS JOIN LATERAL generate_series(
        1,
        (v_today - (l.issued_at AT TIME ZONE 'Asia/Kolkata')::date) / 7
    ) AS w(week_number)
    WHERE l.status IN ('ACTIVE'::public.loan_status, 'OVERDUE'::public.loan_status)
    ON CONFLICT (loan_id, week_number) DO NOTHING;

    GET DIAGNOSTICS v_tracks = ROW_COUNT;

    -- 2. Flip loans whose term has ended with money still owed, and write one
    --    audit row per flipped loan in the same statement (actor = System).
    WITH flipped AS (
        UPDATE public.loans l
        SET status = 'OVERDUE'::public.loan_status,
            updated_at = now()
        WHERE l.status = 'ACTIVE'::public.loan_status
          AND v_today >= (l.issued_at AT TIME ZONE 'Asia/Kolkata')::date
                         + (l.total_weeks + v_grace_weeks) * 7
          AND COALESCE((
                SELECT SUM(rt.total_collected)
                FROM public.repayment_tracks rt
                WHERE rt.loan_id = l.id
              ), 0) < l.total_payable_amount
        RETURNING l.id, l.owning_admin_id, l.total_payable_amount
    )
    INSERT INTO public.audit_logs
        (actor_id, action, entity_type, entity_id, owning_admin_id,
         old_value, new_value, meta)
    SELECT
        NULL,
        'LOAN_STATUS_CHANGED',
        'LOAN',
        f.id,
        f.owning_admin_id,
        jsonb_build_object('status', 'ACTIVE'),
        jsonb_build_object('status', 'OVERDUE'),
        jsonb_build_object(
            'actor_type', 'SYSTEM',
            'source', 'NIGHTLY_JOB',
            'job', 'mark_unpaid_tracks',
            'reason', 'TERM_ENDED_WITH_BALANCE',
            'outstanding_amount', f.total_payable_amount - COALESCE((
                SELECT SUM(rt.total_collected)
                FROM public.repayment_tracks rt
                WHERE rt.loan_id = f.id
            ), 0)
        )
    FROM flipped f;

    GET DIAGNOSTICS v_loans = ROW_COUNT;

    RETURN QUERY SELECT v_tracks, v_loans;
END;
$function$;
