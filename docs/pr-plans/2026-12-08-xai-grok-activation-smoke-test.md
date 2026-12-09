# xAI Grok activation smoke test (post-deployment, operator-authorized)

This procedure is intentionally non-executing until the operator authorizes
deployment, installs `XAI_API_KEY` in Supabase Edge Function secrets, and sets
an explicit live-generation budget. It requires no source or SQL changes.

1. Install/rotate `XAI_API_KEY`; verify `backend-health` reports only
   `xaiKeyConfigured: true` (never print the key or its hash).
2. Call the authenticated `generation-models` endpoint. Confirm `grok-4.3`
   and `grok-4.7` are listed only when the non-billable xAI Models request
   reports the exact IDs. Confirm removing/invalidating the key removes them.
3. In the app, confirm Grok appears in both outline and prose pickers while
   Luna remains the default. Record the selected model and reasoning effort.
4. Using the authorized New Street Boys recipe and unchanged creative
   instructions, run one `legacy_v1` Grok 4.3 outline. Record sections,
   projected words, arc-beat coverage, acceptance result, and settled credits.
   Inspect creative quality; mocked tests are not evidence of live quality.
5. Accept the outline and generate one initial chapter. Confirm persisted
   chapter memory and the next-chapter continuity context reference the
   correct output.
6. Repeat with Grok 4.7 only under a separately approved budget. Compare both
   against the recorded Luna baseline without changing prompts.

Rollback: remove `XAI_API_KEY` or disable the xAI catalog rows; OpenAI models
remain available and existing persisted Grok/OpenAI run identities are not
rewritten. Do not refund, edit balances, or rerun a paid request as part of
this smoke test without separate authorization.

## Compatibility matrix (official docs checked 2026-12-08)

| Model | ID | Context | Structured output | Reasoning | App effort | Pricing guard |
|---|---|---:|---|---|---|---|
| Grok 4.3 | `grok-4.3` | 1,000,000 | yes | yes | low/medium/high | reject estimated input above 190,000 |
| Grok 4.7 | `grok-4.7` | 500,000 | yes | yes | low/medium/high | reject estimated input above 190,000 |

The Responses request uses `store:false`, documented `search_parameters.mode`
`off`, `reasoning.effort`, `max_output_tokens`, and `text.format` JSON Schema.
The provider reports `output_tokens` as completion plus reasoning tokens; the
runner therefore charges that field once and records `reasoning_tokens` only
for diagnostics. xAI documents `cost_in_usd_ticks` as 10,000,000,000 ticks per
USD. Sources: [Responses API](https://docs.x.ai/developers/rest-api-reference/inference/responses),
[Grok 4.3](https://docs.x.ai/developers/models/grok-4.3),
[Grok 4.7](https://docs.x.ai/developers/models/grok-4.7), and
[pricing](https://docs.x.ai/developers/pricing).

## Deployment manifest

1. Apply `20261208200000_add_xai_grok_catalog.sql`.
2. Deploy the shared generate-story provider/model modules and the
   `generate-story`, `outline-from-recipe`, `run-outline`,
   `generation-models`, and `backend-health` Edge Functions.
3. Deploy the iOS build containing the server capability decoding and Grok
   picker entries. No later build is required for key activation.
4. Only after deployment, install `XAI_API_KEY` in Supabase Edge Function
   secrets. No model rows, feature flags, pricing secrets, or base-URL secret
   are required.
5. Run the smoke test above. To roll back, remove the secret; do not rewrite
   historical run identities.
