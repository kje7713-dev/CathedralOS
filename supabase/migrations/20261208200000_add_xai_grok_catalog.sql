-- Add the initial xAI text-generation catalog. Rows are deliberately
-- provider_available=false: the Edge runtime promotes them only after a
-- non-billable authenticated GET /v1/models confirms the exact model ID.
-- This keeps direct table reads and pre-key clients fail-closed.
insert into public.generation_models (
  id, provider, provider_model, display_name, description,
  input_credit_rate, output_credit_rate, minimum_charge_credits,
  max_output_tokens, enabled, sort_order, provider_available, model_kind,
  pricing_state, pricing_verified_at, pricing_source_url,
  provider_input_usd_per_1m, provider_cached_input_usd_per_1m,
  provider_output_usd_per_1m, billing_multiplier, cache_mode,
  cache_write_pricing_required
) values
  ('grok-4.3', 'xai', 'grok-4.3', 'Grok 4.3',
   'xAI Grok 4.3 for user-selected outline and prose generation.',
   1, 1, 0.25, null, true, 65, false, 'text_generation', 'verified', now(),
   'https://docs.x.ai/developers/models/grok-4.3', 1.25, 0.20, 2.50, 4.0, 'none', false),
  ('grok-4.7', 'xai', 'grok-4.7', 'Grok 4.7',
   'xAI Grok 4.7 for user-selected outline and prose generation.',
   1, 1, 0.25, null, true, 75, false, 'text_generation', 'verified', now(),
   'https://docs.x.ai/developers/models/grok-4.7', 2.00, 0.50, 6.00, 4.0, 'none', false)
on conflict (id) do update set
  provider = excluded.provider,
  provider_model = excluded.provider_model,
  display_name = excluded.display_name,
  description = excluded.description,
  enabled = excluded.enabled,
  sort_order = excluded.sort_order,
  provider_available = false,
  model_kind = excluded.model_kind,
  pricing_state = excluded.pricing_state,
  pricing_verified_at = excluded.pricing_verified_at,
  pricing_source_url = excluded.pricing_source_url,
  provider_input_usd_per_1m = excluded.provider_input_usd_per_1m,
  provider_cached_input_usd_per_1m = excluded.provider_cached_input_usd_per_1m,
  provider_output_usd_per_1m = excluded.provider_output_usd_per_1m,
  billing_multiplier = excluded.billing_multiplier,
  cache_mode = excluded.cache_mode,
  cache_write_pricing_required = excluded.cache_write_pricing_required,
  updated_at = now();
