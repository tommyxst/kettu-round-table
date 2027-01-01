# Review Decision

A Kettu reply card for multi-perspective reviews, architecture tradeoffs, and Round Table conclusions.

## When agents draw it

Agents draw `review-decision` when comparing options and tradeoffs or asking you to make one or more structured decisions at the end of a review.

## Columns

| Column | Purpose |
| --- | --- |
| `Topic` | Decision item or agreed conclusion. Rows with the same `Topic` form a single-choice radio group; a single-row `Topic` renders as an agreed conclusion. |
| `Option` | Candidate proposal or conclusion label. |
| `Reason` | Supporting rationale or evidence. |
| `Tradeoff` | Cost, limitation, or risk to weigh. |

## Safety & Fallback

- Runs completely offline in Kettu's card sandbox (`textContent` only, no `innerHTML`, no network).
- Options and sending stay disabled until streaming finishes (`done: true`) and every multi-option topic has a selection.
- Shows the exact outgoing message (including its submission reference `ref`) before you send, locks against duplicate clicks locally, and keeps unsent edits separate from previously sent picks.
- Sends numbered picks with truncated, control/bidi-stripped short topic/option labels for readability (`Reason` and `Tradeoff` are never copied; short labels still originate from the card table, so review the exact preview before sending).
- Falls back cleanly to a readable native Markdown table when uninstalled or disabled.
