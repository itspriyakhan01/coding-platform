# Multi-Campaign Enrollments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one contact run in several campaigns simultaneously while presenting New, Active, and Done leads in independent scrollable boxes.

**Architecture:** Keep `Leads` as contact records and move campaign execution state into `CampaignEnrollments`. Join enrollments to contacts for sending, replies, analytics, queue rendering, and lead grouping; link sent and reply records to an enrollment so campaign threads remain independent.

**Tech Stack:** Google Apps Script JavaScript, Google Sheets tables, GmailApp, browser JavaScript/HTML/CSS, Node test runner, Node VM.

## Global Constraints

- Campaigns may be active simultaneously for the same contact.
- If two campaign messages are due at the same timestamp, both remain eligible to send.
- Normal replies affect only the matched enrollment and obey that campaign's `stopOnReply` value.
- Unsubscribe and bounce events suppress the email and stop every matching enrollment.
- Existing lead campaign state migrates once without losing schedule, step, status, or thread.
- New, Active, and Done are independently scrollable boxes showing three lead cards at once and a `+N more` count.
- Unsubscribed and bounced contacts cannot be enrolled again.
- Preserve dynamic campaign steps, verified Gmail threading, one-minute automation, optimistic mutations, and parallel claim protection.

---

### Task 1: Enrollment Schema, Migration, and Bootstrap

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Produces: `CampaignEnrollments` table, `migrateLegacyEnrollments_()`, `newEnrollment_(leadId, campaignId, nextSendAt, now)`, and `getBootstrapData().enrollments`.
- Extends: `Replies` and `SentEmails` rows with `enrollmentId` and `campaignId`.

- [ ] **Step 1: Write failing schema and migration tests**

Add tests that require the table headers and prove migration preserves a legacy lead exactly once:

```js
test('legacy campaign state migrates to one enrollment without duplication', () => {
  const lead = {
    id: 'lead-1', campaignId: 'default', status: 'waiting', currentStep: 3,
    nextSendAt: '2026-07-12T10:00:00.000Z', threadId: 'thread-1'
  };
  const { context, writes } = migrationHarness({ leads: [lead], enrollments: [] });
  context.migrateLegacyEnrollments_();
  context.migrateLegacyEnrollments_();
  assert.equal(writes.CampaignEnrollments.length, 1);
  assert.equal(writes.CampaignEnrollments[0].leadId, 'lead-1');
  assert.equal(writes.CampaignEnrollments[0].currentStep, 3);
  assert.equal(writes.CampaignEnrollments[0].threadId, 'thread-1');
});
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `node --test --test-isolation=none --test-name-pattern="legacy campaign state migrates|enrollment schema" tests/replyDetection.test.js`

Expected: FAIL because `CampaignEnrollments` and `migrateLegacyEnrollments_` do not exist.

- [ ] **Step 3: Add schema, migration, and bootstrap output**

Add the table and helpers:

```js
campaignEnrollments: {
  name: 'CampaignEnrollments',
  headers: ['enrollmentId', 'leadId', 'campaignId', 'status', 'currentStep',
    'lastActivity', 'lastSentAt', 'nextSendAt', 'completedAt', 'threadId',
    'sendClaimId', 'sendClaimedAt', 'createdAt']
}

function newEnrollment_(leadId, campaignId, nextSendAt, now) {
  return {
    enrollmentId: Utilities.getUuid(), leadId, campaignId,
    status: 'ready', currentStep: 1, lastActivity: 'Assigned to campaign',
    lastSentAt: '', nextSendAt, completedAt: '', threadId: '',
    sendClaimId: '', sendClaimedAt: '', createdAt: now
  };
}
```

`migrateLegacyEnrollments_` reads Leads, Campaigns, and CampaignEnrollments; it creates one row for each legacy assigned lead only when no enrollment has the same `leadId`, `campaignId`, and `createdAt: 'legacy'`. Copy all campaign-state fields and use a deterministic `legacy-${lead.id}-${campaignId}` enrollment ID.

Call migration from `ensureDatabase_` after campaign IDs are backfilled. Return `enrollments: readObjects_('CampaignEnrollments')` from bootstrap.

- [ ] **Step 4: Run migration tests and the existing backend suite**

Run: `node --test --test-isolation=none --test-reporter=spec tests/replyDetection.test.js`

Expected: all backend tests pass.

### Task 2: Multi-Campaign Assignment and Lifecycle

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Modify: `coldpilot-app/Client.html`
- Test: `tests/replyDetection.test.js`
- Test: `tests/clientUi.test.js`

**Interfaces:**
- Consumes: `newEnrollment_`, `CampaignEnrollments`.
- Produces: `assignCampaignToLeads(...).createdEnrollments`, enrollment-aware contact/campaign deletion, and optimistic enrollment merging.

- [ ] **Step 1: Write failing assignment tests**

Cover simultaneous enrollment, duplicate active assignment, completed re-enrollment, suppression, and deletion:

```js
test('assigning another campaign preserves an existing active enrollment', () => {
  const existing = [{ enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'waiting' }];
  const { result, appends } = runAssignCampaignWithoutBootstrap({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }], enrollments: existing,
    campaigns: [{ campaignId: 'a' }, { campaignId: 'b' }], campaignId: 'b'
  });
  assert.equal(appends.CampaignEnrollments.length, 1);
  assert.equal(appends.CampaignEnrollments[0].campaignId, 'b');
  assert.equal(result.createdEnrollments.length, 1);
});
```

Also assert assigning campaign `a` again adds nothing while `e-a` is active, a completed `e-a` permits a fresh row, unsubscribed/bounced leads add nothing, and deleting a lead removes all rows whose `leadId` matches.

- [ ] **Step 2: Run focused assignment tests and verify RED**

Run: `node --test --test-isolation=none --test-name-pattern="another campaign preserves|duplicate active enrollment|completed enrollment|deleting a lead removes" tests/replyDetection.test.js tests/clientUi.test.js`

Expected: FAIL because assignment still overwrites Leads.

- [ ] **Step 3: Change assignment and deletion to enrollment rows**

Use active statuses `ready`, `waiting`, `sending`, and `paused`. `assignCampaignToLeads` appends a step-1 enrollment unless the lead is suppressed or already has an active row for that campaign. Return:

```js
return {
  ok: true,
  campaignId: targetCampaignId,
  createdEnrollments,
  skippedLeadIds
};
```

`deleteLead` and `deleteLeads` filter both Leads and CampaignEnrollments. `deleteCampaign` changes its active enrollments to `paused`, clears `nextSendAt`, and records `Campaign deleted - paused` before removing the campaign definition.

Update client fast state to include `enrollments`, merge `createdEnrollments`, and remove enrollment rows when contacts are optimistically deleted.

- [ ] **Step 4: Run focused and complete tests**

Run: `node --test --test-isolation=none --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: all tests pass.

