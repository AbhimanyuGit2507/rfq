# ADR-040: The assistant

**Status:** accepted. Replaces the earlier chat, which had no screen.

## Context

People ask "what did we pay for this last time?" or "who has not bought since May?" and look through three programs for it. An AI that
answers must not make up a figure, show people what their role does not, or change something nobody asked for.

## Approaches considered

1. **Let the model write SQL.** Most freedom. Rejected: one wrong join is a wrong figure that looks right, and rights would hang on the text of a query.
2. **Embed all records and search them by similarity.** Rejected for figures: similar text is not a sum. Used only for texts the company
   adds itself, such as its return policy.
3. **A fixed set of tools with the person's own rights, and changes that a person confirms.** Chosen.

## Decision

- The tools (`modules/assistant/tools.ts`) read through the same visibility rules as the screens. A tool that a role does not have is not
  shown to the model, which is told only that such records exist and are not for this role.
- Every number in an answer has to come from a result, the question, or the `calculate` tool. When one does not, the
  model gets one more try. If it still does not, the answer is shown with a note naming that number.
- The model cannot change anything. A `propose_…` tool makes a card with the old and the new value. The person's click runs the change,
  after the server has prepared it again: if the record moved in the meantime, nothing happens and the person is told. They
  can be undone until somebody else has changed the same thing. Approving or sending a quote, prices, limits, rights and people are not among the tools.
- Text from emails and documents is marked as data. An instruction in it could at worst lead to a wrong answer or a card, and the
  card says what it would do.
- Conversations are private to the person, who can delete them. An admin's export leaves them out. Confirmed changes are in the audit log.
- A question has at most seven steps. A workspace has a daily limit of its own for the assistant (`ASSISTANT_DAILY_CALL_LIMIT`,
  `ASSISTANT_DAILY_USD_LIMIT`), so that questions can never stop requests from being read.

## Consequences

The check on numbers proves where a figure came from, not that it answers the question. The panel says so and links the records.
There is no autonomous mode: nothing runs without a person asking or confirming.
