-- An account's calendar and its task writes serialize in this order:
-- calendar advisory lock, task row, then dependent rows. No job is needed.
alter table public.user_settings add column planner_calendar_version bigint not null default 0;
alter table public.user_settings add column monday_deadline time
    check (monday_deadline < time '24:00');
alter table public.task_occurrences add column manual_completed_at timestamptz;
alter table public.task_executions add column planner_binary_retained boolean not null default false;
alter table public.task_executions add constraint planner_binary_retained_check
    check (not planner_binary_retained or (task_kind = 'once' and metric = 'binary' and result_amount = 1));

-- An undated Boolean can be reopened without erasing a protected positive fact.
-- A new completion is a new fact; only one positive record drives the checkbox.
create unique index task_executions_binary_active_uidx on public.task_executions (user_id, task_id)
    where task_kind = 'once' and metric = 'binary' and result_amount = 1 and not planner_binary_retained;
drop index public.task_executions_one_off_completion_uidx;

create table public.planner_calendar_seals (
    user_id uuid not null references auth.users (id) on delete cascade,
    through_week date not null,
    time_zone text not null,
    logical_day_start time not null,
    monday_deadline time,
    primary key (user_id, through_week)
);
alter table public.planner_calendar_seals enable row level security;
revoke all on public.planner_calendar_seals from public, anon, authenticated;
grant select on public.planner_calendar_seals to authenticated;
create policy planner_calendar_seals_owner on public.planner_calendar_seals
    for select to authenticated using ((select auth.uid()) = user_id);

create table public.planner_week_extensions (
    user_id uuid not null references auth.users (id) on delete cascade,
    week_start date not null check (isfinite(week_start) and extract(isodow from week_start) = 1),
    monday_deadline time not null check (monday_deadline < time '24:00'),
    primary key (user_id, week_start)
);
alter table public.planner_week_extensions enable row level security;
revoke all on public.planner_week_extensions from public, anon, authenticated;
grant select on public.planner_week_extensions to authenticated;
create policy planner_week_extensions_owner on public.planner_week_extensions
    for select to authenticated using ((select auth.uid()) = user_id);

revoke insert, update, delete, truncate, trigger on public.user_settings from public, anon, authenticated;

-- v1 has no request UUID. Fingerprint its exact versioned arguments while the
-- task still exists; old clients understand the existing 'unchanged' response.
-- Hard delete retains the original UUID-only tombstone and no command content.
create table public.planner_v1_requests (
    task_id uuid not null references public.tasks (id) on delete cascade,
    intent bytea not null,
    primary key (task_id, intent)
);
alter table public.planner_v1_requests enable row level security;
revoke all on public.planner_v1_requests from public, anon, authenticated;

-- A rejected v1 create can become editable only once its exact intent is
-- proven not to have applied, and its UUID can never subsequently create a task.
create table public.planner_closed_boolean_creates (
    task_id uuid primary key references public.planner_creation_receipts (task_id),
    user_id uuid not null references auth.users (id) on delete cascade,
    intent bytea not null
);
alter table public.planner_closed_boolean_creates enable row level security;
revoke all on public.planner_closed_boolean_creates from public, anon, authenticated;

create function public.planner_week_start(p_day date) returns date
language sql immutable strict set search_path = '' as $$
    select p_day - (extract(isodow from p_day)::integer - 1)
$$;

-- Extensions change admission deadlines, not planner_logical_day.
create function public.planner_week_deadline(
    p_week date, p_zone text, p_boundary time, p_default_grace time, p_week_grace time
) returns timestamptz language sql stable set search_path = '' as $$
    select greatest(
        timezone(p_zone, (p_week + 7) + p_boundary),
        timezone(p_zone, (p_week + 7) + p_default_grace),
        timezone(p_zone, (p_week + 7) + p_week_grace)
    )
$$;

create function public.planner_closed_through(
    p_account uuid, p_at timestamptz, p_zone text, p_boundary time, p_monday_deadline time
) returns date language sql stable security invoker set search_path = '' as $$
    select max(w)
    from (select public.planner_week_start(timezone(p_zone, p_at)::date) as monday) d
    cross join lateral (values (d.monday - 7), (d.monday - 14)) weeks(w)
    left join public.planner_week_extensions x on (x.user_id, x.week_start) = (p_account, w)
    -- Monday-only deadlines ensure the two preceding weeks suffice; all
    -- earlier weeks have already closed even across an offset transition.
    where public.planner_week_deadline(w, p_zone, p_boundary, p_monday_deadline, x.monday_deadline) <= p_at
$$;

create function public.planner_calendar_at(p_account uuid, p_at timestamptz)
returns table (today date, time_zone text, boundary time, closed_through date, version text, monday_deadline time)
language sql stable security invoker set search_path = '' as $$
    select public.planner_logical_day(p_at, z.zone, z.boundary), z.zone, z.boundary,
        greatest(public.planner_closed_through(p_account, p_at, z.zone, z.boundary, s.monday_deadline),
          (select max(cs.through_week) from public.planner_calendar_seals cs where cs.user_id = p_account)),
        coalesce(s.planner_calendar_version, 0)::text, s.monday_deadline
    from (values (1)) seed(n)
    left join public.user_settings s on s.user_id = p_account
    cross join lateral (select coalesce(s.time_zone, 'UTC') as zone,
        coalesce(s.logical_day_start, time '00:00') as boundary) z
    where p_account = (select auth.uid())
