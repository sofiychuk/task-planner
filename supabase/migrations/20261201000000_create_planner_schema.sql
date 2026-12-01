create table public.tasks (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
    title text not null check (btrim(title) <> ''),
    kind text not null default 'once' check (kind in ('once', 'recurring')),
    metric text not null default 'binary' check (metric in ('binary', 'count', 'duration')),
    target_min bigint not null default 1,
    target_max bigint not null default 1,
    created_at timestamptz not null default now(),
    unique (user_id, id),
    unique (user_id, id, kind),
    check (target_min > 0 and target_max >= target_min),
    check (metric <> 'binary' or (target_min = 1 and target_max = 1))
);

comment on column public.tasks.metric is
    'Duration targets and execution results are measured in seconds.';

create table public.task_schedules (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
    task_id uuid not null,
    task_kind text not null default 'recurring' check (task_kind = 'recurring'),
    label text check (btrim(label) <> ''),
    local_time time check (local_time < time '24:00'),
    is_active boolean not null default true,
    created_at timestamptz not null default now(),
    unique (user_id, task_id, id),
    foreign key (user_id, task_id, task_kind)
        references public.tasks (user_id, id, kind) on delete cascade
);

comment on table public.task_schedules is
    'Each row defines a separate daily slot, including an untimed daily goal. Retire a slot with is_active rather than deleting its history.';

create table public.task_occurrences (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
    task_id uuid not null,
    task_kind text not null,
    schedule_id uuid,
    original_day date check (isfinite(original_day)),
    planned_day date check (isfinite(planned_day)),
    planned_time time check (planned_time < time '24:00'),
    metric text not null,
    target_min bigint not null,
    target_max bigint not null,
    created_at timestamptz not null default now(),
    unique (user_id, task_id, id),
    foreign key (user_id, task_id, task_kind)
        references public.tasks (user_id, id, kind) on delete cascade,
    foreign key (user_id, task_id, schedule_id)
        references public.task_schedules (user_id, task_id, id),
    check ((task_kind = 'once' and schedule_id is null)
        or (task_kind = 'recurring' and schedule_id is not null)),
    check ((original_day is not null and planned_day is not null)
        or (task_kind = 'once' and original_day is null and planned_day is null and planned_time is null)),
    check (metric in ('binary', 'count', 'duration')),
    check (target_min > 0 and target_max >= target_min),
    check (metric <> 'binary' or (target_min = 1 and target_max = 1))
);

create unique index task_occurrences_one_off_uidx
    on public.task_occurrences (user_id, task_id) where schedule_id is null;
create unique index task_occurrences_schedule_day_uidx
    on public.task_occurrences (user_id, task_id, schedule_id, original_day) where schedule_id is not null;
create index task_occurrences_planned_day_idx
    on public.task_occurrences (user_id, planned_day);

comment on column public.task_occurrences.original_day is
    'Logical date fixed at first planning. Null for an unplanned one-off. Reschedule with planned_day and planned_time.';
comment on column public.task_occurrences.target_min is
    'Lower bound copied from the task when the occurrence is created.';
comment on column public.task_occurrences.target_max is
    'Upper bound copied from the task when the occurrence is created.';

create function public.set_planner_occurrence_snapshot()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if tg_op = 'INSERT' then
        select t.kind, t.metric, t.target_min, t.target_max
          into new.task_kind, new.metric, new.target_min, new.target_max
          from public.tasks as t
         where t.user_id = new.user_id and t.id = new.task_id;

        if not found then
            raise exception 'Occurrence requires a task owned by the same user'
                using errcode = '23503';
        end if;

    else
        if row(new.id, new.user_id, new.task_id, new.task_kind, new.schedule_id,
               new.metric, new.target_min, new.target_max, new.created_at)
            is distinct from
           row(old.id, old.user_id, old.task_id, old.task_kind, old.schedule_id,
               old.metric, old.target_min, old.target_max, old.created_at) then
            raise exception 'Occurrence identity and goal snapshot cannot be changed'
                using errcode = '23514';
        end if;

        if old.original_day is not null then
            if new.original_day is distinct from old.original_day then
                raise exception 'Occurrence original day cannot be changed' using errcode = '23514';
            end if;
            return new;
        end if;
    end if;

    if new.task_kind = 'once'
        and new.original_day is not null
        and new.original_day is distinct from new.planned_day then
        raise exception 'One-off original day must match its first planned day' using errcode = '23514';
    end if;
    new.original_day := coalesce(new.original_day, new.planned_day);

    return new;
end;
$$;

create trigger set_planner_occurrence_snapshot
    before insert or update on public.task_occurrences
    for each row execute function public.set_planner_occurrence_snapshot();

