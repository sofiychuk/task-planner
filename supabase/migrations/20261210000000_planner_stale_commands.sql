-- Replaces only the v2 version-mismatch branch. Keep the receipt, calendar,
-- and write paths together under the existing locks and transaction.
create or replace function public.planner_mutate_v2(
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
    if t.id is not null and p_version is distinct from t.planner_version::text then
        -- A receipt would already have won. Only a strictly older canonical
        -- version is final: a future version can still become current.
        if p_version ~ '^(0|[1-9][0-9]{0,18})$' then
            if p_version::numeric < t.planner_version then return 'stale_version'; end if;
        end if;
        return 'conflict';
    end if;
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
