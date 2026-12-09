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
