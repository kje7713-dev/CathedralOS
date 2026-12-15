-- Enable exact GPT-6.2 creative models only when discovery and verified
-- standard text-generation pricing have already established eligibility.
-- Cache-write rates are explicit in the official model pricing tables:
-- https://developers.openai.com/api/docs/models/gpt-6.2-sol
-- https://developers.openai.com/api/docs/models/gpt-6.2-astra
-- Do not modify other model choices, defaults, or customer billing policy.

update public.generation_models
set
  enabled = true,
  display_name = case id
    when 'gpt-6.2-sol' then 'GPT-6.2 Sol'
    when 'gpt-6.2-astra' then 'GPT-6.2 Astra'
    else display_name
  end,
  provider_cache_write_usd_per_1m = coalesce(
    provider_cache_write_usd_per_1m,
    case id
      when 'gpt-6.2-sol' then 2.5
      when 'gpt-6.2-astra' then 10
    end
  ),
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
  and (provider_cache_write_usd_per_1m is null or provider_cache_write_usd_per_1m > 0);
