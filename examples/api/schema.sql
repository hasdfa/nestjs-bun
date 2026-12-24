create table if not exists users (
  id uuid primary key default uuidv7(),
  email text not null unique,
  password_hash text not null
);

create table if not exists notes (
  id uuid primary key default uuidv7(),
  owner_id uuid not null references users on delete cascade,
  title text not null,
  body text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists notes_by_owner on notes (owner_id, id);

create table if not exists note_revisions (
  id uuid primary key default uuidv7(),
  note_id uuid not null references notes on delete cascade,
  title text not null,
  body text not null,
  replaced_at timestamptz not null default now()
);
create index if not exists note_revisions_by_note on note_revisions (note_id, id);