$$;

create function public.planner_resolved_week_deadline(
    p_account uuid, p_week date, p_zone text, p_boundary time, p_monday_deadline time
) returns timestamptz language sql stable security invoker set search_path = '' as $$
    select public.planner_week_deadline(p_week,
        coalesce(s.time_zone, p_zone), coalesce(s.logical_day_start, p_boundary),
        case when s.through_week is not null then s.monday_deadline else p_monday_deadline end,
        x.monday_deadline)
    from (values (1)) seed(n)
    left join lateral (
        select cs.through_week, cs.time_zone, cs.logical_day_start, cs.monday_deadline
        from public.planner_calendar_seals cs where cs.user_id = p_account and cs.through_week >= p_week
        order by cs.through_week limit 1
    ) s on true
    left join public.planner_week_extensions x on (x.user_id, x.week_start) = (p_account, p_week)
$$;

create function public.planner_calendar_lock(p_account uuid) returns void
language sql volatile set search_path = '' as $$
    select pg_advisory_xact_lock(hashtextextended('planner:calendar:' || p_account::text, 0))
$$;

create function public.planner_write_time() returns timestamptz
language sql volatile set search_path = '' as $$ select clock_timestamp() $$;

create function public.planner_read_time() returns timestamptz
language sql stable set search_path = '' as $$ select statement_timestamp() $$;

create function public.planner_set_calendar_internal(
    p_account uuid, p_zone text, p_boundary time, p_monday_deadline time, p_version text, p_keep_deadline boolean
)
returns text language plpgsql volatile security definer set search_path = '' as $$
declare c record; at_time timestamptz; deadline time;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() then return 'unavailable'; end if;
    if p_zone is null or p_boundary is null or p_boundary not between time '00:00' and time '04:00'
        or p_monday_deadline >= time '24:00'
        or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_zone) then
        return 'invalid';
    end if;
    perform public.planner_calendar_lock(p_account);
    at_time := public.planner_write_time();
    select * into c from public.planner_calendar_at(p_account, at_time);
    if c.version is distinct from p_version then return 'conflict'; end if;
    deadline := case when p_keep_deadline then c.monday_deadline else p_monday_deadline end;
    if (c.time_zone, c.boundary, c.monday_deadline) is not distinct from (p_zone, p_boundary, deadline)
        then return 'unchanged'; end if;
    if public.planner_closed_through(p_account, at_time, p_zone, p_boundary, deadline) > c.closed_through then
        return 'deadline_passed';
    end if;
    -- Preserve the first policy to seal a week, including empty/unvisited weeks.
    insert into public.planner_calendar_seals
        values (p_account, c.closed_through, c.time_zone, c.boundary, c.monday_deadline)
        on conflict do nothing;
    insert into public.user_settings (user_id, time_zone, logical_day_start, planner_calendar_version, monday_deadline)
        values (p_account, p_zone, p_boundary, 1, deadline)
    on conflict (user_id) do update set time_zone = excluded.time_zone,
        logical_day_start = excluded.logical_day_start,
        planner_calendar_version = public.user_settings.planner_calendar_version + 1,
        monday_deadline = excluded.monday_deadline;
    return 'applied';
end
$$;

create function public.planner_set_calendar(p_account uuid, p_zone text, p_boundary time, p_version text)
returns text language sql volatile security definer set search_path = '' as $$
    select public.planner_set_calendar_internal(p_account, p_zone, p_boundary, null, p_version, true)
$$;

create function public.planner_set_calendar_policy(
    p_account uuid, p_zone text, p_boundary time, p_monday_deadline time, p_version text
) returns text language sql volatile security definer set search_path = '' as $$
    select public.planner_set_calendar_internal(p_account, p_zone, p_boundary, p_monday_deadline, p_version, false)
$$;

create function public.planner_extend_week(p_account uuid, p_week_start date, p_monday_deadline time, p_version text)
returns text language plpgsql volatile security definer set search_path = '' as $$
declare c record; at_time timestamptz; current_extension time; current_deadline timestamptz;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() then return 'unavailable'; end if;
    if p_week_start is null or p_week_start not between date '0001-01-01' and date '9999-12-31'
        or public.planner_week_start(p_week_start) <> p_week_start
        or p_monday_deadline is null or p_monday_deadline >= time '24:00' then return 'invalid'; end if;
    perform public.planner_calendar_lock(p_account);
    at_time := public.planner_write_time();
    select * into c from public.planner_calendar_at(p_account, at_time);
    if c.version is distinct from p_version then return 'conflict'; end if;
    if p_week_start <= c.closed_through then return 'week_closed'; end if;
    select x.monday_deadline into current_extension from public.planner_week_extensions x
        where (x.user_id, x.week_start) = (p_account, p_week_start);
    if current_extension = p_monday_deadline then return 'unchanged'; end if;
    current_deadline := public.planner_week_deadline(p_week_start, c.time_zone, c.boundary, c.monday_deadline, current_extension);
    if p_monday_deadline <= greatest(c.boundary, c.monday_deadline, current_extension)
        or public.planner_week_deadline(p_week_start, c.time_zone, c.boundary, c.monday_deadline, p_monday_deadline)
            <= current_deadline then return 'not_an_extension'; end if;
    insert into public.planner_week_extensions values (p_account, p_week_start, p_monday_deadline)
        on conflict (user_id, week_start) do update set monday_deadline = excluded.monday_deadline;
    insert into public.user_settings (user_id, planner_calendar_version) values (p_account, 1)
        on conflict (user_id) do update set planner_calendar_version = public.user_settings.planner_calendar_version + 1;
    return 'applied';
