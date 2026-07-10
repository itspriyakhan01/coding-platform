# ColdPilot Reliability Fixes Design

## Scope

This change fixes only four reviewed issues:

1. Long Gmail operations can hold the global spreadsheet lock long enough for parallel requests to time out.
2. A follow-up can fall back to an unrelated Gmail thread for the same recipient.
3. Reply synchronization performs repeated Gmail searches per lead and duplicates polling between the browser and background trigger.
4. A GET request to an unsubscribe link immediately changes recipient state and can be activated by an email scanner.

The public-dashboard access model, daily quota enforcement, partial-send recovery beyond the concurrency work described here, and unrelated UI or campaign behavior are outside this change.

## Concurrency Design

Spreadsheet locks will protect only short state transitions. Gmail network operations will not run while the script lock is held.

`sendDueBatch` will atomically claim eligible leads before sending. A claimed lead will use the transient `sending` status and retain enough prior state to be restored if Gmail rejects the send. After each Gmail operation, a short locked merge will update only that lead in the latest Sheet data. Other dashboard mutations can therefore proceed while Gmail is working without being overwritten by an old full-table snapshot.

`syncReplies` will take a short locked snapshot, perform Gmail scanning outside the lock, then acquire a short lock and merge detected reply and bounce changes by lead ID into the latest Sheet data. It will append only replies that are not already recorded.

Quick spreadsheet-only mutations will continue using the existing script lock because their critical sections are short. Parallel operations that affect the same record use the latest persisted record as the merge authority.

## Thread Verification Design

A same-thread follow-up may use, in order:

1. The thread ID stored on the lead.
2. A thread ID stored on that lead's most recent `SentEmails` record.
3. A Gmail search constrained by the lead email and the exact subject of a previously sent campaign message.

The email-only fallback will be removed. If no verified campaign thread exists, the follow-up is not sent and the lead records a clear paused/skipped activity message. A thread selected by search must correspond to a prior sent subject for that lead.

## Reply Sync Design

Reply synchronization will issue a bounded recent-mail search rather than searches per lead. It will build indexes from active and completed campaign leads plus `SentEmails`, then inspect recent Gmail threads and accept a message only when:

- its sender matches a tracked lead email;
- its timestamp is not older than the lead's campaign send timestamp; and
- its thread ID is known for that lead or its normalized subject matches a subject previously sent to that lead.

This preserves late replies to completed campaigns without repeatedly searching once per completed lead. Bounce processing remains bounded and suppression behavior remains unchanged.

The browser timer will skip automatic reply synchronization whenever the Apps Script background trigger is installed. Manual synchronization remains available. Without a trigger, the open dashboard retains automatic polling.

## Unsubscribe Design

`doGet` with an unsubscribe token will render a confirmation page and will not modify Sheets. The page will contain an `Unsubscribe` button in a POST form with the token in an escaped hidden field.

`doPost` will validate the token through the existing unsubscribe handler, update all matching lead records, add the address to the suppression list, and render the existing success or error result. This changes the unsubscribe flow from immediate GET mutation to explicit recipient confirmation.

## Error Handling

- A Gmail send rejection restores the claimed lead to its prior sendable status and records the error in `lastActivity`.
- A missing verified follow-up thread does not send a new message silently.
- Sync merge operations ignore leads deleted while Gmail scanning was in progress.
- Duplicate reply rows are prevented using the latest Replies data during the merge.
- Invalid or missing unsubscribe tokens render an error result without changing data.

## Testing

Automated tests will prove:

- Gmail sending and searching occur without the script lock held.
- Parallel mutations are merged into current Sheet state rather than overwritten by snapshots.
- email-only thread fallback is absent and verified prior-subject fallback works.
- reply sync uses a bounded Gmail search count independent of lead count.
- browser auto-sync stands down when the trigger is active while manual sync still works.
- unsubscribe GET is read-only and POST performs the state change.
- all existing tests continue to pass.
