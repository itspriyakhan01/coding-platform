# ColdPilot Multi-Campaign Enrollment Design

## Scope

Allow one lead to participate in multiple campaigns at the same time. Each campaign keeps an independent status, current step, schedule, Gmail thread, reply policy, and completion state.

Campaign schedules remain authoritative. If two campaigns have messages due for the same recipient at the same time, both messages are eligible to send. No automatic cross-campaign delay is introduced.

This change preserves existing contacts, campaign progress, sent-email history, reply tracking, unsubscribe protection, bounce protection, dynamic sequences, and the one-minute automation trigger.

## Data Model

The `Leads` sheet remains the contact list and stores identity and personalization fields such as email, first name, company, and intro. Campaign execution state is moved into a new `CampaignEnrollments` sheet.

Each enrollment row contains:

- `enrollmentId`
- `leadId`
- `campaignId`
- `status`
- `currentStep`
- `lastActivity`
- `lastSentAt`
- `nextSendAt`
- `completedAt`
- `threadId`
- `sendClaimId`
- `sendClaimedAt`
- `createdAt`

One lead may have several active enrollment rows, provided they belong to different campaigns. Assigning a lead to a campaign that already has an active enrollment is an idempotent no-op. Assigning it after that enrollment is completed creates a fresh enrollment beginning at step 1.

`SentEmails` and `Replies` gain `enrollmentId` and `campaignId` fields so delivery, threading, analytics, and reply handling remain unambiguous when one lead is active in several campaigns.

Legacy campaign-state columns remain on the Leads sheet for deployment compatibility, but enrollment rows become authoritative after migration.

## Existing Data Migration

Database setup performs an idempotent migration. For every existing lead with a valid campaign assignment, ColdPilot creates one enrollment that preserves its campaign, status, current step, schedule, completion time, Gmail thread, and send-claim state.

Migration does not create a duplicate when a matching migrated enrollment already exists. A settings migration marker records completion, while the duplicate check keeps recovery safe if execution is interrupted.

Unassigned contacts remain in the Leads sheet without an enrollment. Suppressed, unsubscribed, and bounced contacts remain suppressed and are not reactivated.

## Campaign Assignment

The existing lead-selection and `Assign campaign` workflow stays in place. Assigning selected contacts creates enrollment rows instead of overwriting the lead's current campaign.

The assignment behavior is:

- create a step-1 enrollment using the selected campaign's initial schedule;
- preserve every enrollment belonging to other campaigns;
- skip a lead-campaign pair that is already active;
- allow a new enrollment after a previous enrollment for that pair is completed;
- reject globally unsubscribed or bounced contacts;
- return the newly created enrollments for an immediate optimistic UI update.

No separate restart button or manual status reset is required.

## Sending and Scheduling

The due-send engine reads `CampaignEnrollments`, joins each enrollment to its lead and campaign, and claims due enrollment rows under the existing script lock. Gmail work remains outside the lock, and finalization updates only the claimed enrollment.

The batch cap applies to due enrollment messages, not unique contacts. Two due enrollments for the same email may both be claimed and sent in the same heartbeat. Each message advances only its own enrollment to the next configured campaign step.

Every enrollment stores its own Gmail thread ID. New-thread and same-thread behavior therefore remains independent across campaigns, including steps 3, 4, and later.

## Replies, Unsubscribes, and Bounces

Reply matching first uses the verified Gmail thread and enrollment-linked sent history. A normal reply is recorded against the matching enrollment and campaign.

- When that campaign has `stopOnReply: true`, only the matching enrollment stops.
- When it has `stopOnReply: false`, only that enrollment continues on its existing schedule.
- Other campaign enrollments for the same contact are unchanged by a normal reply.

Unsubscribe and bounce handling remain global safety rules. Either event suppresses the email and stops every active enrollment for every matching lead row, regardless of campaign policy.

## Dashboard and Leads UI

The Leads tab remains contact-oriented and replaces the current two large tables with three independently scrollable lead boxes:

- `New` contains imported contacts that have never been enrolled in a campaign;
- `Active` contains contacts with at least one ready, waiting, sending, or paused enrollment;
- `Done` contains contacts with enrollment history but no active enrollment, including replied, completed, unsubscribed, and bounced contacts.

Each box has a stable viewport sized for the latest three lead cards. When more contacts exist, a `+N more` count appears and scrolling inside that box reveals the remaining cards one at a time with scroll snapping. Mouse wheel, trackpad, touch swipe, keyboard focus, and visible previous/next controls use the same scroll container. Scrolling one status box does not move the other boxes or the page.

Each lead card keeps the existing selection and single-delete controls. Active and Done cards show the most recent campaign name and a `+N campaigns` control when the contact has additional campaign history. That control opens an in-app list of all campaign enrollments for the contact. New cards show `Not used in a campaign yet`.

The existing bulk selection and `Assign campaign` workflow remains available for New, Active, and Done cards. Assignment adds another campaign without replacing current memberships. Unsubscribed and bounced cards remain visible in Done but cannot be selected for assignment.

The Queue shows one row per due enrollment and includes the campaign name. Dashboard and campaign metrics are calculated from enrollments and linked sent/reply records. Campaign lead counts use unique contacts within that campaign so repeated historical enrollments do not inflate the audience count.

Deleting a contact removes its enrollment rows. Deleting a campaign stops its active enrollments before removing the campaign definition; sent and reply history remains available in the underlying sheets.

## Concurrency and Error Handling

Send claims are keyed by `enrollmentId`, allowing different campaigns for the same contact to process independently. Parallel requests cannot overwrite another campaign's step or schedule.

Failed unambiguous sends restore only the affected enrollment for retry. Ambiguous Gmail outcomes pause only the affected enrollment. Global suppression checks run both before claiming and immediately before Gmail delivery, preserving the existing unsubscribe race protection.

## Testing

Automated tests will prove:

- existing lead state migrates once without duplication;
- one lead can hold two simultaneous campaign enrollments;
- assigning one campaign does not overwrite another;
- duplicate active assignment is a no-op;
- a completed campaign can be enrolled again from step 1;
- two campaigns due at the same timestamp are both claimable;
- steps and schedules advance independently;
- thread IDs remain separate per enrollment;
- a normal reply affects only the matching enrollment;
- stop-on-reply is evaluated per campaign;
- unsubscribe and bounce stop every enrollment for the email;
- campaign statistics use enrollment-linked history;
- contact deletion removes enrollments;
- the complete existing suite remains green.
