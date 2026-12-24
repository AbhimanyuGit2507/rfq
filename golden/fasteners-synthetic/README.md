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

With a real model, which also gets the plain-sentence emails in `real-model-cases.json`:

    cd backend && ACCURACY_PROVIDER=groq ACCURACY_API_KEY=... npx vitest run --config vitest.integration.config.ts test/accuracy.integration.test.ts

`ACCURACY_MODEL` picks another model. A run needs about 60 calls and 100,000 tokens, so Groq's free plan allows one or
two a day per model. Only these made-up lines are sent.

## Results

| Run | Clear lines filled in | Wrong items | Right item offered when asking |
| --- | --- | --- | --- |
| First, before any tuning | 12 of 17 | 0 | 11 of 12 |
| After teaching the parser noun-first ERP names | 16 of 17 | 0 | 8 of 8 |
| After adding 11 lines with words the parser does not know, and asking about them | 17 of 18 | 0 | all |
| After adding a list with size, length and grade in columns of their own | 22 of 23 | 0 | all |

The later rows were tuned on these lines, so they are a regression check and not a measure of accuracy on unseen ones.
The remaining miss is deliberate: the buyer asked for 316, the item is A4-80, and the strength class was never stated.

### With a real model

| Run | Clear lines filled in | Wrong items | Wrong quantities | Lost or invented lines |
| --- | --- | --- | --- | --- |
| gpt-oss-120b, first run, first 46 lines | 11 of 18 | 0 | not checked | 0 |
| gpt-oss-120b, after ignoring facts the model repeats under another name; 15 new lines | 27 of 31 | 0 | 1 | 0 |
| gpt-oss-20b, after the last fixes | 29 of 31 | 0 | 0 | 0 |

The wrong quantity was "four hundred" in words, which came through as no quantity. The nine plain-sentence lines were
written, with their answers, before any model saw them; the fixes after the second run were made with them in view.

Not covered: most requests to review the suggestions (`rerank`) were larger than the free plan accepts, so the order of
suggestions and the model's doubts are hardly tested. Scans, voicemail and vendor replies are not in this set.
