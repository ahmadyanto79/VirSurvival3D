-- =====================================================================
-- OPSIONAL: Jalankan SQL ini di Supabase -> SQL Editor
-- Fungsinya untuk menyimpan Profil, Skin Karakter, Koin & Kayu ke Cloud.
-- Catatan: Multiplayer Real-Time (gerak, mobil/motor, berenang, chat)
-- tetap otomatis jalan lewat Supabase Realtime meskipun SQL ini belum dijalankan.
-- =====================================================================

create table if not exists public.survivor_profiles (
  profile_id text primary key,
  name text not null default 'Survivor',
  customization jsonb not null default '{}'::jsonb,
  coins integer not null default 50,
  wood integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.survivor_profiles enable row level security;

drop policy if exists "Public read survivor_profiles" on public.survivor_profiles;
create policy "Public read survivor_profiles"
  on public.survivor_profiles for select
  using (true);

drop policy if exists "Public insert survivor_profiles" on public.survivor_profiles;
create policy "Public insert survivor_profiles"
  on public.survivor_profiles for insert
  with check (true);

drop policy if exists "Public update survivor_profiles" on public.survivor_profiles;
create policy "Public update survivor_profiles"
  on public.survivor_profiles for update
  using (true);
