# ColdPilot Campaign State and Threading Design

## Scope

This change corrects four connected behaviors:

1. Campaign messages marked as same-thread or new-thread must follow that setting reliably.
2. The unsubscribe confirmation must react immediately while persistence continues asynchronously.
3. Dashboard activity must exclude leads whose only event was import or future scheduling.
4. Leads that cannot continue sending must appear in Done/stopped immediately.

No authentication, deployment, quota, campaign-composer, or unrelated styling changes are included.

## Gmail Thread Routing

The built-in Apps Script Gmail service remains the only Gmail dependency. Customers will not enable an Advanced Service or perform additional setup.

For `Follow up in same thread`, the sender will resolve a verified campaign thread using the stored lead thread ID, a prior `SentEmails` thread ID, or the exact subject fallback already defined for that lead. It will create a reply-all draft from that Gmail thread and send the draft. The returned sent message must resolve to the same thread ID. If Gmail does not return the expected thread, the send is treated as failed and the lead does not advance.

The same-thread message keeps the conversation's actual Gmail subject. The subject field entered for that campaign step is not applied because changing it can cause Gmail to split the conversation. The actual conversation subject is stored in `SentEmails` for later verification.

For `Start new thread`, the sender will create and send a standalone Gmail draft. The returned sent message supplies the authoritative new thread ID. If the requested subject matches a previously sent subject for that lead, the sender appends ` - Message N` before sending, where `N` is the campaign step number. This prevents Gmail conversation grouping from merging an explicitly new message into the earlier thread. The effective subject is stored in `SentEmails`.

## Unsubscribe Confirmation

The confirmation page changes to its success state immediately when the recipient clicks `Unsubscribe`; it does not wait for the Apps Script response before giving visual feedback. The server call begins at the same time and persists the unsubscribe in the background.

Before waiting on the spreadsheet write lock, the public unsubscribe handler records the lead ID as a pending unsubscribe in script properties. Send claiming excludes pending unsubscribe IDs. After the lead rows and suppression list are persisted, the pending marker is removed. If persistence fails, the marker remains as a fail-closed stop and the page replaces the optimistic success state with a retry error.

The existing POST endpoint remains as a non-JavaScript fallback and uses the same public confirmation handler.

## Dashboard Activity

`Last 24 hours` contains only leads assigned to a real campaign that have an actual campaign event timestamp in `lastSentAt` or `completedAt`. A lead is excluded when its latest activity is import-only, including imported suppressed leads.

`nextSendAt` is not an activity timestamp. Importing, assigning, or scheduling a lead does not make it appear in recent activity before a campaign message is sent.

## Lead Grouping

The Active table contains only statuses that can still progress through a campaign:

- `ready`
- `waiting`
- `sending`
- `sent`

The Done/stopped table immediately contains:

- `done`
- `replied`
- `unsubscribed`
- `bounced`
- `paused`

There is no 24-hour delay before a terminal or stopped lead moves out of Active. The section label becomes `Done / stopped` to match its contents.

## Error Handling

- A same-thread reply that cannot resolve and verify the expected Gmail thread is not sent as a new message.
- A new-thread send stores the thread and effective subject returned by the actual Gmail send path.
- An unsubscribe persistence error keeps the pending stop marker and shows a retry state.
- Missing unsubscribe tokens return the existing invalid-link result without creating a pending marker.

## Testing

Automated tests will prove:

- same-thread sends use a reply draft and verify the returned thread ID;
- new-thread sends use standalone drafts and disambiguate repeated subjects;
- effective sent subjects and thread IDs are persisted;
- pending unsubscribe markers block send claiming and are cleared only after persistence;
- the confirmation page paints success before invoking the server call and exposes failure recovery;
- imported and merely scheduled leads do not appear in `Last 24 hours`;
- all stopped and terminal statuses move immediately to Done/stopped;
- all existing tests continue to pass.