end
$$;

alter table public.task_executions add constraint planner_execution_owner_task_id_key unique (user_id, task_id, id);

create table public.planner_execution_corrections (
    user_id uuid not null,
    task_id uuid not null,
    execution_id uuid not null,
    sequence bigint not null check (sequence > 0),
    request_id uuid not null,
    change_kind text not null check (change_kind in ('amount', 'date', 'void')),
    old_amount numeric not null, new_amount numeric not null,
    old_day date not null, new_day date not null,
    old_void boolean not null, new_void boolean not null,
    changed_at timestamptz not null,
    reason text not null check (char_length(reason) <= 2000 and reason ~ '[^[:space:]]'),
    primary key (user_id, execution_id, sequence),
    unique (task_id, request_id),
    foreign key (user_id, task_id, execution_id)
        references public.task_executions (user_id, task_id, id) on delete cascade,
    check (isfinite(old_day) and isfinite(new_day)),
    check (not old_void),
    check (case change_kind
        when 'amount' then old_amount <> new_amount and old_day = new_day and not new_void
        when 'date' then old_day <> new_day and old_amount = new_amount and not new_void
        when 'void' then new_void and old_day = new_day and old_amount = new_amount end)
);
alter table public.planner_execution_corrections enable row level security;
revoke all on public.planner_execution_corrections from public, anon, authenticated;
grant select on public.planner_execution_corrections to authenticated;
create policy planner_execution_corrections_owner on public.planner_execution_corrections
    for select to authenticated using ((select auth.uid()) = user_id);

create view public.planner_effective_executions with (security_invoker = true) as
    select e.*, coalesce(c.new_amount, e.result_amount) as effective_amount,
        coalesce(c.new_day, e.logical_day) as effective_day,
        coalesce(c.new_void, false) as voided, c.sequence is not null as corrected
    from public.task_executions e
    left join lateral (
        select a.sequence, a.new_amount, a.new_day, a.new_void
        from public.planner_execution_corrections a
        where (a.user_id, a.execution_id) = (e.user_id, e.id)
        order by a.sequence desc limit 1
    ) c on true;
revoke all on public.planner_effective_executions from public, anon, authenticated;
grant select on public.planner_effective_executions to authenticated;

create function public.planner_lifecycle(
    p_account uuid, p_day date, p_manual boolean, p_through date, p_zone text, p_boundary time, p_monday_deadline time
) returns jsonb language sql stable security invoker set search_path = '' as $$
    select jsonb_build_object(
        'state', case when p_manual then 'completed_manual'
            when w <= p_through then 'closed_auto' else 'open' end,
        'week_start', w, 'week_closed', coalesce(w <= p_through, false),
        'closes_at', public.planner_resolved_week_deadline(p_account, w, p_zone, p_boundary, p_monday_deadline))
    from (select public.planner_week_start(p_day) as w) week
$$;

create function public.planner_week_status(p_account uuid, p_day date)
returns jsonb language sql stable security invoker set search_path = '' as $$
    select public.planner_lifecycle(p_account, p_day, false, c.closed_through, c.time_zone, c.boundary, c.monday_deadline)
        || jsonb_build_object('calendar_version', c.version, 'monday_deadline', c.monday_deadline,
            'week_extension', x.monday_deadline)
    from public.planner_calendar_at(p_account, public.planner_read_time()) c
    left join public.planner_week_extensions x on (x.user_id, x.week_start) = (p_account, public.planner_week_start(p_day))
    where p_day between date '0001-01-01' and date '9999-12-31'
$$;

-- Keep the original mutation implementations private; all supported calls now
-- enter through the guarded signatures below. No client flag enables a bypass.
alter function public.planner_mutate(uuid, text, uuid, text, text, date, uuid)
    rename to planner_mutate_v1_legacy;
alter function public.planner_mutate_v2(uuid, text, uuid, uuid, text, jsonb)
    rename to planner_mutate_v2_legacy;
revoke all on function public.planner_mutate_v1_legacy(uuid, text, uuid, text, text, date, uuid),
    public.planner_mutate_v2_legacy(uuid, text, uuid, uuid, text, jsonb) from public, anon, authenticated;

