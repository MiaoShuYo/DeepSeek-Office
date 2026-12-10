# Group task delivery review

## Scope

This first review pass applies only to cards in a real Agent group. The personal sidebar board keeps its existing seven stages and browser-local storage. Existing completed cards remain completed. Moving a card never runs an Agent, deploys code, opens an artifact link, or reads a submitted file path.

## Delivery and approval

An Agent submits a delivery on its existing card using the registered task_board_update tool with workStatus: needs-acceptance, a specific evidence summary, the successful work-tool call id from the current Agent run, and structured delivery.files, delivery.tests, and optional delivery.artifacts arrays. The host verifies the call id belongs to that card's current run. It increments a delivery version and moves the card to Awaiting acceptance. File names and test results are inert text. Artifact links must be HTTPS without embedded credentials and are never fetched.

Only the DSH authenticated operator context in the browser API handler can review. Reviewer identity is taken from the host-owned ctx.connection.operator.id, never from a request or an Agent tool. The review API accepts an exact delivery version; repeated, stale, cross-group, or caller-supplied reviewer fields are refused. The Agent tool schema omits done, and host lifecycle and browser edits cannot mark an active group task complete. A human approval records the decision and moves the card to Done.

## Return and retry

A return requires a specific 8 to 1000 character note. The same card moves to In progress with a returned status. The group host creates a user-authored message that names the original delivery Agent, original card id, and review note. The existing group relay addresses that member in the same group's Session; the task context also includes the note. Resuming requires the exact card id. A new successful tool call starts a new delivery version.

A dispatch failure is stored and displayed with a manual retry action. A failure after message enqueue is marked unknown and is not retried automatically, avoiding duplicate work. A known pre-enqueue failure can be retried through the version-bound retry route. A preflight check refuses a return when the original Agent is no longer in the group. No cross-group or direct-chat handoff is permitted.

## Persistence and compatibility

Delivery, review decision, note, version, and dispatch state are stored with the existing taskBoards[roomId] host state, shared by the group UI and Agent tools. Old cards without these fields are read unchanged. A legacy incomplete card resumes only after a clear new work request, then needs fresh structured evidence; no historical work is auto-submitted. The review panel uses the DSH locale dictionary. Existing local cards are not migrated into groups.

## Verification boundary

Automated tests exercise the registered Agent tools, host API handler, group relay queue and prompt using synthetic rooms and mock DSH sessions. Client rendering tests exercise evidence display, safe link handling, return/approve actions, polling pause, and failure/retry presentation. A live DSH Desktop installation and real Agent model turn are not part of these tests.
