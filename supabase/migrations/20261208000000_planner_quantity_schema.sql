-- Keep bigint versions and UUIDs. An unconstrained numeric does not round on
-- assignment, unlike numeric(p, 4). CHECKs validate the original scale.
do $$
declare relation regclass;
declare expression text;
declare constraint_name name;
begin
    foreach relation in array ARRAY['public.tasks'::regclass, 'public.task_occurrences'::regclass]
    loop
        foreach expression in array ARRAY[
            '((target_min > 0) AND (target_max >= target_min))',
            '((metric <> ''binary''::text) OR ((target_min = 1) AND (target_max = 1)))'
        ] loop
            -- Match the original predicates, not all checks mentioning a column.
            -- Fail closed on missing/ambiguous schema rather than dropping a custom check.
            select c.conname into strict constraint_name
            from pg_catalog.pg_constraint c
            where c.conrelid = relation and c.contype = 'c'
                and pg_catalog.pg_get_expr(c.conbin, c.conrelid) = expression;
            execute pg_catalog.format('alter table %s drop constraint %I', relation, constraint_name);
        end loop;
    end loop;
end;
$$;

create function public.planner_valid_amount(p_value numeric, p_metric text)
returns boolean language sql immutable strict set search_path = ''
as $$
    select case p_metric
        when 'count' then p_value between 0 and 9223372036854775807.9999 and scale(p_value) <= 4
        when 'duration' then p_value between 0 and 9223372036854775807 and trunc(p_value) = p_value
        when 'binary' then p_value in (0, 1)
        else false end;
$$;

create function public.planner_valid_bounds(p_min numeric, p_max numeric, p_metric text)
returns boolean language sql immutable set search_path = ''
as $$
    select case when p_metric = 'binary' then coalesce(p_min = 1 and p_max = 1, false)
        else (p_min is null or (p_min > 0 and public.planner_valid_amount(p_min, p_metric)))
         and (p_max is null or (p_max > 0 and public.planner_valid_amount(p_max, p_metric)))
         and (p_min is null or p_max is null or p_min <= p_max) end;
$$;

alter table public.tasks
    alter column target_min type numeric, alter column target_max type numeric,
    alter column target_min drop not null, alter column target_max drop not null,
    add column quantity_unit_id uuid, add column quantity_unit_label text,
    add column quantity_step numeric,
    add constraint tasks_metric_bounds check (public.planner_valid_bounds(target_min, target_max, metric)),
    add constraint tasks_quantity_config check (
        -- An unmapped pre-V1 count row is retained, not given a fabricated unit.
        (quantity_unit_id is null and quantity_unit_label is null and quantity_step is null)
        or (metric = 'count' and quantity_unit_id is not null and quantity_unit_label is not null
            and char_length(quantity_unit_label) between 1 and 120 and quantity_unit_label ~ '[^[:space:]]'
            and quantity_step is not null and quantity_step > 0 and public.planner_valid_amount(quantity_step, 'count'))
    );

alter table public.task_occurrences
    alter column target_min type numeric, alter column target_max type numeric,
    alter column target_min drop not null, alter column target_max drop not null,
    add column quantity_unit_id uuid, add column quantity_unit_label text,
    add constraint task_occurrences_metric_bounds check (public.planner_valid_bounds(target_min, target_max, metric)),
    add constraint task_occurrences_quantity_unit check (
        (quantity_unit_id is null and quantity_unit_label is null)
        or (metric = 'count' and quantity_unit_id is not null and quantity_unit_label is not null
            and char_length(quantity_unit_label) between 1 and 120 and quantity_unit_label ~ '[^[:space:]]')
    );

alter table public.task_executions
    alter column result_amount type numeric,
    add column quantity_unit_id uuid, add column quantity_unit_label text,
    add constraint task_executions_metric_amount check (public.planner_valid_amount(result_amount, metric)),
    add constraint task_executions_quantity_unit check (
        (quantity_unit_id is null and quantity_unit_label is null)
        or (metric = 'count' and occurrence_id is not null and quantity_unit_id is not null and quantity_unit_label is not null
            and char_length(quantity_unit_label) between 1 and 120 and quantity_unit_label ~ '[^[:space:]]')
    );

-- Separate the revision from legacy settings, which the owner can delete and
-- recreate via table DML without resetting a Quantity settings revision.
create table public.planner_quantity_preferences (
    user_id uuid primary key references auth.users (id) on delete cascade,
    history_mode text not null check (history_mode in ('simple', 'detailed')),
    history_version bigint not null check (history_version > 0)
);
alter table public.planner_quantity_preferences enable row level security;
revoke all on public.planner_quantity_preferences from public, anon, authenticated;
grant select on public.planner_quantity_preferences to authenticated;
create policy planner_quantity_preferences_owner on public.planner_quantity_preferences
    for select to authenticated using ((select auth.uid()) = user_id);

