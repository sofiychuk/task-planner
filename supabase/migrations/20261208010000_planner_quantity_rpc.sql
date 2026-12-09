create function public.planner_parse_quantity(p_raw jsonb)
returns numeric language plpgsql immutable strict set search_path = ''
as $$
declare v text := p_raw #>> '{}';
begin
    if jsonb_typeof(p_raw) <> 'string' or char_length(v) > 24
       or v !~ '^(0|[1-9][0-9]{0,18})([.][0-9]{1,4})?$' then
        raise invalid_parameter_value using message = 'Invalid quantity decimal';
    end if;
    if not public.planner_valid_amount(v::numeric, 'count') then
        raise invalid_parameter_value using message = 'Quantity decimal out of range';
    end if;
    return v::numeric;
end;
$$;

create function public.planner_execution_json(e public.task_executions)
returns jsonb language sql immutable strict set search_path = ''
as $$
    select to_jsonb(e) || jsonb_build_object('result_amount', trim_scale(e.result_amount)::text);
$$;

create function public.planner_load_v2(p_account uuid)
returns jsonb language sql stable security invoker set search_path = ''
as $$
    with legacy as (select public.planner_load(p_account) as doc),
    quantity as (
        select to_jsonb(t) || jsonb_build_object(
            'planner_version', t.planner_version::text,
            'target_min', trim_scale(t.target_min)::text,
            'target_max', trim_scale(t.target_max)::text,
            'quantity_step', trim_scale(t.quantity_step)::text,
            'occurrence', case when o.id is not null then to_jsonb(o) || jsonb_build_object(
                'target_min', trim_scale(o.target_min)::text,
                'target_max', trim_scale(o.target_max)::text,
                'goal_override', case when g.occurrence_id is not null then jsonb_build_object(
                    'target_min', trim_scale(g.target_min)::text,
                    'target_max', trim_scale(g.target_max)::text, 'corrected_at', g.corrected_at) end
            ) end,
            'snapshot_compatible', t.quantity_unit_id is not null and
                (o.id is null or (o.metric = 'count' and o.quantity_unit_id = t.quantity_unit_id))
                and not agg.incompatible,
            'execution_count', agg.n::text,
            'result_total', case when not agg.incompatible then trim_scale(agg.total)::text end,
            'single_execution_id', case when agg.n = 1 and not agg.incompatible then agg.first_id end,
            'has_dependencies', g.occurrence_id is not null or exists (
                select 1 from public.notes n where n.user_id = t.user_id and n.task_id = t.id
            )
        ) as item
        from public.tasks t
        left join public.task_occurrences o on (o.user_id, o.task_id) = (t.user_id, t.id) and o.schedule_id is null
        left join public.planner_quantity_goal_overrides g
          on (g.user_id, g.task_id, g.occurrence_id) = (o.user_id, o.task_id, o.id)
        cross join lateral (
            select count(*) as n,
                sum(e.result_amount) filter (where ok.matches) as total,
                coalesce(bool_or(not ok.matches), false) as incompatible,
                min(e.id::text) as first_id
            from public.task_executions e
            cross join lateral (select o.id is not null and e.metric = 'count'
                and e.occurrence_id is not distinct from o.id and e.quantity_unit_id is not null
                and e.quantity_unit_id is not distinct from t.quantity_unit_id as matches) ok
            where (e.user_id, e.task_id) = (t.user_id, t.id)
        ) agg
        where t.user_id = p_account and p_account = (select auth.uid())
          and t.kind = 'once' and t.metric = 'count'
    )
    select case when doc is not null then doc || jsonb_build_object(
        'settings', (doc->'settings') || jsonb_build_object(
            'quantity_history_mode', coalesce(pref.history_mode, 'simple'),
            'quantity_history_version', coalesce(pref.history_version, 0)::text),
        'items', coalesce((
            select jsonb_agg(item order by (item->>'created_at')::timestamptz, item->>'id') from (
                select b || jsonb_build_object(
                    'has_executions', exists (
                        select 1 from public.task_executions e where e.user_id = p_account and e.task_id = (b->>'id')::uuid
                    ),
                    'has_dependencies', exists (
                        select 1 from public.notes n where n.user_id = p_account and n.task_id = (b->>'id')::uuid
                    )
                ) as item from jsonb_array_elements(doc->'items') b
                union all select item from quantity
            ) rows
        ), '[]'::jsonb)
    ) end from legacy left join public.planner_quantity_preferences pref on pref.user_id = p_account;
