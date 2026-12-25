create table notes (
  id uuid primary key default uuidv7(),
  owner_id uuid not null,
  title text not null,
  body text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index notes_by_owner on notes (owner_id, id);

create table comments (
  id uuid primary key default uuidv7(),
  note_id uuid not null references notes on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);
create index comments_by_note on comments (note_id, id);
