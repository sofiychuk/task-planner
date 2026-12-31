-- time_zone stays the effective calendar input, including for legacy RPCs.
alter table public.user_settings
    add column planner_primary_zone text,
    add column planner_zone_version bigint not null default 0;
-- Legacy rows have no record of how time_zone was set. In particular a UTC
-- row can come from an extension or an explicit calendar choice. Preserve
-- both and let normal mismatch detection offer a change; never guess.
update public.user_settings set planner_primary_zone = time_zone;

-- One private row only while travelling. Never expose the initiator fingerprint.
create table public.planner_temporary_zone_initiators (
    user_id uuid primary key references public.user_settings (user_id) on delete cascade,
    fingerprint bytea not null check (octet_length(fingerprint) = 32)
);
alter table public.planner_temporary_zone_initiators enable row level security;
revoke all on public.planner_temporary_zone_initiators from public, anon, authenticated;

-- Curated tzdb backward Links: alternate spellings of the same location,
-- legacy names for the same named zone, or names of the fixed UTC zone.
-- Do not import cross-location merges from a newer release: the installed
-- PostgreSQL tzdata may predate them or retain independent rules (backzone).
-- For example Africa/Lome and Africa/Lagos remain independent here. Neither
-- current offsets nor a finite sample of transitions establish equivalence.
-- This key never replaces the installed spelling used to resolve instants.
create function public.planner_zone_key(p_zone text) returns text
language sql immutable strict set search_path = '' as $$
    select coalesce((
        select target from (values
            ('Etc/UTC', 'UTC UCT Universal Zulu Etc/UCT Etc/Universal Etc/Zulu GMT Etc/GMT GMT+0 GMT-0 GMT0 Greenwich Etc/GMT+0 Etc/GMT-0 Etc/GMT0 Etc/Greenwich'),
            ('Africa/Cairo', 'Egypt'),
            ('Africa/Tripoli', 'Libya'),
            ('America/Adak', 'US/Aleutian'),
            ('America/Anchorage', 'US/Alaska'),
            ('America/Argentina/Buenos_Aires', 'America/Buenos_Aires'),
            ('America/Argentina/Catamarca', 'America/Catamarca'),
            ('America/Argentina/Cordoba', 'America/Cordoba'),
            ('America/Argentina/Jujuy', 'America/Jujuy'),
            ('America/Argentina/Mendoza', 'America/Mendoza'),
            ('America/Chicago', 'US/Central'),
            ('America/Denver', 'US/Mountain'),
            ('America/Detroit', 'US/Michigan'),
            ('America/Edmonton', 'Canada/Mountain'),
            ('America/Halifax', 'Canada/Atlantic'),
            ('America/Havana', 'Cuba'),
            ('America/Indiana/Indianapolis', 'America/Indianapolis US/East-Indiana'),
            ('America/Indiana/Knox', 'America/Knox_IN US/Indiana-Starke'),
            ('America/Jamaica', 'Jamaica'),
            ('America/Kentucky/Louisville', 'America/Louisville'),
            ('America/Los_Angeles', 'US/Pacific'),
            ('America/Manaus', 'Brazil/West'),
            ('America/Mazatlan', 'Mexico/BajaSur'),
            ('America/Mexico_City', 'Mexico/General'),
            ('America/New_York', 'US/Eastern'),
            ('America/Noronha', 'Brazil/DeNoronha'),
            ('America/Nuuk', 'America/Godthab'),
            ('America/Phoenix', 'US/Arizona'),
            ('America/Regina', 'Canada/Saskatchewan'),
            ('America/Rio_Branco', 'Brazil/Acre America/Porto_Acre'),
            ('America/Santiago', 'Chile/Continental'),
            ('America/Sao_Paulo', 'Brazil/East'),
            ('America/St_Johns', 'Canada/Newfoundland'),
            ('America/Tijuana', 'Mexico/BajaNorte'),
            ('America/Toronto', 'Canada/Eastern'),
            ('America/Vancouver', 'Canada/Pacific'),
            ('America/Whitehorse', 'Canada/Yukon'),
            ('America/Winnipeg', 'Canada/Central'),
            ('Asia/Ashgabat', 'Asia/Ashkhabad'),
            ('Asia/Dhaka', 'Asia/Dacca'),
            ('Asia/Ho_Chi_Minh', 'Asia/Saigon'),
            ('Asia/Hong_Kong', 'Hongkong'),
            ('Asia/Jerusalem', 'Israel Asia/Tel_Aviv'),
            ('Asia/Kathmandu', 'Asia/Katmandu'),
            ('Asia/Kolkata', 'Asia/Calcutta'),
            ('Asia/Macau', 'Asia/Macao'),
            ('Asia/Makassar', 'Asia/Ujung_Pandang'),
            ('Asia/Nicosia', 'Europe/Nicosia'),
            ('Asia/Seoul', 'ROK'),
            ('Asia/Shanghai', 'PRC'),
            ('Asia/Singapore', 'Singapore'),
            ('Asia/Taipei', 'ROC'),
            ('Asia/Tehran', 'Iran'),
            ('Asia/Thimphu', 'Asia/Thimbu'),
            ('Asia/Tokyo', 'Japan'),
            ('Asia/Ulaanbaatar', 'Asia/Ulan_Bator'),
            ('Asia/Yangon', 'Asia/Rangoon'),
            ('Atlantic/Faroe', 'Atlantic/Faeroe'),
            ('Australia/Adelaide', 'Australia/South'),
            ('Australia/Brisbane', 'Australia/Queensland'),
            ('Australia/Broken_Hill', 'Australia/Yancowinna'),
            ('Australia/Darwin', 'Australia/North'),
            ('Australia/Hobart', 'Australia/Tasmania'),
            ('Australia/Lord_Howe', 'Australia/LHI'),
            ('Australia/Melbourne', 'Australia/Victoria'),
            ('Australia/Perth', 'Australia/West'),
            ('Australia/Sydney', 'Australia/NSW'),
            ('Europe/Dublin', 'Eire'),
            ('Europe/Istanbul', 'Turkey Asia/Istanbul'),
            ('Europe/Kyiv', 'Europe/Kiev'),
            ('Europe/Lisbon', 'Portugal'),
            ('Europe/London', 'GB GB-Eire'),
            ('Europe/Warsaw', 'Poland'),
            ('Pacific/Auckland', 'NZ'),
            ('Pacific/Chatham', 'NZ-CHAT'),
            ('Pacific/Easter', 'Chile/EasterIsland'),
            ('Pacific/Honolulu', 'US/Hawaii'),
            ('Pacific/Kanton', 'Pacific/Enderbury'),
            ('Pacific/Kwajalein', 'Kwajalein')
        ) links(target, aliases) where p_zone = any(string_to_array(aliases, ' '))
    ), p_zone)