$$;

-- Version-bound pages: edits during browsing never silently skip or duplicate rows.
-- p_execution_id is for the same single-record editor used by history and by the total.
create function public.planner_quantity_history(
    p_account uuid, p_task_id uuid, p_version text, p_offset integer default 0,
    p_execution_id uuid default null
)
returns jsonb language sql stable security invoker set search_path = ''
as $$
    select case when t.planner_version::text is distinct from p_version then jsonb_build_object('status', 'conflict')
        else jsonb_build_object('status', 'ok', 'rows', coalesce((
            select jsonb_agg(e.doc order by e.logical_day desc, e.created_at desc, e.id desc)
            from (
                select public.planner_execution_json(x) as doc, x.logical_day, x.created_at, x.id
                from public.task_executions x
                where (x.user_id, x.task_id, x.occurrence_id) = (t.user_id, t.id, o.id)
                  and x.metric = 'count' and x.quantity_unit_id = t.quantity_unit_id
                  and (p_execution_id is null or x.id = p_execution_id)
                order by x.logical_day desc, x.created_at desc, x.id desc
                offset greatest(0, coalesce(p_offset, 0)) limit 51
            ) e
        ), '[]'::jsonb)) end
    from public.tasks t join public.task_occurrences o on (o.user_id, o.task_id) = (t.user_id, t.id)
    where t.user_id = p_account and p_account = (select auth.uid()) and t.id = p_task_id
      and t.kind = 'once' and t.metric = 'count' and o.schedule_id is null and o.metric = 'count'
      and o.quantity_unit_id = t.quantity_unit_id;
$$;

create function public.planner_set_quantity_history_mode(p_account uuid, p_mode text, p_version text)
returns text language plpgsql volatile security definer set search_path = ''
as $$
begin
    if auth.uid() is null or p_account is distinct from auth.uid() then return 'unavailable'; end if;
    if p_mode is null or p_mode not in ('simple', 'detailed') then return 'invalid'; end if;
    if p_version = '0' then
        insert into public.planner_quantity_preferences (user_id, history_mode, history_version)
            values (p_account, p_mode, 1) on conflict do nothing;
    else
        update public.planner_quantity_preferences set history_mode = p_mode, history_version = history_version + 1
            where user_id = p_account and history_version::text = p_version;
    end if;
    if not found then return 'conflict'; end if;
    return 'applied';
end;
$$;

create function public.planner_mutate_v2(
    p_account uuid, p_action text, p_task_id uuid, p_request_id uuid,
    p_version text default null, p_payload jsonb default '{}'::jsonb
)
returns text language plpgsql volatile security definer set search_path = ''
as $$
declare
    owner_id uuid := auth.uid();
    t public.tasks%rowtype;
    o public.task_occurrences%rowtype;
    e public.task_executions%rowtype;
    v_title text;
    v_unit text;
    v_unit_id uuid;
    v_metric text;
    v_min numeric;
    v_max numeric;
    v_plan_min numeric;
    v_plan_max numeric;
    v_step numeric;
    v_amount numeric;
    v_day date;
    v_execution_id uuid;
    v_instant timestamptz;
    v_today date;
    v_intent bytea;
    v_previous bytea;
    v_has_rows boolean;
    v_has_dependencies boolean;
    v_replace_unit boolean;
    v_apply_goal boolean;
