-- Model-specific processing-tier pricing. Null Fast rates mean Fast is not
-- supported by the application for that model; callers must fail closed.
-- Do not copy Standard rates into these columns without provider evidence.

alter table public.generation_models
  add column if not exists provider_fast_input_usd_per_1m numeric(18,9),
  add column if not exists provider_fast_cached_input_usd_per_1m numeric(18,9),
  add column if not exists provider_fast_cache_write_usd_per_1m numeric(18,9),
  add column if not exists provider_fast_output_usd_per_1m numeric(18,9);

comment on column public.generation_models.provider_fast_input_usd_per_1m is
  'Verified provider Fast-tier input rate; null disables Fast for this model.';
comment on column public.generation_models.provider_fast_output_usd_per_1m is
  'Verified provider Fast-tier output rate; null disables Fast for this model.';
