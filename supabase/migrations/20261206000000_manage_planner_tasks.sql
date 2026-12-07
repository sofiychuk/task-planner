alter table public.tasks
    add column archived_at timestamptz,
    add column planner_version bigint not null default 0;

-- The original multi-column CHECK has a generated name. Match its definition,
-- not the order of the unnamed constraints.
do $$
declare
    constraint_name text;
begin
    select c.conname into strict constraint_name
      from pg_catalog.pg_constraint as c
     where c.conrelid = 'public.task_occurrences'::regclass and c.contype = 'c'
       and pg_get_constraintdef(c.oid) like '%original_day%'
       and pg_get_constraintdef(c.oid) like '%planned_day%'
       and pg_get_constraintdef(c.oid) like '%planned_time%';
    execute format('alter table public.task_occurrences drop constraint %I', constraint_name);
end;
$$;

alter table public.task_occurrences add constraint task_occurrences_planning_check
    check (
        (planned_day is not null and original_day is not null)
        or (task_kind = 'once' and planned_day is null and planned_time is null)
    );

alter table public.task_executions alter column performed_at drop not null;
comment on column public.task_executions.performed_at is
    'Existing records retain their timestamp. In Planner a same-logical-day entry records the time of marking; a backdated, date-only entry has NULL (exact time unknown). created_at always records entry creation.';
comment on index public.task_executions_one_off_completion_uidx is
    'A positive binary execution is the sole completion record for a one-off task, including date-only entries.';

-- A consumed creation UUID is never reusable, even after permanent deletion.
-- No owner, content, timestamps, or relationships are retained in this table.
create table public.planner_creation_receipts (task_id uuid primary key);
alter table public.planner_creation_receipts enable row level security;
revoke all on public.planner_creation_receipts from public, anon, authenticated;
insert into public.planner_creation_receipts (task_id) select id from public.tasks;

-- Resolve a wall-clock boundary to a single instant. PostgreSQL uses the
-- post-transition offset for a repeated time (later instant), and the
-- pre-transition offset for a skipped time (moves forward by the gap).
-- Compare nearby boundaries as instants even when an offset jump changes
-- the local calendar date. For coincident boundaries, take the latest date.
create function public.planner_logical_day(p_instant timestamptz, p_zone text, p_boundary time)
returns date
language sql stable strict security invoker set search_path = ''
as $$
    select max(d.day)
      from pg_catalog.generate_series(-2, 2) as n(offset_days)
      cross join lateral (
          select pg_catalog.timezone(p_zone, p_instant)::date + n.offset_days as day
      ) as d
     where pg_catalog.timezone(p_zone, d.day + p_boundary) <= p_instant;
$$;

create function public.planner_load(p_account uuid)
returns jsonb
language sql stable security invoker set search_path = ''
as $$
    select case when p_account = (select auth.uid()) then
        pg_catalog.jsonb_build_object(
            'logical_day', public.planner_logical_day(
                pg_catalog.statement_timestamp(), coalesce(s.time_zone, 'UTC'),
                coalesce(s.logical_day_start, time '00:00')
            ),
            'settings', pg_catalog.jsonb_build_object(
                'time_zone', coalesce(s.time_zone, 'UTC'),
                'logical_day_start', coalesce(s.logical_day_start, time '00:00')
            ),
            'items', coalesce((
                select pg_catalog.jsonb_agg(
                    pg_catalog.to_jsonb(t) || pg_catalog.jsonb_build_object(
                        'planner_version', t.planner_version::text, 'occurrence', o, 'execution', e,
                        'snapshot_compatible', o.id is null or (o.metric, o.target_min, o.target_max)
                            = (t.metric, t.target_min, t.target_max)
                    ) order by t.created_at, t.id
                )
                  from public.tasks as t
                  left join public.task_occurrences as o
                    on (o.user_id, o.task_id) = (t.user_id, t.id) and o.schedule_id is null
                  left join public.task_executions as e
                    on (e.user_id, e.task_id) = (t.user_id, t.id)
                   and e.task_kind = 'once' and e.metric = 'binary' and e.result_amount = 1
                 where t.user_id = p_account and t.kind = 'once' and t.metric = 'binary'
            ), '[]'::jsonb)
        )
    end
    from (values (1)) as seed(n)
    left join public.user_settings as s on s.user_id = p_account;
