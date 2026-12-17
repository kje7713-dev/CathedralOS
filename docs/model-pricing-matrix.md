# StoryDonkey model-pricing matrix

Audit date: 2026-12-17. Provider documentation was checked against the
official OpenAI pricing page and xAI model-pricing documentation. Rates below
are provider USD per 1M tokens unless noted otherwise; the database remains the
runtime source of truth only after a row is marked `verified`.

## Runtime policy

| Provider/model family | Standard | Cached input | Cache write | Long-context rule | Fast/ultrafast/batch/flex/background | App use |
|---|---:|---:|---:|---|---|---|
| OpenAI GPT-4o/4.1 legacy rows | Catalog snapshot | Catalog snapshot | Not enabled unless separately verified | Not enabled by default | Not enabled unless a verified tier row exists | Legacy/customer selection where enabled |
| OpenAI GPT-5.x/5.6 rows | Catalog snapshot | Catalog snapshot | Required for models that declare it | Admission stays below the configured threshold | Requesting `fast` is allowed only when the model has verified tier pricing; unsupported tiers stay disabled | Outline/prose delegation |
| OpenAI GPT-6.x rows | Official model row required | Official model row required | Required for GPT-6.2 rows | Long-context threshold is stored per model | No silent premium or promotional tier assumptions | Discovery/selection only after guarded promotion |
| xAI Grok 4.3/4.7 | `$1.25/$2.00` input; `$2.50/$6.00` output in current catalog | `$0.20/$0.50` input | Not supported | `>=200k` prompt pricing is distinct; catalog keeps these rows unavailable until verified against the current endpoint | Fast/Batch/Flex/background are not enabled | Customer selection only after authenticated discovery |
| OpenAI `text-embedding-3-small` | `$0.02` input | Provider does not expose a separate app tier | N/A | N/A | Fast/Batch/Flex not enabled by the app | Scene-memory embeddings |
| OpenAI image generation | Per-image/provider response pricing, not token pricing | N/A | N/A | N/A | No unsupported tier is enabled | AI cover, fixed 20-credit customer charge |

The application currently uses standard processing for billable calls unless a
verified model/service-tier row says otherwise. Reasoning effort (`low`,
`medium`, `high`) changes token consumption; it is not a processing-price tier.
Provider-reported usage, including reasoning tokens and cached/cache-write
tokens, must be used for settlement. A requested tier must never override an
effective tier returned by the provider.

## Catalog inventory

These are the model IDs found in the catalog migrations and delegated paths on
the audit date. “Catalog” means the row must be independently verified before
it is eligible for billing; it does not assert that every historical row is
currently enabled.

| Model ID / family | Provider | Kind | Runtime use | Pricing authority |
|---|---|---|---|---|
| `gpt-4o-mini`, `gpt-4.1-mini`, `gpt-4.1-nano`, `gpt-4o`, `gpt-4.1` | OpenAI | text | default/legacy prose, extraction, coherence | `generation_models` verified row |
| `gpt-5.4-nano`, `gpt-5.4-mini`, `gpt-5.4`, `gpt-5.5` | OpenAI | text | customer/delegated generation where enabled | `generation_models` verified row |
| `gpt-5.6-luna`, `gpt-5.6-terra`, `gpt-5.6-sol` | OpenAI | text | outline/delegated stages | standard/cache-write row; Fast only with separate rates |
| `gpt-6-luna`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6.2-sol`, `gpt-6.2-astra` | OpenAI | text | guarded discovery/creative stages | exact current provider row required |
| `grok-4.3`, `grok-4.7` | xAI | text | authenticated discovery/customer selection | standard and long-context rows |
| `text-embedding-3-small` (and legacy `text-embedding-3-large` references) | OpenAI | embedding | scene memory and EPUB synopsis | embedding-specific input rate |
| `gpt-image-1` | OpenAI | image | AI cover generation | per-image/token provider response, fixed 20-credit customer charge |

## Required operator verification before release

1. Reconcile every enabled `generation_models` row against the exact provider
   documentation URL and effective date, including long-context thresholds and
   promotional expiration dates.
2. Populate separate Fast/Ultrafast/Batch/Flex/background rates only when the
   provider supports that tier for that exact model. Leave unsupported values
   null and the tier unavailable.
3. Confirm App Store Connect localized prices for 20/$0.99, 60/$2.99,
   150/$6.99, and 400/$14.99; the app displays StoreKit `displayPrice` rather
   than hardcoded currency.

Sources:

- OpenAI: https://developers.openai.com/api/docs/pricing
- xAI: https://docs.grok.com/developers/models

## Credit-package economics

The canonical accounting value remains $0.05 per credit and the provider
markup remains 4x. Apple proceeds below exclude taxes and show the two required
commission scenarios; they are not a price recommendation.

| Pack | Face value | 15% proceeds/credit | 30% proceeds/credit | Intro grant proceeds |
|---|---:|---:|---:|---:|
| 20 for $0.99 | $1.00 | $0.042075 | $0.034650 | $0 |
| 60 for $2.99 | $3.00 | $0.042358 | $0.034883 | $0 |
| 150 for $6.99 | $7.50 | $0.039610 | $0.032620 | $0 |
| 400 for $14.99 | $20.00 | $0.031854 | $0.026233 | $0 |

The 400-credit pack has the lowest Apple proceeds per credit and therefore
must be tested against the most expensive supported model, long-context
premium, Fast tier, and cover scenarios before enabling those combinations.
No retail price or quantity is changed by this PR. A fixed 20-credit AI cover
charge remains a $1.00 canonical customer charge; its profitability depends on
the verified image-provider cost and the purchaser's actual Apple proceeds.
