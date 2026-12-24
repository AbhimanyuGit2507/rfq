# Synthetic fastener lines

Written by hand to look like buyer emails, scored against the catalog in `packages/eval/src/synthetic-catalog.ts`.
The expected answers were written before the first run. **This is not customer data.** It shows that the pipeline
refuses to guess on known traps; it cannot show how accurate the product is for a real distributor. That number has
to come from a customer's own past emails and the quotes that were sent.

`expect` is a SKU, `choose` (a careful rep would ask or pick), or `none` (not in the catalog).

Run it through the real pipeline:

    cd backend && npx vitest run --config vitest.integration.config.ts test/accuracy.integration.test.ts

By default the language model is the built-in mock, so this measures reading CSVs, parsing sizes, search and the
match decision, not how well a model reads a messy email.

## Results

| Run | Clear lines filled in | Wrong items | Right item offered when asking |
| --- | --- | --- | --- |
| First, before any tuning | 12 of 17 | 0 | 11 of 12 |
| After teaching the parser noun-first ERP names | 16 of 17 | 0 | 8 of 8 |
| After adding 11 lines with words the parser does not know, and asking about them | 17 of 18 | 0 | all |

The later rows were tuned on these lines, so they are a regression check and not a measure of accuracy on unseen ones.
The remaining miss is deliberate: the buyer asked for 316, the item is A4-80, and the strength class was never stated.
