truncate notes, comments;

-- Ten owners with 1000 notes each. IDs are fixed so that every run requests the same rows.
insert into notes (id, owner_id, title, body, created_at, updated_at)
select ('00000000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid,
  ('00000000-0000-7000-9000-' || lpad((n / 1000)::text, 12, '0'))::uuid,
  'Note ' || n, repeat('Lorem ipsum dolor sit amet. ', 8),
  timestamptz '2026-01-01 00:00:00.123Z' + n * interval '1 second',
  timestamptz '2026-01-01 00:00:00.123Z' + n * interval '1 second'
from generate_series(0, 9999) n;

insert into comments (id, note_id, body, created_at)
select ('00000000-0000-7000-a000-' || lpad(n::text, 12, '0'))::uuid,
  ('00000000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid,
  'First comment', timestamptz '2026-02-01 00:00:00.123Z'
from generate_series(0, 9999) n;