create function public.planner_mutate(
    p_account uuid, p_action text, p_task_id uuid, p_version text default null,
    p_title text default null, p_day date default null, p_execution_id uuid default null
) returns text language plpgsql volatile security definer set search_path = '' as $$
declare
    t public.tasks%rowtype; o public.task_occurrences%rowtype; e public.task_executions%rowtype;
    c record; at_time timestamptz; fact_day date; intent_hash bytea; result text;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() or p_task_id is null then return 'unavailable'; end if;
    if p_action is null or p_action not in ('create', 'resume_create', 'repair', 'rename', 'assign',
        'archive', 'restore', 'delete', 'complete', 'undo')
        or (p_day is not null and p_day not between date '0001-01-01' and date '9999-12-31') then return 'invalid'; end if;
    if p_action = 'create' and (p_title is null or p_title !~ '[^[:space:]]') then return 'invalid'; end if;
    perform public.planner_calendar_lock(p_account);
    select * into t from public.tasks where (user_id, id) = (p_account, p_task_id) for update;
    intent_hash := sha256(convert_to(jsonb_build_array(p_action, p_version, p_title,
        p_day, p_execution_id)::text, 'UTF8'));
    if exists (select 1 from public.planner_v1_requests r where (r.task_id, r.intent) = (t.id, intent_hash)) then
        return 'unchanged';
    end if;
    if t.id is null and p_action = 'create' and exists (
        select 1 from public.planner_closed_boolean_creates r
        where (r.task_id, r.user_id, r.intent) = (p_task_id, p_account, intent_hash)
    ) then return 'week_closed'; end if;
    if t.id is not null and (t.kind <> 'once' or t.metric <> 'binary') then return 'unavailable'; end if;
    select * into o from public.task_occurrences
        where (user_id, task_id) = (p_account, p_task_id) and schedule_id is null;
    select * into e from public.task_executions
        where (user_id, task_id) = (p_account, p_task_id) and task_kind = 'once' and metric = 'binary'
          and result_amount = 1 and not planner_binary_retained;
    -- v1 acknowledges its already-persisted execution ID, without rewriting it.
    if p_action = 'complete' and p_execution_id is not null and exists (
        select 1 from public.task_executions x where (x.user_id, x.task_id, x.id) = (p_account, p_task_id, p_execution_id)
            and x.task_kind = 'once' and x.metric = 'binary' and x.result_amount = 1
    ) then return 'unchanged'; end if;
    if (t.id is null and (p_action <> 'create' or exists (
        select 1 from public.planner_creation_receipts r where r.task_id = p_task_id
    ))) or (t.id is not null and (p_action = 'create' or (p_action = 'resume_create' and o.id is not null))) then
        return public.planner_mutate_v1_legacy(p_account, p_action, p_task_id, p_version, p_title, p_day, p_execution_id);
    end if;
    at_time := public.planner_write_time();
    select * into c from public.planner_calendar_at(p_account, at_time);
    if p_action = 'create' and public.planner_week_start(p_day) <= c.closed_through then
        insert into public.planner_creation_receipts (task_id) values (p_task_id) on conflict do nothing;
        if not found then return 'creation_consumed'; end if;
        insert into public.planner_closed_boolean_creates values (p_task_id, p_account, intent_hash);
        return 'week_closed';
    end if;
    if (p_action not in ('archive', 'restore') and public.planner_week_start(o.planned_day) <= c.closed_through)
        or ((p_action in ('create', 'assign') or (p_action in ('resume_create', 'repair') and o.id is null))
            and public.planner_week_start(p_day) <= c.closed_through) then return 'week_closed'; end if;
    if p_action = 'delete' and exists (
        select 1 from public.planner_effective_executions x
        where (x.user_id, x.task_id) = (p_account, p_task_id)
          and (x.corrected or public.planner_week_start(x.logical_day) <= c.closed_through)
    ) then return 'week_closed'; end if;
    if e.id is not null and p_action in ('rename', 'assign', 'repair', 'resume_create', 'delete') then
        return 'manual_completed';
    end if;
    if p_action not in ('complete', 'undo', 'assign') then
        result := public.planner_mutate_v1_legacy(p_account, p_action, p_task_id, p_version, p_title, p_day, p_execution_id);
        if result = 'applied' and p_action <> 'delete' then
            insert into public.planner_v1_requests values (p_task_id, intent_hash);
        end if;
        return result;
    end if;
    if t.archived_at is not null or p_version is distinct from t.planner_version::text then return 'conflict'; end if;
    if p_action <> 'undo' and o.id is not null and (o.metric, o.target_min, o.target_max)
        is distinct from (t.metric, t.target_min, t.target_max) then return 'incompatible_snapshot'; end if;
    if p_action = 'undo' then
        if e.id is null or e.id is distinct from p_execution_id then return 'conflict'; end if;
        if public.planner_week_start(e.logical_day) <= c.closed_through or exists (
            select 1 from public.planner_execution_corrections a where (a.user_id, a.execution_id) = (p_account, e.id)
        ) then
            update public.task_executions set planner_binary_retained = true where id = e.id;
        else
            delete from public.task_executions where id = e.id;
        end if;
    elsif p_action = 'assign' then
        if o.id is null then return 'conflict'; end if;
        if p_day is not distinct from o.planned_day then return 'unchanged'; end if;
        update public.task_occurrences set planned_day = p_day,
            planned_time = case when p_day is not null then planned_time end where id = o.id;
    else
        if o.id is null or e.id is not null or p_execution_id is null then return 'conflict'; end if;
        if exists (select 1 from public.planner_execution_receipts r
            where (r.task_id, r.execution_id) = (p_task_id, p_execution_id)) then return 'conflict'; end if;
        if (p_day is null and o.planned_day is not null and o.planned_day <> c.today)
            or p_day > c.today or (p_day <> c.today and (o.planned_day is null or o.planned_day = c.today)) then
            return 'choose_day:' || to_char(c.today, 'YYYY-MM-DD');
        end if;
        fact_day := coalesce(p_day, c.today);
        if public.planner_week_start(fact_day) <= c.closed_through then return 'week_closed'; end if;
        insert into public.task_executions (id, user_id, task_id, occurrence_id, metric, result_amount,
            logical_day, performed_at, created_at)
        values (p_execution_id, p_account, p_task_id, o.id, 'binary', 1, fact_day,
            case when fact_day = c.today then at_time end, at_time);
    end if;
    update public.tasks set planner_version = planner_version + 1 where id = t.id;
    insert into public.planner_v1_requests values (t.id, intent_hash);
    return 'applied';
