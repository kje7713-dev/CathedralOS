# xAI Grok activation smoke test (post-deployment, operator-authorized)

This procedure is intentionally non-executing until the operator authorizes
deployment, installs `XAI_API_KEY` in Supabase Edge Function secrets, and sets
an explicit live-generation budget. `backend-health.xaiKeyConfigured` is only
secret presence; authenticated `generation-models` performs discovery.

## Acceptance gates

### Gate A — live credential and discovery validation (**OWNER HANDOFF — NOT EXECUTED BY AGENT**)

Using the configured credential, call `/me`, `/models`,
`/language-models`, and exact model-detail endpoints where supported. Record
only status, duration, sanitized category, exact returned IDs, and correlation
ID. Never print keys, headers, raw bodies, or account identifiers. Confirm no
generation credits are consumed.

### Gate B — backend capability validation (**OWNER HANDOFF — NOT EXECUTED BY AGENT**)

Call the authenticated `generation-models` endpoint. Confirm both Grok rows
appear only when the provider returns their exact IDs, verified pricing is
present, OpenAI remains available during xAI failure, and the deployed
function version matches the tested implementation. Inspect protected logs
using the returned correlation ID.

### Gate C — minimal live inference (**OWNER HANDOFF — NOT EXECUTED BY AGENT; separate budget required**)

With explicit provider-cost approval, execute one bounded inference per
accessible Grok model through the existing adapter. Verify request/response
model identity, reasoning configuration, parsing, usage, and settlement. Do
not charge customer credits.

### Gate D — actual application workflow (**OWNER HANDOFF — NOT EXECUTED BY AGENT**)

In an authorized TestFlight build, select Grok explicitly in outline and prose
pickers, verify the exact submitted model ID and backend resolution, then run
the New Street Boys outline only under a separately approved generation budget.
Compare against the unchanged Luna baseline; do not alter creative prompts.

The four gates remain owner handoff actions. No live gate is claimed complete from mocked tests or green CI.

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