### Task 3: Enrollment-Based Sending and Independent Threads

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Consumes: enrollment rows and lead contacts.
- Produces: enrollment claims keyed by `enrollmentId`; `SentEmails.enrollmentId`; independent advancement/finalization.

- [ ] **Step 1: Write failing simultaneous-send tests**

```js
test('two campaigns due for one contact are both claimed and sent', () => {
  const enrollments = [
    { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'ready', currentStep: 1, nextSendAt: '2026-07-10T09:15:00.000Z' },
    { enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b', status: 'ready', currentStep: 1, nextSendAt: '2026-07-10T09:15:00.000Z' }
  ];
  const { appends } = runEnrollmentSendBatch({ enrollments });
  assert.deepEqual(appends.SentEmails.map((row) => row.enrollmentId).sort(), ['e-a', 'e-b']);
});
```

Add a second test where enrollment A advances to step 2 and thread A while enrollment B remains at its own step/thread.

- [ ] **Step 2: Run sending tests and verify RED**

Run: `node --test --test-isolation=none --test-name-pattern="two campaigns due|enrollment threads remain independent" tests/replyDetection.test.js`

Expected: FAIL because claims are lead-based.

- [ ] **Step 3: Refactor claim and finalization paths**

`claimDueSends_` iterates due enrollment rows, joins `leadById`, and produces claims containing both `lead` and `enrollment`. Claim IDs are written only to the enrollment row. Update these functions to locate rows by enrollment ID:

```js
isMatchingSendClaim_(enrollment, claim)
finalizeClaimedSend_(claim, thread)
finalizeSkippedClaimedSend_(claim, message)
restoreClaimedSend_(claim, error)
pauseAmbiguousClaimedSend_(claim, error)
```

Template rendering and unsubscribe links continue to use the lead contact. Thread selection, step, schedule, and status use the enrollment. Append `enrollmentId` and `campaignId` to SentEmails.

- [ ] **Step 4: Run threading and send suites**

Run: `node --test --test-isolation=none --test-name-pattern="send|thread|five-message|campaign" tests/replyDetection.test.js`

Expected: all matching tests pass.

### Task 4: Enrollment-Scoped Replies and Global Suppression

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Consumes: enrollment-linked SentEmails and Gmail matches.
- Produces: Replies linked to enrollment/campaign; per-enrollment normal replies; all-enrollment unsubscribe/bounce stops.

- [ ] **Step 1: Write failing reply and suppression tests**

Create two active enrollments for one lead. Assert a reply in thread A stops or continues only enrollment A based on campaign A, while enrollment B is byte-for-byte unchanged. Assert unsubscribe or bounce clears `nextSendAt` and sets stopped status on both rows.

```js
assert.equal(writes.CampaignEnrollments.find((row) => row.enrollmentId === 'e-a').status, 'replied');
assert.equal(writes.CampaignEnrollments.find((row) => row.enrollmentId === 'e-b').status, 'waiting');
assert.equal(appends.Replies[0].enrollmentId, 'e-a');
```

- [ ] **Step 2: Run focused reply tests and verify RED**

Run: `node --test --test-isolation=none --test-name-pattern="only matching enrollment|every enrollment for the email" tests/replyDetection.test.js`

Expected: FAIL because reply synchronization mutates Leads.

- [ ] **Step 3: Make reply scanning and merging enrollment-aware**