exception when unique_violation then return 'conflict';
end
$$;

create function public.planner_mutate_v2(
    p_account uuid, p_action text, p_task_id uuid, p_request_id uuid,
    p_version text default null, p_payload jsonb default '{}'::jsonb
) returns text language plpgsql volatile security definer set search_path = '' as $$
declare
    t public.tasks%rowtype; o public.task_occurrences%rowtype;
    e public.planner_effective_executions%rowtype;
    c record; at_time timestamptz; requested_day date; fact_day date;
    exec_id uuid; previous bytea; intent bytea; amount numeric; correction_reason text; correction_kind text;
    protected_plan boolean; protected_fact boolean;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() or p_task_id is null then return 'unavailable'; end if;
    if p_request_id is null or p_action is null or p_action not in ('create', 'repair', 'rename', 'assign',
        'archive', 'restore', 'delete', 'configure', 'configure_plan_goal', 'correct_goal',
        'add_execution', 'edit_execution', 'delete_execution', 'complete_manual', 'reopen', 'correct_execution')
        or p_payload is null or jsonb_typeof(p_payload) <> 'object' or octet_length(p_payload::text) > 16384 then
        return 'invalid';
    end if;
    perform public.planner_calendar_lock(p_account);
    select * into t from public.tasks where (user_id, id) = (p_account, p_task_id) for update;
    if t.id is not null and (t.kind <> 'once' or t.metric not in ('binary', 'count')) then return 'unavailable'; end if;
    intent := sha256(convert_to(jsonb_build_array(p_action, p_version, p_payload)::text, 'UTF8'));
    select r.intent into previous from public.planner_quantity_requests r
        where (r.task_id, r.request_id) = (t.id, p_request_id);
    if found then return case when previous = intent then 'replayed' else 'request_conflict' end; end if;
    if (t.id is null and (p_action <> 'create' or exists (
        select 1 from public.planner_creation_receipts r where r.task_id = p_task_id
    ))) or (t.id is not null and p_action = 'create') then
        return case when p_action = 'create' then 'creation_consumed' else 'unavailable' end;
    end if;
    if p_action in ('create', 'repair', 'assign', 'add_execution', 'edit_execution', 'correct_execution')
        and p_payload->>'day' is not null then
        if jsonb_typeof(p_payload->'day') is distinct from 'string' or p_payload->>'day' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
            return 'invalid';
        end if;
        requested_day := (p_payload->>'day')::date;
        if requested_day not between date '0001-01-01' and date '9999-12-31' then return 'invalid'; end if;
    end if;
    select * into o from public.task_occurrences where (user_id, task_id) = (p_account, p_task_id) and schedule_id is null;
    at_time := public.planner_write_time();
    select * into c from public.planner_calendar_at(p_account, at_time);
    protected_plan := coalesce(public.planner_week_start(o.planned_day) <= c.closed_through, false);
    if p_action not in ('archive', 'restore', 'correct_execution') and protected_plan then return 'week_closed'; end if;
    if (p_action in ('create', 'assign') or (p_action = 'repair' and o.id is null))
        and public.planner_week_start(requested_day) <= c.closed_through then return 'week_closed'; end if;
    if t.id is not null and p_version is distinct from t.planner_version::text then return 'conflict'; end if;
    if p_action = 'delete' and exists (
        select 1 from public.planner_effective_executions x where (x.user_id, x.task_id) = (p_account, p_task_id)
          and (x.corrected or public.planner_week_start(x.logical_day) <= c.closed_through)
    ) then return 'week_closed'; end if;
    if p_action in ('add_execution', 'edit_execution', 'delete_execution', 'correct_execution') then
        exec_id := (p_payload->>'execution_id')::uuid;
        if exec_id is null then return 'invalid'; end if;
        select * into e from public.planner_effective_executions where (user_id, task_id, id) = (p_account, p_task_id, exec_id);
        protected_fact := e.corrected or public.planner_week_start(e.logical_day) <= c.closed_through;
        if p_action in ('edit_execution', 'delete_execution') and protected_fact then return 'week_closed'; end if;
        if p_action in ('add_execution', 'edit_execution') then
            fact_day := case when p_payload->>'day_intent' = 'today' then c.today else requested_day end;
            if public.planner_week_start(requested_day) <= c.closed_through
                or public.planner_week_start(fact_day) <= c.closed_through then return 'week_closed'; end if;
        end if;
    end if;
    if p_action not in ('archive', 'restore', 'correct_execution', 'reopen') and (
        o.manual_completed_at is not null or (t.metric = 'binary' and exists (
            select 1 from public.task_executions x where (x.user_id, x.task_id) = (p_account, p_task_id)
              and x.metric = 'binary' and x.task_kind = 'once' and x.result_amount = 1 and not x.planner_binary_retained
        ))
    ) then return 'manual_completed'; end if;
    if p_action in ('complete_manual', 'reopen', 'correct_execution') then
        if p_action = 'correct_execution' then
            if e.id is null or e.metric <> t.metric then return 'unavailable'; end if;
            if not (protected_plan or coalesce(protected_fact, false)) then return 'not_historical'; end if;
            if e.voided then return 'invalid'; end if;
            correction_reason := regexp_replace(p_payload->>'reason', '^[[:space:]]+|[[:space:]]+$', '', 'g');
            correction_kind := p_payload->>'change_kind';
            if jsonb_typeof(p_payload->'reason') is distinct from 'string'
                or nullif(correction_reason, '') is null or char_length(correction_reason) > 2000
                or correction_kind is null or correction_kind not in ('amount', 'date', 'void') then return 'invalid'; end if;
            amount := e.effective_amount;
            fact_day := e.effective_day;
            if correction_kind = 'amount' then
                amount := public.planner_parse_quantity(p_payload->'amount');
                if amount is null or not public.planner_valid_amount(amount, e.metric)
                    or amount = e.effective_amount then return 'invalid'; end if;
            elsif correction_kind = 'date' then
                if requested_day is null or requested_day > c.today or requested_day = e.effective_day then return 'invalid'; end if;
                fact_day := requested_day;
            end if;
            insert into public.planner_execution_corrections
                (user_id, task_id, execution_id, sequence, request_id, change_kind, old_amount, new_amount,
                    old_day, new_day, old_void, new_void, changed_at, reason)
            select p_account, p_task_id, e.id, coalesce(max(a.sequence), 0) + 1, p_request_id, correction_kind,
                e.effective_amount, amount, e.effective_day, fact_day, false, correction_kind = 'void', at_time, correction_reason
            from public.planner_execution_corrections a where (a.user_id, a.execution_id) = (p_account, e.id);
        else
            if t.archived_at is not null then return 'conflict'; end if;
            if t.metric <> 'count' or o.id is null then return 'unavailable'; end if;
            if (p_action = 'reopen') = (o.manual_completed_at is null) then return 'unchanged'; end if;
            update public.task_occurrences set manual_completed_at =
                case when p_action = 'complete_manual' then at_time end where id = o.id;
        end if;
        update public.tasks set planner_version = planner_version + 1 where id = t.id;
        insert into public.planner_quantity_requests values (p_task_id, p_request_id, intent);
        return 'applied';
    end if;
    if p_action in ('add_execution', 'edit_execution', 'delete_execution') then
        -- Use the same server instant for admission, 'today', and timestamps.
        -- The original JSON intent is still the receipt key, including for
        -- requests persisted by clients before this migration.
        if t.metric <> 'count' then return 'unavailable'; end if;
        if t.archived_at is not null then return 'conflict'; end if;
        if o.id is null or o.metric <> 'count' or t.quantity_unit_id is null
            or o.quantity_unit_id is distinct from t.quantity_unit_id or exists (
                select 1 from public.task_executions x where (x.user_id, x.task_id) = (p_account, p_task_id)
                  and (x.occurrence_id, x.metric, x.quantity_unit_id) is distinct from (o.id, 'count'::text, t.quantity_unit_id)
            ) then return 'incompatible_snapshot'; end if;
        if p_action <> 'delete_execution' then
            amount := public.planner_parse_quantity(p_payload->'amount');
            if amount is null or requested_day is null
                or (p_payload ? 'day_intent' and p_payload->>'day_intent' is distinct from 'today') then return 'invalid'; end if;
            if fact_day > c.today then return 'choose_day:' || to_char(c.today, 'YYYY-MM-DD'); end if;
        end if;
        if p_action = 'add_execution' then
            if exists (select 1 from public.planner_execution_receipts r
                where (r.task_id, r.execution_id) = (p_task_id, exec_id)) then return 'execution_consumed'; end if;
            insert into public.task_executions (id, user_id, task_id, occurrence_id, metric, result_amount,
                logical_day, performed_at, created_at)
            values (exec_id, p_account, p_task_id, o.id, 'count', amount, fact_day,
                case when fact_day = c.today then at_time end, at_time);
        elsif e.id is null then return 'conflict';
        elsif p_action = 'edit_execution' then
            update public.task_executions set result_amount = amount, logical_day = fact_day,
                performed_at = case when fact_day = e.logical_day then e.performed_at end where id = e.id;
        else
            delete from public.task_executions where id = e.id;
        end if;
        update public.tasks set planner_version = planner_version + 1 where id = t.id;
        insert into public.planner_quantity_requests values (p_task_id, p_request_id, intent);
        return 'applied';
    end if;
    return public.planner_mutate_v2_legacy(p_account, p_action, p_task_id, p_request_id, p_version, p_payload);
