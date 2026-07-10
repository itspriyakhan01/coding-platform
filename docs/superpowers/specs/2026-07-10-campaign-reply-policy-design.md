# ColdPilot Campaign Reply Policy Design

## Scope

Add one campaign-level option that controls whether a normal lead reply stops the remaining sequence. Verify and harden dynamic campaigns with at least five messages. Unsubscribe replies and bounces remain unconditional stops.

No global reply setting, per-message reply setting, authentication change, deployment change, or Gmail provider change is included.

## Campaign Setting

The `Campaigns` table gains a `stopOnReply` column. Missing, blank, and truthy values normalize to `true`; only explicit false values normalize to `false`. This preserves the current stop-on-reply behavior for every existing campaign and makes new campaigns safe for outreach by default.

The Campaign toolbar shows a checkbox beside Automation:

- Label: `Stop sequence when a lead replies`
- Helper: `When off, replies are recorded but scheduled messages continue. Unsubscribes and bounces always stop.`

Saving a campaign persists the checkbox through `saveCampaignSequence`. Optimistic client state and server responses use the same normalized boolean.

## Reply State

The `Replies` table is the authoritative record that a lead replied. Lead status continues to represent whether the sequence can send.

For a normal inbound reply when `stopOnReply` is true:

- append the reply if it is new;
- set the lead status to `replied`;
- clear `nextSendAt`;
- set `completedAt`;
- retain the verified Gmail thread ID.

For a normal inbound reply when `stopOnReply` is false:

- append the reply if it is new;
- retain `status`, `currentStep`, `nextSendAt`, and `completedAt`;
- set `lastActivity` to indicate that the reply was detected and the sequence continues;
- retain the verified Gmail thread ID.

Sending a reply from the ColdPilot inbox follows the same campaign policy. It stops a stop-on-reply campaign and preserves the remaining schedule for a continue-on-reply campaign.

An unsubscribe reply always changes all matching email rows to `unsubscribed`, clears future sends, sets completion time, and adds suppression. A bounce always changes matching rows to `bounced`, clears future sends, and adds suppression. These behaviors ignore `stopOnReply`.

## Reply Analytics

Global and campaign reply counts use unique `leadId` values in the `Replies` table rather than `lead.status === 'replied'`. This counts replies from campaigns that continue while avoiding duplicate counts for multiple messages from the same lead.

Reply rate continues to use unique replied leads divided by sent email count, matching the existing denominator while making the numerator independent of lead status.

## Dynamic Sequence Reliability

Campaign messages remain contiguous and ordered after add/remove operations. The server persists every submitted step and advances from the sent step to the next numbered step without a three-message cap.

Automated tests cover a five-message campaign and prove:

- all five steps survive save/load normalization;
- step 2 advances to 3, step 3 to 4, and step 4 to 5;
- each next step receives its configured schedule;
- same-thread and new-thread behavior is honored on later steps;
- step 5 completes the lead;
- a reply after an intermediate step stops or continues according to the campaign setting;
- an unsubscribe reply always stops.

If these tests expose a later-step defect, the implementation fixes that defect within the existing dynamic sequence model rather than introducing a fixed message limit.

## Error Handling and Compatibility

- Existing campaigns behave as `stopOnReply: true` without manual migration.
- A missing campaign record falls back to stopping on reply.
- Reply synchronization still uses the bounded Gmail scan and verified thread/subject matching.
- Continue-on-reply never converts an already completed lead back to an active state.
- Existing unsubscribe, bounce, threading, and parallel-send protections remain unchanged.

## Testing

Tests will cover schema normalization, client save wiring and copy, both reply policies, inbox replies, reply analytics, unconditional unsubscribe/bounce stops, and five-message advancement. The complete existing suite must remain green.