Build reply scan candidates from enrollments joined to leads. Include `enrollmentId` in every match. `mergeReplySyncResults_` updates only the matched enrollment for normal replies, appends Replies with enrollment and campaign IDs, and updates every matching enrollment for unsubscribe/bounce.

`sendInboxReply` follows the reply row's enrollment. `getStats_` and `getCampaignStats_` count unique enrollment-linked contacts per campaign while preserving existing sent-email denominator behavior.

- [ ] **Step 4: Run the backend suite**

Run: `node --test --test-isolation=none --test-reporter=spec tests/replyDetection.test.js`

Expected: all backend tests pass.

### Task 5: New, Active, and Done Lead Boxes

**Files:**
- Modify: `coldpilot-app/Client.html`
- Modify: `coldpilot-app/Styles.html`
- Test: `tests/clientUi.test.js`

**Interfaces:**
- Consumes: `state.leads`, `state.enrollments`, `state.campaigns`.
- Produces: `leadBucketFor`, `enrollmentsForLead`, `renderLeadBox`, `scrollLeadBox`, and campaign-history dialog rendering.

- [ ] **Step 1: Write failing UI source and grouping tests**

Require three labels, stable box hooks, three-card viewport semantics, `+N more`, previous/next controls, and enrollment-derived grouping:

```js
assert.match(script, /function leadBucketFor\(/);
assert.match(script, /renderLeadBox\('new'/);
assert.match(script, /renderLeadBox\('active'/);
assert.match(script, /renderLeadBox\('done'/);
assert.match(script, /data-lead-box-scroll/);
assert.match(script, /\+\$\{escapeHtml\(hiddenCount\)\} more/);
assert.match(styles, /scroll-snap-type:\s*y mandatory/);
```

- [ ] **Step 2: Run UI tests and verify RED**

Run: `node --test --test-isolation=none --test-name-pattern="three scrollable lead boxes|lead grouping uses enrollments" tests/clientUi.test.js`

Expected: FAIL because the Leads tab still renders two tables.

- [ ] **Step 3: Implement grouping and card rendering**

Use these status sets:

```js
const ACTIVE_ENROLLMENT_STATUSES = new Set(['ready', 'waiting', 'sending', 'paused']);

function leadBucketFor(lead) {
  const enrollments = enrollmentsForLead(lead.id);
  if (!enrollments.length) return 'new';
  return enrollments.some((row) => ACTIVE_ENROLLMENT_STATUSES.has(row.status)) ? 'active' : 'done';
}
```

Sort each group by its latest enrollment/activity timestamp. `renderLeadBox(bucket, title, leads)` renders a fixed-height list with one card per snap point, the latest campaign name, `+N campaigns`, selectable controls where allowed, single delete, previous/next icon buttons with tooltips, and `+N more` when the group exceeds three.

`scrollLeadBox(bucket, direction)` scrolls one card height. Campaign history opens through the existing in-app dialog, never a native browser popup.

- [ ] **Step 4: Add responsive CSS**

Create a three-column `.lead-box-grid` on desktop, two columns at medium widths, and one column on mobile. `.lead-box-list` uses a stable three-card height, `overflow-y: auto`, `overscroll-behavior: contain`, and `scroll-snap-type: y mandatory`; `.lead-card` uses `scroll-snap-align: start` and no nested card shell.

- [ ] **Step 5: Make Queue, dashboard activity, and campaign cards enrollment-aware**

Render one queue item per eligible enrollment joined to its lead. Campaign counts use unique lead IDs from enrollments. Recent activity uses enrollment timestamps and excludes contacts that only have a New/imported state.

- [ ] **Step 6: Run complete client and backend suites**

Run: `node --test --test-isolation=none --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: all tests pass.

### Task 6: Full Verification

**Files:**
- Verify: `coldpilot-app/Code.gs`
- Verify: `coldpilot-app/Client.html`
- Verify: `coldpilot-app/Styles.html`
- Verify: `tests/replyDetection.test.js`
- Verify: `tests/clientUi.test.js`

**Interfaces:**
- Consumes all behavior from Tasks 1-5.

- [ ] **Step 1: Run the complete test suite**

Run: `node --test --test-isolation=none --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: zero failures.

- [ ] **Step 2: Parse both scripts**

Run: `node -e "const fs=require('fs'),vm=require('vm'); new vm.Script(fs.readFileSync('coldpilot-app/Code.gs','utf8')); new vm.Script(fs.readFileSync('coldpilot-app/Client.html','utf8').replace(/^\\s*<script>\\s*/, '').replace(/\\s*<\\/script>\\s*$/, '')); console.log('syntax ok')"`

Expected: `syntax ok`.

- [ ] **Step 3: Check formatting and source contracts**

Run: `git diff --check`

Expected: no output and exit code 0.

- [ ] **Step 4: Perform a deployment checklist review**

Confirm existing Leads migrate to CampaignEnrollments, one lead can be assigned to two campaigns, both due enrollments appear in Queue, each thread advances independently, New/Active/Done grouping matches enrollment state, and suppressed contacts cannot be selected.