begin
    if owner_id is null or p_account is distinct from owner_id or p_task_id is null then return 'unavailable'; end if;
    if p_request_id is null or p_action is null or p_action not in (
        'create', 'repair', 'rename', 'assign', 'archive', 'restore', 'delete', 'configure', 'configure_plan_goal',
        'correct_goal', 'add_execution', 'edit_execution', 'delete_execution'
    ) or p_payload is null or jsonb_typeof(p_payload) <> 'object' or octet_length(p_payload::text) > 16384 then
        return 'invalid';
    end if;

    v_title := regexp_replace(p_payload->>'title', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_unit := regexp_replace(p_payload->>'unit_label', '^[[:space:]]+|[[:space:]]+$', '', 'g');
    v_metric := p_payload->>'metric';
    v_apply_goal := coalesce(p_payload->'apply_goal' = 'true'::jsonb, false);
    if p_action in ('create', 'rename') and (
        jsonb_typeof(p_payload->'title') is distinct from 'string' or nullif(v_title, '') is null
    ) then return 'invalid'; end if;
    if p_action in ('create', 'configure', 'configure_plan_goal', 'correct_goal') then
        if p_action = 'create' and v_metric is distinct from 'count' then return 'invalid'; end if;
        if p_action in ('configure', 'configure_plan_goal') and (v_metric is null or v_metric not in ('binary', 'count')) then return 'invalid'; end if;
        if v_metric = 'count' or p_action = 'correct_goal' then
            v_min := public.planner_parse_quantity(nullif(p_payload->'target_min', 'null'::jsonb));
            v_max := public.planner_parse_quantity(nullif(p_payload->'target_max', 'null'::jsonb));
            if not public.planner_valid_bounds(v_min, v_max, 'count') then return 'invalid'; end if;
            if p_action <> 'correct_goal' then
                v_step := public.planner_parse_quantity(coalesce(p_payload->'step', '"1"'::jsonb));
                if char_length(v_unit) not between 1 and 120 or nullif(v_unit, '') is null
                   or jsonb_typeof(p_payload->'unit_label') is distinct from 'string'
                   or v_step is null or v_step <= 0 then return 'invalid'; end if;
            end if;
        elsif v_metric = 'binary' then
            v_min := 1; v_max := 1;
        end if;
    end if;
    if p_action = 'configure_plan_goal' then
        if v_metric <> 'count' or p_payload ? 'apply_goal'
            or jsonb_typeof(p_payload->'plan_goal') is distinct from 'object'
            or not ((p_payload->'plan_goal') ? 'target_min' and (p_payload->'plan_goal') ? 'target_max') then
            return 'invalid';
        end if;
        v_plan_min := public.planner_parse_quantity(nullif(p_payload->'plan_goal'->'target_min', 'null'::jsonb));
        v_plan_max := public.planner_parse_quantity(nullif(p_payload->'plan_goal'->'target_max', 'null'::jsonb));
        if not public.planner_valid_bounds(v_plan_min, v_plan_max, 'count') then return 'invalid'; end if;
        v_apply_goal := true;
    elsif p_payload ? 'plan_goal' then
        return 'invalid';
    else
        -- Compatibility with previously persisted commands using apply_goal.
        v_plan_min := v_min;
        v_plan_max := v_max;
    end if;
    if p_action in ('create', 'repair', 'assign', 'add_execution', 'edit_execution') and p_payload->>'day' is not null then
        if jsonb_typeof(p_payload->'day') <> 'string' or p_payload->>'day' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
            return 'invalid';
        end if;
        v_day := (p_payload->>'day')::date;
        if v_day not between date '0001-01-01' and date '9999-12-31' then return 'invalid'; end if;
    end if;
    if p_action in ('add_execution', 'edit_execution', 'delete_execution') then
        v_execution_id := (p_payload->>'execution_id')::uuid;
        if v_execution_id is null then return 'invalid'; end if;
        if p_action <> 'delete_execution' then
            v_amount := public.planner_parse_quantity(p_payload->'amount');
            if v_amount is null or v_day is null or
                (p_payload ? 'day_intent' and p_payload->>'day_intent' is distinct from 'today') then
                return 'invalid';
            end if;
        end if;
    end if;

    -- Hash the exact JSON command (jsonb normalizes object key order). No user
    -- content or numerics are retained in the receipt itself.
    v_intent := sha256(convert_to(jsonb_build_array(p_action, p_version, p_payload)::text, 'UTF8'));
    select * into t from public.tasks where id = p_task_id and user_id = owner_id for update;
    if t.id is null and p_action = 'create' then
        insert into public.planner_creation_receipts (task_id) values (p_task_id) on conflict do nothing;
        if found then
            insert into public.tasks (id, user_id, title, metric, target_min, target_max,
                quantity_unit_id, quantity_unit_label, quantity_step)
            values (p_task_id, owner_id, v_title, 'count', v_min, v_max, gen_random_uuid(), v_unit, v_step);
            insert into public.task_occurrences (id, user_id, task_id, planned_day)
                values (p_task_id, owner_id, p_task_id, v_day) on conflict (id) do nothing;
            if not found then
                insert into public.task_occurrences (user_id, task_id, planned_day) values (owner_id, p_task_id, v_day);
            end if;
            insert into public.planner_quantity_requests values (p_task_id, p_request_id, v_intent);
            return 'applied';
        end if;
        -- The conflicting create may have committed while claiming the UUID.
        select * into t from public.tasks where id = p_task_id and user_id = owner_id for update;
    end if;
    if t.id is null then return case p_action when 'create' then 'creation_consumed' else 'unavailable' end; end if;
    if t.kind <> 'once' or t.metric not in ('binary', 'count') then return 'unavailable'; end if;
    select r.intent into v_previous from public.planner_quantity_requests r
        where r.task_id = t.id and r.request_id = p_request_id;
    if found then
        return case when v_previous = v_intent then 'replayed' else 'request_conflict' end;
    end if;
    if p_action = 'create' then return 'creation_consumed'; end if;
    if p_version is distinct from t.planner_version::text then return 'conflict'; end if;
    if t.archived_at is not null and p_action not in ('restore', 'archive', 'delete') then return 'conflict'; end if;
    if t.metric = 'binary' and p_action <> 'configure' then return 'unavailable'; end if;

    select * into o from public.task_occurrences where user_id = owner_id and task_id = t.id and schedule_id is null;
    select exists (select 1 from public.task_executions x where x.user_id = owner_id and x.task_id = t.id)
        into v_has_rows;
    if p_action in ('configure', 'configure_plan_goal', 'repair', 'assign', 'correct_goal', 'add_execution', 'edit_execution', 'delete_execution') then
        if o.id is not null and (t.metric <> o.metric or t.quantity_unit_id is distinct from o.quantity_unit_id) then
            return 'incompatible_snapshot';
        end if;
        if o.id is not null and t.metric = 'count' and v_has_rows and exists (
            select 1 from public.task_executions x where x.user_id = owner_id and x.task_id = t.id
                and (x.occurrence_id is distinct from o.id or x.metric <> 'count'
                    or x.quantity_unit_id is null or x.quantity_unit_id is distinct from t.quantity_unit_id)
        ) then return 'incompatible_snapshot'; end if;
        if o.id is null and (v_has_rows or p_action not in ('repair', 'configure')) then return 'incompatible_snapshot'; end if;
        if t.metric = 'count' and t.quantity_unit_id is null and p_action <> 'configure' then
            return 'incompatible_snapshot';
        end if;
    end if;

    case p_action
        when 'configure', 'configure_plan_goal' then
            v_has_dependencies := exists (
                select 1 from public.notes n where n.user_id = owner_id and n.task_id = t.id
            ) or exists (
                select 1 from public.planner_quantity_goal_overrides g where g.user_id = owner_id and g.task_id = t.id
            );
            if t.metric <> v_metric and (v_has_rows or v_has_dependencies) then return 'metric_has_history'; end if;
            if v_apply_goal and (v_metric <> 'count' or o.id is null) then return 'invalid'; end if;
            if v_metric = 'count' then
                v_replace_unit := t.quantity_unit_id is null or p_payload->>'unit_change' = 'replace';
                if t.metric = 'count' then
                    if v_replace_unit then
                        if v_has_rows or v_has_dependencies then return 'unit_has_history'; end if;
                        if p_payload->>'unit_change' is distinct from 'replace' or v_apply_goal
                            or not (p_payload ? 'target_min' and p_payload ? 'target_max') then return 'confirm_unit_replace'; end if;
                    elsif t.quantity_unit_label is distinct from v_unit and
                        p_payload->>'unit_change' is distinct from 'rename' then return 'confirm_unit_rename';
                    end if;
                end if;
                if t.metric = 'count' and t.quantity_unit_id is not null and v_replace_unit is not true
                    and not (p_payload ? 'step') then
                    v_step := t.quantity_step;
                end if;
                v_unit_id := case when v_replace_unit then gen_random_uuid() else t.quantity_unit_id end;
            else
                v_unit := null;
            end if;
            update public.tasks set metric = v_metric, target_min = v_min, target_max = v_max,
                quantity_unit_id = v_unit_id, quantity_unit_label = v_unit, quantity_step = v_step
                where id = t.id and user_id = owner_id;
            if t.metric <> v_metric or v_replace_unit then
                update public.task_occurrences set metric = v_metric,
                    target_min = v_min, target_max = v_max,
                    quantity_unit_id = v_unit_id, quantity_unit_label = v_unit
                    where id = o.id and user_id = owner_id and task_id = t.id;
            end if;
        when 'correct_goal' then
            null; -- handled below together with configure/apply_goal
        when 'repair' then
            if o.id is null then
                insert into public.task_occurrences (id, user_id, task_id, planned_day)
                    values (t.id, owner_id, t.id, v_day) on conflict (id) do nothing;
                if not found then
                    insert into public.task_occurrences (user_id, task_id, planned_day) values (owner_id, t.id, v_day);
                end if;
            end if;
        when 'rename' then
            update public.tasks set title = v_title where id = t.id and user_id = owner_id;
        when 'assign' then
            if v_has_rows then return 'conflict'; end if;
            update public.task_occurrences set planned_day = v_day,
                planned_time = case when v_day is not null then planned_time end
                where id = o.id and user_id = owner_id and task_id = t.id;
        when 'archive' then
            update public.tasks set archived_at = coalesce(archived_at, clock_timestamp()) where id = t.id and user_id = owner_id;
        when 'restore' then
            update public.tasks set archived_at = null where id = t.id and user_id = owner_id;
        when 'delete' then
            insert into public.planner_creation_receipts values (t.id) on conflict do nothing;
            delete from public.tasks where id = t.id and user_id = owner_id;
            return 'applied';
        else
            if p_action in ('add_execution', 'edit_execution') then
                v_instant := clock_timestamp();
                select public.planner_logical_day(v_instant, coalesce(s.time_zone, 'UTC'),
                    coalesce(s.logical_day_start, time '00:00')) into v_today
                from (values (1)) seed(n) left join public.user_settings s on s.user_id = owner_id;
                if p_payload->>'day_intent' = 'today' then v_day := v_today; end if;
                if v_day > v_today then return 'choose_day:' || to_char(v_today, 'YYYY-MM-DD'); end if;
            end if;
            if p_action = 'add_execution' then
                if exists (select 1 from public.planner_execution_receipts r
                           where r.task_id = t.id and r.execution_id = v_execution_id) then return 'execution_consumed'; end if;
                insert into public.task_executions (id, user_id, task_id, occurrence_id, metric, result_amount,
                    logical_day, performed_at, created_at)
                values (v_execution_id, owner_id, t.id, o.id, 'count', v_amount, v_day,
                    case when v_day = v_today then v_instant end, v_instant);
            else
                select * into e from public.task_executions x where x.id = v_execution_id and
                    (x.user_id, x.task_id, x.occurrence_id) = (owner_id, t.id, o.id) and x.metric = 'count';
                if not found then return 'conflict'; end if;
                if p_action = 'edit_execution' then
                    update public.task_executions set result_amount = v_amount, logical_day = v_day,
                        performed_at = case when v_day = e.logical_day then e.performed_at end
                        where id = e.id and user_id = owner_id and task_id = t.id;
                else
                    delete from public.task_executions where id = e.id and user_id = owner_id and task_id = t.id;
                end if;
            end if;
    end case;
    if p_action = 'correct_goal' and p_payload->'reset' = 'true'::jsonb then
        delete from public.planner_quantity_goal_overrides
            where user_id = owner_id and task_id = t.id and occurrence_id = o.id;
    elsif p_action = 'correct_goal' or (p_action in ('configure', 'configure_plan_goal') and v_apply_goal) then
        insert into public.planner_quantity_goal_overrides (user_id, task_id, occurrence_id, target_min, target_max)
            values (owner_id, t.id, o.id, v_plan_min, v_plan_max)
        on conflict (user_id, task_id, occurrence_id) do update set target_min = excluded.target_min,
            target_max = excluded.target_max, corrected_at = excluded.corrected_at;
    end if;
    update public.tasks set planner_version = planner_version + 1 where id = t.id and user_id = owner_id;
    insert into public.planner_quantity_requests values (t.id, p_request_id, v_intent);
    return 'applied';
exception
    when invalid_parameter_value or invalid_text_representation or invalid_datetime_format or datetime_field_overflow
        then return 'invalid';
    when unique_violation then return 'conflict';
end;
$$;

revoke all on function public.planner_parse_quantity(jsonb), public.planner_execution_json(public.task_executions),
    public.planner_load_v2(uuid), public.planner_quantity_history(uuid, uuid, text, integer, uuid),
    public.planner_set_quantity_history_mode(uuid, text, text), public.planner_mutate_v2(uuid, text, uuid, uuid, text, jsonb)
    from public, anon, authenticated;
grant execute on function public.planner_execution_json(public.task_executions), public.planner_load_v2(uuid),
    public.planner_quantity_history(uuid, uuid, text, integer, uuid), public.planner_set_quantity_history_mode(uuid, text, text),
    public.planner_mutate_v2(uuid, text, uuid, uuid, text, jsonb) to authenticated;
