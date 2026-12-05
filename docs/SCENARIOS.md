# SCENARIOS.md — what a visitor must be able to do

A checklist of everything the demo must survive, in the order a recruiter is
likely to try it. It is written as phrases to say and the answer that counts as
correct, so it can be run by hand and by `bun run scenarios`, which covers the
text-driven rows (PRODUCT.md §15).

Status marks: **ok** = passes now, **partial** = works with a caveat, **no** =
not built. Update the mark in the same change that makes it true.

The text-driven rows are checked by `bun run scenarios` (19 checks today); the
ones marked manual below are not in the gate yet.

## A. Orientation and navigation

| # | Say | Correct result | Status |
|---|---|---|---|
| A1 | "go home" | the dashboard opens | ok |
| A2 | "open the calendar" | Calendar opens | ok |
| A3 | "open cases" | the Cases list opens | ok |
| A4 | "open invoices" when the map has no such section | refuses and names the sections that exist | ok |
| A5 | "where am I?" | names the current section | ok |

## B. Reading the screen

| # | Say | Correct result | Status |
|---|---|---|---|
| B1 | "what is this page?" | section name, what it is for, one real action | ok |
| B2 | "how many cases are there?" | the count the list shows | ok |
| B3 | "what columns does this list show?" | the visible column names | ok |
| B4 | "which cases are open?" | names/statuses of visible rows, not an invented list | ok |
| B5 | "is there a case about product support?" | searches the rows; says plainly when there is none | ok |
| B6 | "open the product support case" | opens that record | ok |
| B7 | "what is in it?" | the record's fields and its activity | ok (fields; the activity stream is not read yet) |
| B8 | "what do invoices do?" while on Cases | answers from the site map | ok |
| B9 | a question about a record that does not exist | one honest sentence, no invented details | ok |

## C. Doing work

| # | Say | Correct result | Status |
|---|---|---|---|
| C1 | "create a contact with first name Voice and last name Gate <stamp>", correct it, "yes", "verify the record", "delete this record", "yes" | saved, reopened, values read back, then removed with its own yes; checked as tool steps in `bun run scenarios` | ok |
| C2 | "last name is Müller" before saving | only the last name changes | ok |
| C3 | "cancel" before saving | no record is created | ok |
| C4 | save onto an existing name, then "yes" twice | one save, after a separate consent for the duplicate | ok |
| C5 | "go home" with a form open | the form is abandoned and said so | ok |
| C6 | "yes" with no draft | nothing is saved | ok |
| C7 | "create a case for Anna" (not a contact) | works through the same screen handles; `flow` creates a Case with a picked Account, saves it and reopens it | ok |

## D. Voice and conversation

| # | Do | Correct result | Status |
|---|---|---|---|
| D1 | talk over the agent | speech stops within ~150 ms, mic stays open | ok |
| D2 | stay silent for 10 s | no turn, no request, no spoken reply | ok |
| D3 | make a short noise (knock, keyboard) | no turn | ok |
| D4 | say two sentences in a row | the second is queued, not dropped | ok |
| D5 | keep talking across turns | no second click on the mic | ok |
| D6 | press End | the demo stops, mic closes, "start again" offers a fresh run | ok |
| D7 | ask something outside the app | one honest sentence | partial |
| D8 | speak Russian | the line is executed like an English one | partial |
| D9 | "what can you do?" | the capabilities this build really has | ok |

## E. Robustness

| # | Do | Correct result | Status |
|---|---|---|---|
| E1 | `kill -9` the Chromium process | status line, relaunch, next turn works | ok |
| E2 | let the demo session expire | re-login and continue | partial |
| E3 | delete `site/espocrm.json` | navigation refuses with "run bun run crawl" | ok |
| E4 | exceed the per-minute or daily budget | a clear refusal to that viewer only | ok |
| E5 | start without `OPENROUTER_API_KEY` | composer closed, reason in the header | ok |
| E6 | a page that takes 30 s to paint | a labelled timeout, not a hang | partial |
| E7 | stale map (section renamed in the app) | the live page wins, the agent stops instead of guessing | partial |
| E8 | 10 turns in one minute, the way a curious visitor works | none refused | ok |
| E9 | reload the page in the middle of a demo | the session state and the transcript come back as they were | ok |
| E10 | reload after End, then Start again | a fresh conversation, no rows from the previous demo | ok |

## How a scenario is judged

- A refusal is a pass when it is honest and specific. "I can't see the details"
  is better than an invented case; "there is no such section, these exist" is
  better than silence.
- A scenario fails if it costs a turn when nothing was said, or if the agent
  claims a fact it did not read.
- B8 and D9 must answer from code and the map, not from a generic idea of what a
  CRM is.

## Adding one

Add the row here first, with the phrase and the expected answer, then make it
pass. A scenario that only lives in a chat disappears.