$$;

create function public.planner_zone_input(p_zone text) returns text
language sql stable strict set search_path = '' as $$
    select name from pg_catalog.pg_timezone_names
    where length(p_zone) <= 100 and name in (p_zone, public.planner_zone_key(p_zone))
        and (p_zone ~ '^(Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc|Brazil|Canada|Chile|Mexico|US)/'
            or public.planner_zone_key(p_zone) <> p_zone)
    order by (name = p_zone) desc limit 1
$$;

-- Called only by guarded calendar writers, with the calendar lock held and
-- the authoritative instant sampled after acquiring it.
create function public.planner_commit_calendar(
    p_account uuid, p_at timestamptz, p_zone text, p_boundary time, p_deadline time,
    p_primary text, p_initiator bytea
) returns text language plpgsql volatile security definer set search_path = '' as $$
declare c record; s public.user_settings%rowtype; initiator bytea; zone_changed boolean;
begin
    select * into c from public.planner_calendar_at(p_account, p_at);
    select * into s from public.user_settings where user_id = p_account;
    select fingerprint into initiator from public.planner_temporary_zone_initiators where user_id = p_account;
    zone_changed := (c.time_zone, s.planner_primary_zone, initiator)
        is distinct from (p_zone, p_primary, p_initiator);
    if not zone_changed and (c.boundary, c.monday_deadline) is not distinct from (p_boundary, p_deadline)
        then return 'unchanged'; end if;
    if (c.time_zone, c.boundary, c.monday_deadline) is distinct from (p_zone, p_boundary, p_deadline) then
        if public.planner_closed_through(p_account, p_at, p_zone, p_boundary, p_deadline) > c.closed_through
            then return 'deadline_passed'; end if;
        insert into public.planner_calendar_seals
            values (p_account, c.closed_through, c.time_zone, c.boundary, c.monday_deadline)
            on conflict do nothing;
    end if;
    insert into public.user_settings
        (user_id, time_zone, logical_day_start, planner_calendar_version, monday_deadline,
         planner_primary_zone, planner_zone_version)
        values (p_account, p_zone, p_boundary, 1, p_deadline, p_primary, zone_changed::integer)
    on conflict (user_id) do update set time_zone = excluded.time_zone,
        logical_day_start = excluded.logical_day_start, monday_deadline = excluded.monday_deadline,
        planner_calendar_version = public.user_settings.planner_calendar_version + 1,
        planner_primary_zone = excluded.planner_primary_zone,
        planner_zone_version = public.user_settings.planner_zone_version + excluded.planner_zone_version;
    if p_initiator is distinct from initiator then
        if p_initiator is null then
            delete from public.planner_temporary_zone_initiators where user_id = p_account;
        else
            insert into public.planner_temporary_zone_initiators values (p_account, p_initiator)
                on conflict (user_id) do update set fingerprint = excluded.fingerprint;
        end if;
    end if;
    return 'applied';