exception
    when invalid_parameter_value or invalid_text_representation or invalid_datetime_format or datetime_field_overflow
        then return 'invalid';
    when unique_violation then return 'conflict';
end
$$;

create or replace function public.planner_load(p_account uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
    select jsonb_build_object('logical_day', c.today,
        'server_now', public.planner_read_time(), 'oldest_open_week', c.closed_through + 7,
        'next_close_at', public.planner_resolved_week_deadline(p_account, c.closed_through + 7, c.time_zone, c.boundary, c.monday_deadline),
        'settings', jsonb_build_object('time_zone', c.time_zone, 'logical_day_start', c.boundary,
            'planner_calendar_version', c.version, 'monday_deadline', c.monday_deadline),
        'items', coalesce((
            select jsonb_agg(
                (to_jsonb(t) - '{quantity_unit_id,quantity_unit_label,quantity_step}'::text[]) ||
                jsonb_build_object('planner_version', t.planner_version::text,
                    'occurrence', to_jsonb(o) - '{quantity_unit_id,quantity_unit_label,manual_completed_at}'::text[],
                    'execution', to_jsonb(e) - '{quantity_unit_id,quantity_unit_label,planner_binary_retained}'::text[],
                    'snapshot_compatible', o.id is null or (o.metric, o.target_min, o.target_max) =
                        (t.metric, t.target_min, t.target_max),
                    'lifecycle', public.planner_lifecycle(t.user_id, o.planned_day, e.id is not null,
                        c.closed_through, c.time_zone, c.boundary, c.monday_deadline),
                    'execution_count', facts.n::text, 'effective_result', facts.positive,
                    'result_corrected', facts.corrected, 'protected_history', facts.protected)
                order by t.created_at, t.id)
            from public.tasks t
            left join public.task_occurrences o on (o.user_id, o.task_id) = (t.user_id, t.id) and o.schedule_id is null
            left join public.task_executions e on (e.user_id, e.task_id) = (t.user_id, t.id)
                and e.task_kind = 'once' and e.metric = 'binary' and e.result_amount = 1 and not e.planner_binary_retained
            cross join lateral (
                select count(*) as n,
                    coalesce(bool_or(x.effective_amount = 1 and not x.voided), false) as positive,
                    coalesce(bool_or(x.corrected), false) as corrected,
                    coalesce(bool_or(x.corrected or public.planner_week_start(x.logical_day) <= c.closed_through), false) as protected
                from public.planner_effective_executions x where (x.user_id, x.task_id) = (t.user_id, t.id)
                    and x.metric = 'binary'
            ) facts
            where t.user_id = p_account and t.kind = 'once' and t.metric = 'binary'
        ), '[]'::jsonb))
    from public.planner_calendar_at(p_account, public.planner_read_time()) c
$$;

create or replace function public.planner_load_v2(p_account uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
    with legacy as (select public.planner_load(p_account) as doc),
    quantity as (
        select to_jsonb(t) || jsonb_build_object(
            'planner_version', t.planner_version::text,
            'target_min', trim_scale(t.target_min)::text, 'target_max', trim_scale(t.target_max)::text,
            'quantity_step', trim_scale(t.quantity_step)::text,
            'occurrence', case when o.id is not null then (to_jsonb(o) - 'manual_completed_at') || jsonb_build_object(
                'target_min', trim_scale(o.target_min)::text, 'target_max', trim_scale(o.target_max)::text,
                'goal_override', case when g.occurrence_id is not null then jsonb_build_object(
                    'target_min', trim_scale(g.target_min)::text, 'target_max', trim_scale(g.target_max)::text,
                    'corrected_at', g.corrected_at) end) end,
            'lifecycle', public.planner_lifecycle(t.user_id, o.planned_day, o.manual_completed_at is not null,
                c.closed_through, c.time_zone, c.boundary, c.monday_deadline),
            'snapshot_compatible', t.quantity_unit_id is not null and
                (o.id is null or (o.metric = 'count' and o.quantity_unit_id = t.quantity_unit_id)) and not agg.incompatible,
            'execution_count', agg.n::text, 'history_count', agg.history_n::text,
            'result_total', case when not agg.incompatible then trim_scale(agg.total)::text end,
            'single_execution_id', case when agg.n = 1 and not agg.incompatible then agg.first_id end,
            'result_corrected', agg.corrected, 'protected_history', agg.protected,
            'has_dependencies', g.occurrence_id is not null or exists (
                select 1 from public.notes n where (n.user_id, n.task_id) = (t.user_id, t.id))
        ) as item
        from public.planner_calendar_at(p_account, public.planner_read_time()) c
        join public.tasks t on t.user_id = p_account
        left join public.task_occurrences o on (o.user_id, o.task_id) = (t.user_id, t.id) and o.schedule_id is null
        left join public.planner_quantity_goal_overrides g
            on (g.user_id, g.task_id, g.occurrence_id) = (o.user_id, o.task_id, o.id)
        cross join lateral (
            select count(*) filter (where not e.voided) as n, count(*) as history_n,
                sum(e.effective_amount) filter (where ok.matches and not e.voided) as total,
                coalesce(bool_or(not ok.matches), false) as incompatible,
                min(e.id::text) filter (where not e.voided) as first_id,
                coalesce(bool_or(e.corrected), false) as corrected,
                coalesce(bool_or(e.corrected or public.planner_week_start(e.logical_day) <= c.closed_through), false) as protected
            from public.planner_effective_executions e
            cross join lateral (select o.id is not null and e.metric = 'count'
                and e.occurrence_id is not distinct from o.id and e.quantity_unit_id is not null
                and e.quantity_unit_id is not distinct from t.quantity_unit_id as matches) ok
            where (e.user_id, e.task_id) = (t.user_id, t.id)
        ) agg
        where t.kind = 'once' and t.metric = 'count'
    )
    select case when doc is not null then doc || jsonb_build_object(
        'settings', (doc->'settings') || jsonb_build_object(
            'quantity_history_mode', coalesce(pref.history_mode, 'simple'),
            'quantity_history_version', coalesce(pref.history_version, 0)::text),
        'items', coalesce((
            select jsonb_agg(item order by (item->>'created_at')::timestamptz, item->>'id') from (
                select b || jsonb_build_object(
                    'has_executions', exists (
                        select 1 from public.task_executions e where e.user_id = p_account and e.task_id = (b->>'id')::uuid),
                    'has_dependencies', exists (
                        select 1 from public.notes n where n.user_id = p_account and n.task_id = (b->>'id')::uuid)
                ) as item from jsonb_array_elements(doc->'items') b
                union all select item from quantity
            ) rows
        ), '[]'::jsonb)) end
    from legacy left join public.planner_quantity_preferences pref on pref.user_id = p_account
$$;

create function public.planner_execution_history(
    p_account uuid, p_task_id uuid, p_version text, p_offset integer default 0, p_execution_id uuid default null
) returns jsonb language sql stable security invoker set search_path = '' as $$
    select case when t.planner_version::text is distinct from p_version then jsonb_build_object('status', 'conflict')
        else jsonb_build_object('status', 'ok', 'rows', coalesce((
            select jsonb_agg(h.doc order by h.effective_day desc, h.created_at desc, h.id desc)
            from (
                select jsonb_build_object(
                    'id', x.id, 'user_id', x.user_id, 'task_id', x.task_id, 'task_kind', x.task_kind,
                    'occurrence_id', x.occurrence_id, 'metric', x.metric,
                    'quantity_unit_id', x.quantity_unit_id, 'quantity_unit_label', x.quantity_unit_label,
                    'result_amount', trim_scale(x.effective_amount)::text, 'logical_day', x.effective_day,
                    'performed_at', case when x.effective_day = x.logical_day then x.performed_at end,
                    'created_at', x.created_at, 'voided', x.voided, 'corrected', x.corrected,
                    'historical', x.corrected or coalesce(public.planner_week_start(o.planned_day) <= c.closed_through, false)
                        or public.planner_week_start(x.logical_day) <= c.closed_through,
                    'corrections', coalesce((
                        select jsonb_agg(jsonb_build_object('sequence', a.sequence::text, 'request_id', a.request_id,
                            'change_kind', a.change_kind, 'old_amount', trim_scale(a.old_amount)::text,
                            'new_amount', trim_scale(a.new_amount)::text, 'old_day', a.old_day, 'new_day', a.new_day,
                            'old_void', a.old_void, 'new_void', a.new_void, 'changed_at', a.changed_at, 'reason', a.reason)
                            order by a.sequence)
                        from public.planner_execution_corrections a where (a.user_id, a.execution_id) = (x.user_id, x.id)
                    ), '[]'::jsonb)
                ) as doc, x.effective_day, x.created_at, x.id
                from public.planner_effective_executions x
                where (x.user_id, x.task_id, x.metric) = (t.user_id, t.id, t.metric)
                    and (t.metric = 'binary' or (x.occurrence_id, x.quantity_unit_id) = (o.id, t.quantity_unit_id))
                    and (p_execution_id is null or x.id = p_execution_id)
                order by x.effective_day desc, x.created_at desc, x.id desc
                offset greatest(0, coalesce(p_offset, 0)) limit 51
            ) h
        ), '[]'::jsonb)) end
    from public.planner_calendar_at(p_account, public.planner_read_time()) c
    join public.tasks t on t.user_id = p_account and t.id = p_task_id
    left join public.task_occurrences o on (o.user_id, o.task_id) = (t.user_id, t.id) and o.schedule_id is null
    where t.kind = 'once' and t.metric in ('binary', 'count')
        and (t.metric = 'binary' or (o.metric = 'count' and o.quantity_unit_id = t.quantity_unit_id))
$$;

create or replace function public.planner_quantity_history(
    p_account uuid, p_task_id uuid, p_version text, p_offset integer default 0, p_execution_id uuid default null
) returns jsonb language sql stable security invoker set search_path = '' as $$
    select public.planner_execution_history(p_account, p_task_id, p_version, p_offset, p_execution_id)
    from public.tasks t where (t.user_id, t.id) = (p_account, p_task_id) and t.metric = 'count'
$$;

revoke all on function public.planner_calendar_lock(uuid), public.planner_set_calendar(uuid, text, time, text),
    public.planner_set_calendar_internal(uuid, text, time, time, text, boolean),
    public.planner_set_calendar_policy(uuid, text, time, time, text),
    public.planner_extend_week(uuid, date, time, text), public.planner_week_status(uuid, date),
    public.planner_write_time(), public.planner_read_time(),
    public.planner_week_start(date), public.planner_week_deadline(date, text, time, time, time),
    public.planner_closed_through(uuid, timestamptz, text, time, time), public.planner_calendar_at(uuid, timestamptz),
    public.planner_resolved_week_deadline(uuid, date, text, time, time),
    public.planner_lifecycle(uuid, date, boolean, date, text, time, time),
    public.planner_mutate(uuid, text, uuid, text, text, date, uuid),
    public.planner_mutate_v2(uuid, text, uuid, uuid, text, jsonb),
    public.planner_execution_history(uuid, uuid, text, integer, uuid)
from public, anon, authenticated;
grant execute on function public.planner_week_start(date), public.planner_week_deadline(date, text, time, time, time),
    public.planner_read_time(),
    public.planner_closed_through(uuid, timestamptz, text, time, time), public.planner_calendar_at(uuid, timestamptz),
    public.planner_resolved_week_deadline(uuid, date, text, time, time),
    public.planner_lifecycle(uuid, date, boolean, date, text, time, time),
    public.planner_set_calendar(uuid, text, time, text),
    public.planner_set_calendar_policy(uuid, text, time, time, text),
    public.planner_extend_week(uuid, date, time, text), public.planner_week_status(uuid, date),
    public.planner_mutate(uuid, text, uuid, text, text, date, uuid),
    public.planner_mutate_v2(uuid, text, uuid, uuid, text, jsonb),
    public.planner_execution_history(uuid, uuid, text, integer, uuid)
to authenticated;
