# ADR-048: Each company's own learner

Status: accepted, December 2026

## Why

Cross-references remember what one customer wrote, word for word. They say nothing about a wording several customers use, about how sure to be when a wording was quoted with two items, or about how often the memory is right. A company with years of quotes also starts from nothing. The learner fills that gap from the company's own quotes, and has to prove itself on them before it decides anything.

## What it is

- `learning_examples` holds one row for each line somebody stood behind: what the buyer wrote, the item, the customer, the quote and the date. Rows come from approved quotes, and from files of past quotes.
- `backend/src/modules/learning/learner.ts` compares a new line with the most similar earlier ones, lets the 15 most alike vote, those of the same customer before others and the latest before older ones, and names an item with a number for how sure it is. It is arithmetic on the company's own rows. No model is trained or hosted, and nothing leaves the server.
- It never names an item when the numbers differ, when a word of the line never stood with that item, or when only one other customer wrote it. A customer that a file names and the customer list does not have counts as one customer. Lines longer than 300 characters are left alone.
- One workspace never sees rows of another: the tables are behind the same row level security as everything else, and the learner is built for one tenant at a time.

## The test

- `prove` goes through the newest 3,000 lines in order of time. Each is answered knowing only the quotes before it, and compared with the item that was quoted.
- Wording seen before and new wording are judged apart, because the second is much harder.
- It passes at the lowest limit where the lower end of the 95% confidence interval (Wilson) is at least 98%. That takes 133 lines without an error, or more with some.
- Lines it filled in and a person approved are tested as well, although they do not teach. Without them only the corrected ones would be left, and a good learner would fail. People may overlook a mistake, so this part of the result is a little too kind. That is what the 1 in 10 below is for.
- The test runs every night, after a file is loaded and after one is taken back. Without a passed test it only suggests. If it had filled in lines until then, it is paused and admins and managers are told.

## What it may do

- Until an admin or manager allows it, it only puts its item first among the suggestions.
- Allowed, it fills in a line when it passed the test, is above the limit, the item is active, nothing on the item contradicts the line, no unknown part number is on it and search did not find another item. When it goes by what other customers wrote, nothing on the item may be open either, such as a finish the buyer did not name. The line shows the wording it relied on. No AI provider is called for it.
- About 1 in 10 of those lines is left to a person without a hint, so that it is measured on answers it did not influence.
- A cross-reference that somebody switched off is respected: the lines behind it are not used, and its item is not named for that wording. The same goes for a wording whose cross-reference is in conflict.
- Lines a buyer adds to a finished quote are matched without it, because corrections there are not recorded.
- What it filled in and nobody changed does not count as another vote, and does not become a cross-reference.
- It pauses itself when its recent answers, or the 1 in 10 alone, are significantly below 98% (at least three wrong, upper end of the interval below 98%). Admins and managers are told.
- Approval of the quote by a person is still needed, always.

## Past quotes

- `POST /v1/learning/imports` checks a file and, with `save`, learns from it. Rows are left out with a reason: item not in the catalog, text that is only the item's own name, learning off for the customer, the same line twice. Lines approved in Counterdesk and found in the file again are left out, so that the test does not ask for what it was told.
- Removing a file removes everything it taught.
- Every plan includes 2,000 lines. The paid setup (`PAST_QUOTES.setup`) raises that to 30,000. A customer asks for it on the page, the super admin panel shows it, and the invoice is sent by hand. Operators see numbers, never the lines.
- The test on past requests (`ReplayService.pastQuotes`) does not use the learner, because the same file may have been loaded to learn from.

## Rights

Learning can be switched off for the workspace or for one customer, looked at line by line, downloaded as a CSV, and deleted line by line or altogether. Workspace export and deletion include the tables, because both go over every table with a `tenant_id`.

## What was measured

On public purchase lines of the City of Austin (161,055 lines, with the commodity code standing for the item), with 1,000 following lines at each point:

- Wording seen before passed its test at 11 of 15 points between 1,000 and 160,000 known lines. Over these, 2,641 of the 2,677 next lines it was sure of were right (98.7%), and those were 16 to 36% of all lines.
- At three of the 11 points the next lines were below 98%: 97.1%, 96.0% and 93.8% (150 of 160, at 120,000 lines). A test on the past does not promise what comes next. The 1 in 10 and the pause are there for it.
- At 140,000 lines it did not pass: the buyer had moved a family of goods to another code, and it noticed.
- New wording never passed. It is only suggested.
- With few lines it did not pass at 1,000 or 2,000. A small company needs time or a file of past quotes.
- The first suggestion was right on 27% of all lines at 1,000 known lines and on up to 70% later.

These are purchases of a city, not quotes of a supplier. How it does at a real supplier is not known yet.

## Limits

- The newest 30,000 lines are used.
- Reading 20,000 lines takes about a second, answering a line about a millisecond. The result is kept in memory, at most 90,000 lines for all workspaces in one process.