end
$$;

create or replace function public.planner_set_calendar_internal(
    p_account uuid, p_zone text, p_boundary time, p_monday_deadline time, p_version text, p_keep_deadline boolean
) returns text language plpgsql volatile security definer set search_path = '' as $$
declare c record; at_time timestamptz; primary_zone text; initiator bytea; zone text;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() then return 'unavailable'; end if;
    -- Preserve the legacy contract for accepted zone spellings.
    if p_zone is null or p_boundary is null or p_boundary not between time '00:00' and time '04:00'
        or p_monday_deadline >= time '24:00'
        or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_zone) then return 'invalid'; end if;
    perform public.planner_calendar_lock(p_account);
    at_time := public.planner_write_time();
    select * into c from public.planner_calendar_at(p_account, at_time);
    if c.version is distinct from p_version then return 'conflict'; end if;
    if public.planner_zone_key(c.time_zone) = public.planner_zone_key(p_zone) then
        zone := c.time_zone;
        select planner_primary_zone into primary_zone from public.user_settings where user_id = p_account;
        select fingerprint into initiator from public.planner_temporary_zone_initiators where user_id = p_account;
        -- Unlike planner_extend_week, both legacy setters explicitly take a
        -- zone. This also records a first explicit selection of fallback UTC.
        primary_zone := coalesce(primary_zone, zone);
    else
        zone := p_zone;
        primary_zone := p_zone;
    end if;
    return public.planner_commit_calendar(p_account, at_time, zone, p_boundary,
        case when p_keep_deadline then c.monday_deadline else p_monday_deadline end, primary_zone, initiator);
end
$$;

