# Launch credit accounting (December 17, 2026)
- 10 introductory credits once per account; existing balances retained and no calendar reset.
- The only new purchases are the 20, 60, 150 and 400 consumable packs ($0.99, $2.99, $6.99 and $14.99 US reference prices).
- Canonical accounting value $0.05/credit, 4x provider cost markup; Apple commission and bulk discounts reduce realized net markup. Verify active storefront prices and proceeds before launch.
- Live standard provider rates remain in generation_models. Apply service tier and context to provider costs first, then the unchanged credit markup. Settlement uses actual response tier; default fallback charges standard when confirmed by provider.
- OpenAI Fast: GPT-6 Luna, 6.1 Sol, 6.2 Sol/Astra, 6 Astra, GPT-5.6 family, 5.4 / mini: 2x; GPT-5.5: 2.5x; 4.1 family: 1.75x; 4o-mini: 5/3. Unlisted Fast models not enabled. Grok 4.3/4.7 Priority API: 2x; Grok Build's Fast variant is not an API option.
- OpenAI long-context models: >272k input, 2x input/cache and 1.5x output; Grok >=200k, 2x all token rates. Existing input guards remain unchanged.
- OpenAI Ultrafast GPT-6.2 Sol/Astra: 3x through February 28, 2027 Pacific, then 6x; GPT-6 Astra and 6.1 Sol: 6x. Batch, Flex and background discounts only for explicitly supported models, not new execution choices.
- Grok reasoning low/medium/high uses the same per-token rates, varying actual reasoning usage; output totals include reasoning and are counted once.
- Current live pipeline only intentionally dispatches Fast for Luna outline stages; other calls remain standard. Existing unbounded Fast Luna stages quote the provider output ceiling (128k), without modifying generation limits.
- Provider docs: https://developers.openai.com/api/docs/pricing ; https://developers.openai.com/api/docs/guides/fast-mode ; https://docs.grok.com/developers/pricing ; https://docs.grok.com/developers/advanced-api-usage/priority-processing.

## Live catalog verification (read-only; USD per million tokens)

| Model | Standard input / cached / output | Fast or API Priority input / cached / output |
|---|---:|---:|
| gpt-4.1 | 2.000 / 0.500 / 8.000 | 3.500 / 0.875 / 14.000 |
| gpt-4.1-mini | 0.400 / 0.100 / 1.600 | 0.700 / 0.175 / 2.800 |
| gpt-4o-mini | 0.150 / 0.075 / 0.600 | 0.250 / 0.125 / 1.000 |
| gpt-5.4 | 2.500 / 0.250 / 15.000 | 5.000 / 0.500 / 30.000 |
| gpt-5.4-mini | 0.750 / 0.075 / 4.500 | 1.500 / 0.150 / 9.000 |
| gpt-5.4-nano | 0.200 / 0.020 / 1.250 | Not supported |
| gpt-5.5 | 5.000 / 0.500 / 30.000 | 12.500 / 1.250 / 75.000 |
| gpt-5.6-luna | 0.200 / 0.020 / 1.200 | 0.400 / 0.040 / 2.400 |
| gpt-5.6-sol | 5.000 / 0.500 / 30.000 | 10.000 / 1.000 / 60.000 |
| gpt-5.6-terra | 2.000 / 0.200 / 12.000 | 4.000 / 0.400 / 24.000 |
| gpt-6-astra | 10.000 / 1.000 / 50.000 | 20.000 / 2.000 / 100.000 |
| gpt-6-luna | 0.100 / 0.010 / 0.500 | 0.200 / 0.020 / 1.000 |
| gpt-6.1-sol | 2.000 / 0.100 / 10.000 | 4.000 / 0.200 / 20.000 |
| gpt-6.2-astra | 8.000 / 0.400 / 40.000 | 16.000 / 0.800 / 80.000 |
| gpt-6.2-sol | 2.000 / 0.100 / 10.000 | 4.000 / 0.200 / 20.000 |
| grok-4.3 | 1.250 / 0.200 / 2.500 | 2.500 / 0.400 / 5.000 |
| grok-4.7 | 2.000 / 0.500 / 6.000 | 4.000 / 1.000 / 12.000 |
| text-embedding-3-small | 0.020 / 0.020 / 0.000 | Not supported |

All 18 enabled rows had complete standard rates and a 4x markup at inspection. Fast rates shown are short-context; the threshold multipliers above apply separately.