create table public.planner_quantity_goal_overrides (
    user_id uuid not null,
    task_id uuid not null,
    occurrence_id uuid not null,
    target_min numeric,
    target_max numeric,
    corrected_at timestamptz not null default clock_timestamp(),
    primary key (user_id, task_id, occurrence_id),
    foreign key (user_id, task_id, occurrence_id)
        references public.task_occurrences (user_id, task_id, id) on delete cascade,
    check (public.planner_valid_bounds(target_min, target_max, 'count'))
);
alter table public.planner_quantity_goal_overrides enable row level security;
revoke all on public.planner_quantity_goal_overrides from public, anon, authenticated;
grant select on public.planner_quantity_goal_overrides to authenticated;
create policy planner_quantity_goal_overrides_owner on public.planner_quantity_goal_overrides
    for select to authenticated using ((select auth.uid()) = user_id);

create table public.planner_execution_receipts (
    task_id uuid not null references public.tasks (id) on delete cascade,
    execution_id uuid not null,
    primary key (task_id, execution_id)
);
create table public.planner_quantity_requests (
    task_id uuid not null references public.tasks (id) on delete cascade,
    request_id uuid not null,
    intent bytea not null,
    primary key (task_id, request_id)
);
alter table public.planner_execution_receipts enable row level security;
alter table public.planner_quantity_requests enable row level security;
revoke all on public.planner_execution_receipts, public.planner_quantity_requests from public, anon, authenticated;
insert into public.planner_execution_receipts (task_id, execution_id) select task_id, id from public.task_executions;

create function public.consume_planner_execution_id()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
    insert into public.planner_execution_receipts (task_id, execution_id) values (new.task_id, new.id);
    return new;
end;
$$;
revoke all on function public.consume_planner_execution_id() from public, anon, authenticated;
create trigger consume_planner_execution_id after insert on public.task_executions
    for each row execute function public.consume_planner_execution_id();

create or replace function public.set_planner_occurrence_snapshot()
returns trigger language plpgsql set search_path = ''
as $$
declare t public.tasks%rowtype;
begin
    if tg_op = 'INSERT' then
        select * into t from public.tasks where user_id = new.user_id and id = new.task_id;
        if not found then
            raise exception 'Occurrence requires a task owned by the same user' using errcode = '23503';
        end if;
        new.task_kind := t.kind;
        new.metric := t.metric;
        new.target_min := t.target_min;
        new.target_max := t.target_max;
        new.quantity_unit_id := t.quantity_unit_id;
        new.quantity_unit_label := t.quantity_unit_label;
    else
        if row(new.id, new.user_id, new.task_id, new.task_kind, new.schedule_id, new.created_at)
           is distinct from row(old.id, old.user_id, old.task_id, old.task_kind, old.schedule_id, old.created_at) then
            raise exception 'Occurrence identity cannot be changed' using errcode = '23514';
        end if;
        if row(new.metric, new.target_min, new.target_max, new.quantity_unit_id, new.quantity_unit_label)
           is distinct from row(old.metric, old.target_min, old.target_max, old.quantity_unit_id, old.quantity_unit_label) then
            select * into t from public.tasks where user_id = old.user_id and id = old.task_id;
            if t.id is null or old.task_kind <> 'once'
               or row(new.metric, new.quantity_unit_id, new.quantity_unit_label)
                      is distinct from row(t.metric, t.quantity_unit_id, t.quantity_unit_label)
               or exists (select 1 from public.task_executions e where e.user_id = old.user_id and e.task_id = old.task_id)
               or (new.metric is distinct from old.metric and (
                    old.metric not in ('binary', 'count') or new.metric not in ('binary', 'count')
                    or row(new.target_min, new.target_max) is distinct from row(t.target_min, t.target_max)
                    or exists (select 1 from public.notes n where n.user_id = old.user_id and n.task_id = old.task_id)
                    or exists (select 1 from public.planner_quantity_goal_overrides g
                               where (g.user_id, g.task_id, g.occurrence_id) = (old.user_id, old.task_id, old.id))))
                or (new.metric = old.metric and (
                     new.metric <> 'count' or new.quantity_unit_id is null
                     or new.quantity_unit_id is not distinct from old.quantity_unit_id
                     or row(new.target_min, new.target_max) is distinct from row(t.target_min, t.target_max)
                     or exists (select 1 from public.notes n where n.user_id = old.user_id and n.task_id = old.task_id)
                     or exists (select 1 from public.planner_quantity_goal_overrides g
                                where (g.user_id, g.task_id, g.occurrence_id) = (old.user_id, old.task_id, old.id)))) then
                raise exception 'Occurrence goal snapshot cannot be changed' using errcode = '23514';
            end if;
        end if;
        if old.original_day is not null then
            if new.original_day is distinct from old.original_day then
                raise exception 'Occurrence original day cannot be changed' using errcode = '23514';
            end if;
            return new;
        end if;
    end if;
    if new.task_kind = 'once' and new.original_day is not null and new.original_day is distinct from new.planned_day then
        raise exception 'One-off original day must match its first planned day' using errcode = '23514';
    end if;
    new.original_day := coalesce(new.original_day, new.planned_day);
    return new;