create function public.planner_read_account_zone(p_account uuid, p_detected text, p_profile uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
    select jsonb_build_object(
        'active', c.time_zone, 'active_key', public.planner_zone_key(c.time_zone),
        'primary', s.planner_primary_zone, 'primary_key', public.planner_zone_key(s.planner_primary_zone),
        'temporary', case when i.user_id is not null then c.time_zone end,
        'initiator', coalesce(i.fingerprint = sha256(uuid_send(p_account) || uuid_send(p_profile)), false),
        'detected_key', public.planner_zone_key(public.planner_zone_input(p_detected)),
        'server_now', public.planner_read_time(),
        'next_close_at', case when i.user_id is not null then
            public.planner_resolved_week_deadline(p_account, c.closed_through + 7, c.time_zone, c.boundary, c.monday_deadline) end,
        'calendar_version', c.version, 'zone_version', coalesce(s.planner_zone_version, 0)::text)
    from public.planner_calendar_at(p_account, public.planner_read_time()) c
    left join public.user_settings s on s.user_id = p_account
    left join public.planner_temporary_zone_initiators i on i.user_id = p_account
    where auth.uid() is not null and p_account = auth.uid()
$$;

create function public.planner_change_account_zone(
    p_account uuid, p_action text, p_zone text, p_profile uuid, p_version text, p_zone_version text
) returns text language plpgsql volatile security definer set search_path = '' as $$
declare c record; s public.user_settings%rowtype; at_time timestamptz;
    zone text; primary_zone text; initiator bytea; profile bytea;
begin
    if auth.uid() is null or p_account is distinct from auth.uid() then return 'unavailable'; end if;
    if p_action is null or p_action not in ('initialize', 'temporary', 'primary', 'end', 'auto_end') then return 'invalid'; end if;
    if p_action <> 'end' then
        zone := public.planner_zone_input(p_zone);
        if zone is null then return 'invalid'; end if;
    end if;
    perform public.planner_calendar_lock(p_account);
    at_time := public.planner_write_time();
    select * into c from public.planner_calendar_at(p_account, at_time);
    select * into s from public.user_settings where user_id = p_account;
    if c.version is distinct from p_version or coalesce(s.planner_zone_version, 0)::text is distinct from p_zone_version
        then return 'conflict'; end if;
    select fingerprint into initiator from public.planner_temporary_zone_initiators where user_id = p_account;
    profile := sha256(uuid_send(p_account) || uuid_send(p_profile));
    primary_zone := s.planner_primary_zone;
    if p_action = 'initialize' and primary_zone is not null then return 'unchanged'; end if;
    if p_action = 'temporary' then
        if profile is null or primary_zone is null
            or public.planner_zone_key(zone) = public.planner_zone_key(primary_zone) then return 'invalid'; end if;
        if public.planner_zone_key(zone) = public.planner_zone_key(c.time_zone) then return 'unchanged'; end if;
        initiator := profile;
    elsif p_action in ('end', 'auto_end') then
        if initiator is null then return 'unchanged'; end if;
        if p_action = 'auto_end' and (profile is distinct from initiator
            or public.planner_zone_key(zone) is distinct from public.planner_zone_key(primary_zone))
            then return 'unavailable'; end if;
        zone := primary_zone;
        initiator := null;
    else
        if public.planner_zone_key(zone) = public.planner_zone_key(primary_zone) then
            zone := primary_zone;
        elsif public.planner_zone_key(zone) = public.planner_zone_key(c.time_zone) then
            zone := c.time_zone;
        end if;
        primary_zone := zone;
        initiator := null;
    end if;
    return public.planner_commit_calendar(p_account, at_time, zone, c.boundary, c.monday_deadline, primary_zone, initiator);
end
$$;

revoke all on function public.planner_zone_key(text), public.planner_zone_input(text),
    public.planner_commit_calendar(uuid, timestamptz, text, time, time, text, bytea),
    public.planner_read_account_zone(uuid, text, uuid),
    public.planner_change_account_zone(uuid, text, text, uuid, text, text)
from public, anon, authenticated;
grant execute on function public.planner_read_account_zone(uuid, text, uuid),
    public.planner_change_account_zone(uuid, text, text, uuid, text, text) to authenticated;