create table public.task_executions (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
    task_id uuid not null,
    task_kind text not null default 'once',
    occurrence_id uuid,
    metric text not null check (metric in ('binary', 'count', 'duration')),
    result_amount bigint not null check (result_amount >= 0),
    logical_day date not null check (isfinite(logical_day)),
    performed_at timestamptz not null default now(),
    created_at timestamptz not null default now(),
    unique (user_id, id),
    foreign key (user_id, task_id, task_kind)
        references public.tasks (user_id, id, kind) on delete cascade,
    foreign key (user_id, task_id, occurrence_id)
        references public.task_occurrences (user_id, task_id, id) on delete cascade,
    check (task_kind = 'once' or occurrence_id is not null),
    check (metric <> 'binary' or result_amount in (0, 1))
);

create index task_executions_occurrence_idx
    on public.task_executions (user_id, task_id, occurrence_id);
create index task_executions_logical_day_idx
    on public.task_executions (user_id, logical_day);
create unique index task_executions_one_off_completion_uidx
    on public.task_executions (user_id, task_id)
    where task_kind = 'once' and metric = 'binary' and result_amount = 1;

comment on table public.task_executions is
    'Each row records one result. Occurrence progress is the sum of its results; current regularity counts recurring occurrences whose sum is greater than zero.';
comment on index public.task_executions_one_off_completion_uidx is
    'A positive binary execution is the sole completion record for a one-off task. Its performed_at is the completion timestamp.';
comment on column public.task_executions.logical_day is
    'Logical date supplied when logging the result; independent of performed_at and later settings changes.';

create function public.set_planner_execution_metric()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if tg_op = 'UPDATE' then
        if row(new.user_id, new.task_id, new.task_kind, new.occurrence_id, new.metric)
            is distinct from
           row(old.user_id, old.task_id, old.task_kind, old.occurrence_id, old.metric) then
            raise exception 'Execution links and measurement mode cannot be changed'
                using errcode = '23514';
        end if;
        return new;
    end if;

    if new.occurrence_id is not null then
        select o.metric into new.metric
          from public.task_occurrences as o
         where o.user_id = new.user_id and o.task_id = new.task_id and o.id = new.occurrence_id;
    else
        select t.metric into new.metric
          from public.tasks as t
         where t.user_id = new.user_id and t.id = new.task_id;
    end if;

    if not found then
        raise exception 'Execution requires a matching task or occurrence owned by the same user'
            using errcode = '23503';
    end if;
    if new.metric = 'binary' then
        new.result_amount := coalesce(new.result_amount, 1);
    end if;

    return new;
end;
$$;

create trigger set_planner_execution_metric
    before insert or update on public.task_executions
    for each row execute function public.set_planner_execution_metric();

create table public.notes (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
    task_id uuid,
    execution_id uuid,
    logical_day date check (isfinite(logical_day)),
    body text not null check (btrim(body) <> ''),
    created_at timestamptz not null default now(),
    check (num_nonnulls(task_id, execution_id, logical_day) = 1),
    foreign key (user_id, task_id)
        references public.tasks (user_id, id) on delete cascade,
    foreign key (user_id, execution_id)
        references public.task_executions (user_id, id) on delete cascade
);

create index notes_task_idx on public.notes (user_id, task_id) where task_id is not null;
create index notes_execution_idx on public.notes (user_id, execution_id) where execution_id is not null;
create index notes_logical_day_idx on public.notes (user_id, logical_day) where logical_day is not null;

create table public.user_settings (
    user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
    time_zone text not null default 'UTC',
    logical_day_start time not null default time '00:00'
        check (logical_day_start between time '00:00' and time '04:00')
);

create function public.validate_planner_time_zone()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if not exists (
        select 1 from pg_catalog.pg_timezone_names as tz where tz.name = new.time_zone
    ) then
        raise exception 'Unknown planner time zone: %', new.time_zone using errcode = '23514';
    end if;
    return new;
end;
$$;

create trigger validate_planner_time_zone
    before insert or update of time_zone on public.user_settings
    for each row execute function public.validate_planner_time_zone();

alter table public.tasks enable row level security;
alter table public.task_schedules enable row level security;
alter table public.task_occurrences enable row level security;
alter table public.task_executions enable row level security;
alter table public.notes enable row level security;
alter table public.user_settings enable row level security;

revoke all on public.tasks, public.task_schedules, public.task_occurrences,
    public.task_executions, public.notes, public.user_settings from public, anon, authenticated;
grant select, insert, update, delete on public.tasks, public.task_schedules, public.task_occurrences,
    public.task_executions, public.notes, public.user_settings to authenticated;

create policy tasks_owner on public.tasks for all to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy task_schedules_owner on public.task_schedules for all to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy task_occurrences_owner on public.task_occurrences for all to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy task_executions_owner on public.task_executions for all to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy notes_owner on public.notes for all to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy user_settings_owner on public.user_settings for all to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
