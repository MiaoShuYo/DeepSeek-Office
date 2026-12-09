# Agent and group usage costs

## Decision

Keep token accounting in DS Bot's existing `usage.sqlite` ledger and expose cost reporting in the existing Usage settings page. Do not add a second token counter or use an Agent's current model setting to reinterpret old calls. Each Session attempt keeps the provider and model captured from its own DSH request header/context, plus the disjoint token buckets that DSH logged.

The installed public DSH contracts expose provider-reported input/output and optional cache/reasoning token counts. They do not expose a monetary amount, currency, or text-token price. DSH route pricing is for estimating image tokens, not a billed model-call amount. Therefore this feature will not claim to show provider invoices or actual charges.

Users may enter a manual rate for an exact provider/model route: uncached input, cache read, cache write, and output, per million tokens, and one currency. Rates are versioned with an effective time in the Usage ledger. A call before the first configured rate remains unpriced; a rate change never silently reprices earlier calls. A configured rate, including an explicit zero, produces an estimate. Currency totals remain separate and are never converted.

## Attribution

The Agent view sums each Bot or DSH Agent's own chat and group Session calls, once, by the provider/model route recorded on that call. The group view includes only Bot/Agent calls from Sessions mapped to that stable room ID and marked as group use. It does not add each member's global Agent total. The group-to-Session relation is persisted so removed or renamed rooms retain their identity when it was observed. Calls whose old group cannot be proven stay unattributed rather than being assigned by guess.

## Accounting

`inputTokens` is uncached input. `cacheReadTokens` and `cacheWriteTokens` are separate billing buckets; `outputTokens` includes any reasoning subset. Totals add these disjoint buckets exactly once and never add `totalTokens` or `reasoningTokens` again. Cost estimates use the same four buckets and their exact-route configured rates.

Reports show priced estimates by currency and also the call and token totals with no rate. A zero estimate is distinct from an unpriced call. If DSH later exposes authoritative billed amounts through a public contract, that source must be retained and labelled separately from estimates.

## Verification

Use synthetic logs from two providers with identical model names, model switches, private and multiple group Sessions, cache buckets, configured zero rates, missing rates, rate changes, and multiple currencies. Run tests only against temporary DSH plugin state; never read `~/.dsh`, account balances, credentials, or real chats, and never make a real model call.

## Delivered behavior

The report appears in the overview of the existing **Settings → Usage** page. **By Agent** combines that Bot or DSH Agent's own chat and group calls; **By group** includes only calls attributed to that stable room, with the calling Agent/provider/model shown in the expanded route rows. Both views use the existing usage ledger. Unattributed calls remain out of named groups.

Each route can have a user-entered currency and four rates per million tokens (input, cache read, cache write, output). A rate version is written with its effective time and the call row stores the version used. Existing v2 ledger rows migrate with no rate ID, so they stay unpriced unless a later logged call's timestamp is after a configured rate became effective. Editing or disabling a rate does not change earlier call snapshots. A configured all-zero rate remains a priced estimate; an absent rate remains unpriced. Currency totals are never converted.

The estimate editor and report distinguish an estimate from an invoice: the public DSH token usage view has no provider-billed amount or currency for text calls. An estimate uses only the rate the user entered; no provider retail price or guessed default is supplied. Token buckets remain disjoint: cache read/write are not folded together in the cost report, and reasoning tokens are not added to output a second time.

Regression coverage includes the real plugin `usage` and `usage-rate-set` channel routes over temporary ledgers, rate/call-price persistence across plugin restart, schema-v2 migration, exact provider/model matching with duplicate model names, multi-currency and zero/missing rates, input/cache/output separation, and Agent/group aggregation. No real model call is part of verification.
