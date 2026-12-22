-- AVTO HELP: initial Supabase schema
-- Run this whole file in Supabase Dashboard -> SQL Editor -> New query.

create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default 'Пользователь',
  phone text not null default '',
  role text not null default 'driver' check (role in ('driver', 'mechanic', 'electrician')),
  is_approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.requests (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null references public.profiles(id) on delete restrict,
  specialty text not null check (specialty in ('mechanic', 'electrician')),
  vehicle text not null check (char_length(vehicle) between 2 and 90),
  description text not null check (char_length(description) between 4 and 700),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  status text not null default 'open' check (status in ('open', 'accepted', 'on_the_way', 'completed', 'cancelled')),
  accepted_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint accepted_request_has_master check (status not in ('accepted', 'on_the_way', 'completed') or accepted_by is not null)
);

create index if not exists requests_status_created_at_idx on public.requests(status, created_at desc);
create index if not exists requests_specialty_status_idx on public.requests(specialty, status);
create index if not exists requests_created_by_idx on public.requests(created_by);

-- Create a profile automatically when a user signs up.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  requested_role text;
begin
  requested_role := coalesce(new.raw_user_meta_data ->> 'role', 'driver');
  if requested_role not in ('driver', 'mechanic', 'electrician') then
    requested_role := 'driver';
  end if;

  insert into public.profiles (id, full_name, phone, role)
  values (
    new.id,
    coalesce(nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''), 'Пользователь'),
    coalesce(trim(new.raw_user_meta_data ->> 'phone'), ''),
    requested_role
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_avto_help on auth.users;
create trigger on_auth_user_created_avto_help
after insert on auth.users
for each row execute procedure public.handle_new_user();

-- Enable RLS. Profiles are private; requests are accessed through controlled RPCs.
alter table public.profiles enable row level security;
alter table public.requests enable row level security;

drop policy if exists "profile owner can read" on public.profiles;
create policy "profile owner can read" on public.profiles
for select to authenticated using (id = auth.uid());

drop policy if exists "profile owner can update" on public.profiles;
create policy "profile owner can update" on public.profiles
for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- Only authenticated users can create a request in the real backend.
drop policy if exists "drivers can create their own requests" on public.requests;
create policy "drivers can create their own requests" on public.requests
for insert to authenticated with check (
  created_by = auth.uid()
  and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'driver')
);

-- Direct reads and updates of raw request rows are deliberately not granted.
revoke all on public.requests from anon, authenticated;
grant insert (created_by, specialty, vehicle, description, latitude, longitude) on public.requests to authenticated;
revoke all on public.profiles from anon, authenticated;
grant select (id, full_name, phone, role, is_approved, created_at, updated_at) on public.profiles to authenticated;
grant update (full_name, phone) on public.profiles to authenticated;

-- List active requests. Other users receive rounded coordinates until a job is accepted.
create or replace function public.list_requests()
returns table (
  id uuid,
  created_by uuid,
  specialty text,
  vehicle text,
  description text,
  latitude double precision,
  longitude double precision,
  status text,
  accepted_by uuid,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    r.id,
    case when auth.uid() = r.created_by then r.created_by else null end as created_by,
    r.specialty,
    r.vehicle,
    r.description,
    case when auth.uid() = r.created_by or auth.uid() = r.accepted_by
      then r.latitude else round(r.latitude::numeric, 3)::double precision end as latitude,
    case when auth.uid() = r.created_by or auth.uid() = r.accepted_by
      then r.longitude else round(r.longitude::numeric, 3)::double precision end as longitude,
    r.status,
    case when auth.uid() = r.accepted_by then r.accepted_by else null end as accepted_by,
    r.created_at
  from public.requests r
  where r.status in ('open', 'accepted', 'on_the_way', 'completed')
  order by r.created_at desc
  limit 150;
$$;

grant execute on function public.list_requests() to anon, authenticated;

-- Atomic order acceptance prevents two specialists from taking the same job.
create or replace function public.accept_request(p_request_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_id uuid := auth.uid();
  caller_role text;
  approved boolean;
  accepted_id uuid;
begin
  if caller_id is null then raise exception 'Войдите в аккаунт мастера.'; end if;

  select p.role, p.is_approved into caller_role, approved
  from public.profiles p where p.id = caller_id;

  if caller_role not in ('mechanic', 'electrician') then
    raise exception 'Для принятия заявок нужен профиль мастера.';
  end if;
  if not coalesce(approved, false) then
    raise exception 'Профиль мастера ещё не подтверждён администратором.';
  end if;

  update public.requests r
  set status = 'accepted', accepted_by = caller_id, updated_at = now()
  where r.id = p_request_id and r.status = 'open' and r.specialty = caller_role
  returning r.id into accepted_id;

  if accepted_id is null then raise exception 'Заявка уже принята или не подходит вашей специализации.'; end if;
  return accepted_id;
end;
$$;

grant execute on function public.accept_request(uuid) to authenticated;

-- Only the assigned master can move a job forward; its owner can cancel an open request.
create or replace function public.change_request_status(p_request_id uuid, p_new_status text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_id uuid := auth.uid();
begin
  if caller_id is null then raise exception 'Войдите в аккаунт.'; end if;

  if p_new_status = 'cancelled' then
    update public.requests
    set status = 'cancelled', updated_at = now()
    where id = p_request_id and created_by = caller_id and status = 'open';
  elsif p_new_status = 'on_the_way' then
    update public.requests
    set status = 'on_the_way', updated_at = now()
    where id = p_request_id and accepted_by = caller_id and status = 'accepted';
  elsif p_new_status = 'completed' then
    update public.requests
    set status = 'completed', updated_at = now()
    where id = p_request_id and accepted_by = caller_id and status = 'on_the_way';
  else
    raise exception 'Недопустимый статус.';
  end if;

  if not found then raise exception 'Нет прав на изменение или статус уже изменён.'; end if;
end;
$$;

grant execute on function public.change_request_status(uuid, text) to authenticated;

-- A participant can see the other party's contact only after the request is accepted.
create or replace function public.get_counterparty_contact(p_request_id uuid)
returns table (full_name text, phone text)
language sql
stable
security definer
set search_path = public
as $$
  select p.full_name, p.phone
  from public.requests r
  join public.profiles p on p.id = case when auth.uid() = r.created_by then r.accepted_by else r.created_by end
  where r.id = p_request_id
    and r.status in ('accepted', 'on_the_way', 'completed')
    and (auth.uid() = r.created_by or auth.uid() = r.accepted_by)
  limit 1;
$$;

grant execute on function public.get_counterparty_contact(uuid) to authenticated;

-- Helpful admin query: approve a mechanic/electrician after checking their details.
-- Example (replace the email):
-- update public.profiles p set is_approved = true
-- from auth.users u where p.id = u.id and u.email = 'master@example.com';