$$;

create function public.planner_mutate(
    p_account uuid,
    p_action text,
    p_task_id uuid,
    p_version text default null,
    p_title text default null,
    p_day date default null,
    p_execution_id uuid default null
)
returns text
language plpgsql volatile security definer set search_path = ''
as $$
declare
    v_owner uuid := auth.uid();
    v_task public.tasks%rowtype;
    v_occurrence public.task_occurrences%rowtype;
    v_execution_id uuid;
    v_title text := pg_catalog.regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_instant timestamptz;
    v_zone text;
    v_boundary time;
    v_today date;
    v_day date := p_day;
begin
    if v_owner is null or p_account is distinct from v_owner or p_task_id is null then
        return 'unavailable';
    end if;
    if p_action is null or p_action not in (
        'create', 'resume_create', 'repair', 'rename', 'assign', 'archive', 'restore', 'delete', 'complete', 'undo'
    ) or (p_day is not null and p_day not between date '0001-01-01' and date '9999-12-31') then
        return 'invalid';
    end if;
    if p_action in ('create', 'rename') and (v_title is null or v_title = '') then
        return 'invalid';
    end if;

    select * into v_task from public.tasks
     where id = p_task_id and user_id = v_owner for update;

    if not found and p_action = 'create' then
        insert into public.planner_creation_receipts values (p_task_id)
            on conflict do nothing;
        if found then
            insert into public.tasks (id, user_id, title)
                values (p_task_id, v_owner, v_title);
            insert into public.task_occurrences (id, user_id, task_id, planned_day)
                values (p_task_id, v_owner, p_task_id, p_day)
                on conflict (id) do nothing;
            if not found then
                insert into public.task_occurrences (user_id, task_id, planned_day)
                    values (v_owner, p_task_id, p_day);
            end if;
            return 'applied';
        end if;
        -- A concurrent create may have committed while the receipt insert waited.
        select * into v_task from public.tasks
         where id = p_task_id and user_id = v_owner for update;
    end if;

    if v_task.id is null then
        -- Resume may only finish an existing legacy task. A missing row could
        -- have been deleted before the receipt table existed.
        return case p_action when 'resume_create' then 'draft_missing'
            when 'create' then 'creation_consumed' else 'unavailable' end;
    end if;
    if v_task.kind <> 'once' or v_task.metric <> 'binary' then
        return 'unavailable';
    end if;

    select * into v_occurrence from public.task_occurrences
     where user_id = v_owner and task_id = p_task_id and schedule_id is null;

    if p_action in ('complete', 'undo', 'assign') then
        select e.id into v_execution_id from public.task_executions as e
         where e.user_id = v_owner and e.task_id = p_task_id
           and e.task_kind = 'once' and e.metric = 'binary' and e.result_amount = 1;
    end if;

    if p_action = 'complete' and p_execution_id = v_execution_id then
        return 'unchanged';
    end if;
    if v_occurrence.id is not null and (v_occurrence.metric, v_occurrence.target_min, v_occurrence.target_max)
        is distinct from (v_task.metric, v_task.target_min, v_task.target_max)
        and p_action in ('create', 'resume_create', 'repair', 'assign', 'complete') then
        return 'incompatible_snapshot';
    end if;
    if p_action = 'create' then
        return case when v_occurrence.id is not null then 'unchanged' else 'conflict' end;
    end if;
    if p_action = 'resume_create' and v_occurrence.id is not null then
        return 'unchanged';
    end if;
    if v_task.archived_at is not null and p_action not in ('restore', 'delete', 'archive') then
        return 'conflict';
    end if;
    if p_version is distinct from v_task.planner_version::text then
        return 'conflict';
    end if;

    case p_action
        when 'resume_create', 'repair' then
            if v_occurrence.id is not null then return 'unchanged'; end if;
            -- Legacy incomplete tasks may only lack the occurrence. Prefer the
            -- old stable ID, but never reuse an ID already linked elsewhere.
            insert into public.task_occurrences (id, user_id, task_id, planned_day)
                values (p_task_id, v_owner, p_task_id, p_day)
                on conflict (id) do nothing;
            if not found then
                insert into public.task_occurrences (user_id, task_id, planned_day)
                    values (v_owner, p_task_id, p_day);
            end if;
        when 'rename' then
            if v_title = v_task.title then return 'unchanged'; end if;
            update public.tasks set title = v_title where id = p_task_id and user_id = v_owner;
        when 'assign' then
            if v_occurrence.id is null or v_execution_id is not null then return 'conflict'; end if;
            if p_day is not distinct from v_occurrence.planned_day then return 'unchanged'; end if;
            update public.task_occurrences
               set planned_day = p_day, planned_time = case when p_day is not null then planned_time end
             where id = v_occurrence.id and user_id = v_owner and task_id = p_task_id;
        when 'archive' then
            if v_task.archived_at is not null then return 'unchanged'; end if;
            update public.tasks set archived_at = pg_catalog.clock_timestamp()
             where id = p_task_id and user_id = v_owner;
        when 'restore' then
            if v_task.archived_at is null then return 'unchanged'; end if;
            update public.tasks set archived_at = null where id = p_task_id and user_id = v_owner;
        when 'delete' then
            insert into public.planner_creation_receipts values (p_task_id) on conflict do nothing;
            delete from public.tasks where id = p_task_id and user_id = v_owner;
            return 'applied';
        when 'undo' then
            if p_execution_id is null or v_execution_id is distinct from p_execution_id then
                return 'conflict';
            end if;
            delete from public.task_executions
             where id = p_execution_id and user_id = v_owner and task_id = p_task_id;
        when 'complete' then
            if v_occurrence.id is null or p_execution_id is null or v_execution_id is not null then
                return 'conflict';
            end if;
            select s.time_zone, s.logical_day_start into v_zone, v_boundary
              from public.user_settings as s where s.user_id = v_owner;
            v_instant := pg_catalog.clock_timestamp();
            v_today := public.planner_logical_day(v_instant, coalesce(v_zone, 'UTC'), coalesce(v_boundary, time '00:00'));
            if p_day is null then
                if v_occurrence.planned_day is not null and v_occurrence.planned_day <> v_today then
                    return 'choose_day:' || pg_catalog.to_char(v_today, 'YYYY-MM-DD');
                end if;
                v_day := v_today;
            elsif p_day > v_today or (
                p_day <> v_today and (v_occurrence.planned_day is null or v_occurrence.planned_day = v_today)
            ) then
                return 'choose_day:' || pg_catalog.to_char(v_today, 'YYYY-MM-DD');
            end if;
            insert into public.task_executions (
                id, user_id, task_id, occurrence_id, metric, result_amount, logical_day, performed_at, created_at
            ) values (
                p_execution_id, v_owner, p_task_id, v_occurrence.id, 'binary', 1, v_day,
                case when v_day = v_today then v_instant end, v_instant
            );
    end case;

    update public.tasks set planner_version = planner_version + 1
     where id = p_task_id and user_id = v_owner;
    return 'applied';
end;
$$;

revoke all on function public.planner_logical_day(timestamptz, text, time) from public, anon, authenticated;
revoke all on function public.planner_load(uuid) from public, anon, authenticated;
revoke all on function public.planner_mutate(uuid, text, uuid, text, text, date, uuid) from public, anon, authenticated;
grant execute on function public.planner_logical_day(timestamptz, text, time) to authenticated;
grant execute on function public.planner_load(uuid) to authenticated;
grant execute on function public.planner_mutate(uuid, text, uuid, text, text, date, uuid) to authenticated;

-- All foreground task writes must acquire the parent lock above.
revoke insert, update, delete, truncate, trigger on
    public.tasks, public.task_occurrences, public.task_executions
    from public, anon, authenticated;