end;
$$;

create or replace function public.set_planner_execution_metric()
returns trigger language plpgsql set search_path = ''
as $$
declare t public.tasks%rowtype;
declare o public.task_occurrences%rowtype;
begin
    if tg_op = 'UPDATE' then
        if row(new.id, new.user_id, new.task_id, new.task_kind, new.occurrence_id, new.metric,
               new.quantity_unit_id, new.quantity_unit_label, new.created_at)
           is distinct from row(old.id, old.user_id, old.task_id, old.task_kind, old.occurrence_id, old.metric,
               old.quantity_unit_id, old.quantity_unit_label, old.created_at) then
            raise exception 'Execution identity, links and measurement snapshot cannot be changed' using errcode = '23514';
        end if;
        return new;
    end if;
    select * into t from public.tasks where user_id = new.user_id and id = new.task_id;
    if t.id is null then
        raise exception 'Execution requires a matching task owned by the same user' using errcode = '23503';
    end if;
    if new.occurrence_id is not null then
        select * into o from public.task_occurrences
         where user_id = new.user_id and task_id = new.task_id and id = new.occurrence_id;
        if not found then
            raise exception 'Execution requires a matching occurrence owned by the same user' using errcode = '23503';
        end if;
    end if;
    new.metric := coalesce(o.metric, t.metric);
    new.quantity_unit_id := null;
    new.quantity_unit_label := null;
    if new.metric = 'binary' then
        new.result_amount := coalesce(new.result_amount, 1);
    elsif new.metric = 'count' then
        if o.id is null or t.metric <> 'count' or t.quantity_unit_id is null
           or t.quantity_unit_id is distinct from o.quantity_unit_id then
            raise exception 'Quantity execution requires a matching unit snapshot' using errcode = '23514';
        end if;
        new.quantity_unit_id := t.quantity_unit_id;
        new.quantity_unit_label := t.quantity_unit_label;
    end if;
    return new;
end;
$$;

-- Keep the exact legacy load projection, even between the two migrations.
create or replace function public.planner_load(p_account uuid)
returns jsonb language sql stable security invoker set search_path = ''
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
                    (pg_catalog.to_jsonb(t) - '{quantity_unit_id,quantity_unit_label,quantity_step}'::text[])
                    || pg_catalog.jsonb_build_object(
                        'planner_version', t.planner_version::text,
                        'occurrence', pg_catalog.to_jsonb(o) - '{quantity_unit_id,quantity_unit_label}'::text[],
                        'execution', pg_catalog.to_jsonb(e) - '{quantity_unit_id,quantity_unit_label}'::text[],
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

-- Guard both APIs with the same execution UUID tombstones.
alter function public.planner_mutate(uuid, text, uuid, text, text, date, uuid)
    rename to planner_mutate_binary_internal;
revoke all on function public.planner_mutate_binary_internal(uuid, text, uuid, text, text, date, uuid)
    from public, anon, authenticated;

create function public.planner_mutate(
    p_account uuid, p_action text, p_task_id uuid, p_version text default null,
    p_title text default null, p_day date default null, p_execution_id uuid default null
)
returns text language plpgsql volatile security definer set search_path = ''
as $$
declare t public.tasks%rowtype;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() or p_task_id is null then
        return 'unavailable';
    end if;
    if p_action = 'complete' and
       (p_day is null or p_day between date '0001-01-01' and date '9999-12-31') then
        select * into t from public.tasks where id = p_task_id and user_id = p_account for update;
        if t.kind = 'once' and t.metric = 'binary' then
            if exists (
                select 1 from public.planner_execution_receipts r
                where r.task_id = t.id and r.execution_id = p_execution_id
            ) and not exists (
                select 1 from public.task_executions e
                where e.user_id = p_account and e.task_id = t.id and e.id = p_execution_id
                    and e.metric = 'binary' and e.result_amount = 1
            ) then return 'conflict'; end if;
        end if;
    end if;
    if p_action = 'complete' then
        begin
            return public.planner_mutate_binary_internal(p_account, p_action, p_task_id, p_version, p_title, p_day, p_execution_id);
        exception when unique_violation then return 'conflict';
        end;
    end if;
    return public.planner_mutate_binary_internal(p_account, p_action, p_task_id, p_version, p_title, p_day, p_execution_id);
end;
$$;
revoke all on function public.planner_mutate(uuid, text, uuid, text, text, date, uuid) from public, anon, authenticated;
grant execute on function public.planner_mutate(uuid, text, uuid, text, text, date, uuid) to authenticated;
