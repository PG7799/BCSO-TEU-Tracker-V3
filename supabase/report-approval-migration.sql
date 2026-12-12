-- ============================================================
-- TEU REPORT DETAILS + ADMIN APPROVAL WORKFLOW
-- Safe to run on the existing BCSO TEU database.
-- Existing reports are grandfathered as approved; new reports
-- default to pending approval.
-- ============================================================

alter table public.teu_events
  add column if not exists approval_status text not null default 'approved';

alter table public.teu_events
  alter column approval_status set default 'pending';

alter table public.teu_events
  add column if not exists approved_at timestamptz;

alter table public.teu_events
  add column if not exists approved_by uuid references auth.users(id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'teu_events_approval_status_check'
      and conrelid = 'public.teu_events'::regclass
  ) then
    alter table public.teu_events
      add constraint teu_events_approval_status_check
      check (approval_status in ('pending','approved','rejected'));
  end if;
end $$;

update public.teu_events
set approved_at = created_at
where approval_status = 'approved'
  and approved_at is null;

create index if not exists teu_events_approval_month_idx
  on public.teu_events(month_start, approval_status, created_at desc);

drop policy if exists "TEU admins can approve reports" on public.teu_events;
create policy "TEU admins can approve reports"
on public.teu_events
for update
to authenticated
using (
  exists (select 1 from public.teu_admins where user_id = auth.uid())
  or lower(coalesce(auth.jwt() ->> 'email','')) in (
    'lc0628339@gmail.com',
    'masterdevv27@gmail.com',
    'ksickler1203@gmail.com'
  )
)
with check (
  exists (select 1 from public.teu_admins where user_id = auth.uid())
  or lower(coalesce(auth.jwt() ->> 'email','')) in (
    'lc0628339@gmail.com',
    'masterdevv27@gmail.com',
    'ksickler1203@gmail.com'
  )
);

create or replace view public.teu_monthly_member_reports as
select
  r.id as roster_id, r.callsign, r.name, r.rank, r.subdivision_rank,
  r.active, count(e.id)::integer as monthly_reports, r.certifications
from public.teu_roster r
left join public.teu_events e
  on lower(e.member) = lower(r.callsign)
  and e.month_start = date_trunc('month', current_date)::date
  and e.approval_status = 'approved'
group by
  r.id, r.callsign, r.name, r.rank, r.subdivision_rank,
  r.certifications, r.active;

do $$
begin
  alter publication supabase_realtime add table public.teu_events;
exception when duplicate_object then null;
end $$;


-- Require a bodycam evidence URL on new activity reports.
-- Existing reports are preserved and may remain without a link.
ALTER TABLE public.teu_events
ADD COLUMN IF NOT EXISTS bodycam_url text;


-- Enable administrator denial of pending reports with an audit trail.
alter table public.teu_events
  add column if not exists rejected_at timestamptz;

alter table public.teu_events
  add column if not exists rejected_by uuid references auth.users(id) on delete set null;

alter table public.teu_events
  drop constraint if exists teu_events_approval_status_check;

alter table public.teu_events
  add constraint teu_events_approval_status_check
  check (approval_status in ('pending','approved','rejected'));

create index if not exists teu_events_rejected_month_idx
  on public.teu_events(month_start, approval_status, created_at desc);


-- Allow authenticated TEU administrators to file reports for active roster
-- members. Reports filed by admins are marked approved by the application.
drop policy if exists "TEU admins can insert reports" on public.teu_events;
create policy "TEU admins can insert reports"
on public.teu_events
for insert
to authenticated
with check (
  (
    exists (select 1 from public.teu_admins where user_id = auth.uid())
    or lower(coalesce(auth.jwt() ->> 'email','')) in (
      'lc0628339@gmail.com',
      'masterdevv27@gmail.com',
      'ksickler1203@gmail.com'
    )
  )
  and exists (
    select 1 from public.teu_roster r
    where lower(r.callsign) = lower(member)
      and r.active = true
  )
  and month_start = date_trunc('month', activity_date)::date
  and approval_status = 'approved'
  and approved_by = auth.uid()
);
