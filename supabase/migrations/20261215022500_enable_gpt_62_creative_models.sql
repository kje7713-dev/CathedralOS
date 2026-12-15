-- Enable exact GPT-6.2 creative models only when discovery and independently
-- verified standard text-generation and cache-write pricing have established
-- eligibility.
-- Cache-write rates are explicit in the official model pricing tables:
-- https://developers.openai.com/api/docs/models/gpt-6.2-sol
-- https://developers.openai.com/api/docs/models/gpt-6.2-astra
-- Do not modify other model choices, defaults, or customer billing policy.

update public.generation_models
set
  enabled = case
    when provider_cache_write_usd_per_1m is not null
      and provider_cache_write_usd_per_1m > 0 then true
    else enabled
  end,
  display_name = case id
    when 'gpt-6.2-sol' then 'GPT-6.2 Sol'
    when 'gpt-6.2-astra' then 'GPT-6.2 Astra'
    else display_name
  end,
  -- Never invent a cache-write rate. Pricing sync must provide it from an
  -- exact official pricing row before either model becomes selectable.
  provider_cache_write_usd_per_1m = provider_cache_write_usd_per_1m,
  cache_write_pricing_required = true,
  updated_at = now()
where id in ('gpt-6.2-sol', 'gpt-6.2-astra')
  and provider = 'openai'
  and provider_model = id
  and provider_available = true
  and model_kind = 'text_generation'
  and pricing_state = 'verified'
  and pricing_verified_at is not null
  and coalesce(provider_input_usd_per_1m, 0) > 0
  and coalesce(provider_output_usd_per_1m, 0) > 0
  and provider_cached_input_usd_per_1m >= 0
  and coalesce(billing_multiplier, 0) > 0
  ;

-- Catalog discovery can happen before pricing verification. Re-run the same
-- guarded promotion whenever a GPT-6.2 row is inserted or its pricing changes,
-- so ordering cannot leave a valid model permanently hidden.
create or replace function public.promote_gpt62_creative_model()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if NEW.provider = 'openai'
     and NEW.id in ('gpt-6.2-sol', 'gpt-6.2-astra')
     and NEW.provider_model = NEW.id then
    if NEW.model_kind = 'unknown' or NEW.cache_write_pricing_required is not true then
      update public.generation_models
         set model_kind = case when model_kind = 'unknown' then 'text_generation' else model_kind end,
             cache_write_pricing_required = true,
             updated_at = now()
       where id = NEW.id
         and (model_kind = 'unknown' or cache_write_pricing_required is not true);
    elsif NEW.provider_available = true
      and NEW.model_kind = 'text_generation'
      and NEW.pricing_state = 'verified'
      and NEW.pricing_verified_at is not null
      and coalesce(NEW.provider_input_usd_per_1m, 0) > 0
      and coalesce(NEW.provider_output_usd_per_1m, 0) > 0
      and NEW.provider_cached_input_usd_per_1m >= 0
      and coalesce(NEW.provider_cache_write_usd_per_1m, 0) > 0
      and coalesce(NEW.billing_multiplier, 0) > 0
      and NEW.enabled is not true then
      update public.generation_models
         set enabled = true,
             display_name = case id
               when 'gpt-6.2-sol' then 'GPT-6.2 Sol'
               when 'gpt-6.2-astra' then 'GPT-6.2 Astra'
               else display_name
             end,
             updated_at = now()
       where id = NEW.id and enabled is not true;
    end if;
  end if;
  return NEW;
end;
$$;

revoke all on function public.promote_gpt62_creative_model() from public;
grant execute on function public.promote_gpt62_creative_model() to service_role;

drop trigger if exists promote_gpt62_creative_model on public.generation_models;
create trigger promote_gpt62_creative_model
after insert or update of provider_available, model_kind, pricing_state,
  pricing_verified_at, provider_input_usd_per_1m,
  provider_cached_input_usd_per_1m, provider_cache_write_usd_per_1m,
  provider_output_usd_per_1m, billing_multiplier,
  cache_write_pricing_required, enabled
on public.generation_models
for each row execute function public.promote_gpt62_creative_model();
