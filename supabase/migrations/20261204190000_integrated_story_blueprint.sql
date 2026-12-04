-- Isolated StoryDonkey experiment. Legacy planning rows remain readable and
-- continue using their existing stages; these columns only identify and carry
-- the optional integrated blueprint path.
alter table public.outline_suggestion_runs
  add column if not exists planning_path text not null default 'legacy_v1',
  add column if not exists story_blueprint jsonb;

alter table public.outlines
  add column if not exists planning_path text not null default 'legacy_v1',
  add column if not exists story_blueprint jsonb;

comment on column public.outline_suggestion_runs.story_blueprint is
  'Complete paid integrated StoryDonkey blueprint; retained before technical packaging.';
comment on column public.outlines.story_blueprint is
  'Accepted authoritative StoryDonkey blueprint, distinct from authored recipe and realized memory.';
