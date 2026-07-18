# Campaign Reply Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a per-campaign stop-on-reply toggle while proving five-message campaigns schedule, thread, and complete correctly.

**Architecture:** Store `stopOnReply` on each Campaign with a backward-compatible true default. Keep Replies as the authoritative reply record, while lead status remains the send-state machine. Extend existing Node VM tests to exercise both reply policies and later campaign steps.

**Tech Stack:** Google Apps Script JavaScript, GmailApp, Google Sheets tables, browser JavaScript, Node test runner, Node VM.

## Global Constraints

- Existing and new campaigns default to `stopOnReply: true`.
- Normal replies continue only when the campaign explicitly sets `stopOnReply: false`.
- Unsubscribe replies and bounces always stop and suppress.
- Reply analytics count unique replied leads from the Replies table.
- Campaigns remain dynamically sized; do not introduce a message limit.
- Preserve existing threading, unsubscribe, locking, and optimistic UI behavior.

---

### Task 1: Campaign Setting and UI

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Modify: `coldpilot-app/Client.html`
- Test: `tests/replyDetection.test.js`
- Test: `tests/clientUi.test.js`

**Interfaces:**
- Produces: `normalizeStopOnReply_(value) -> boolean` and `normalizeStopOnReply(value) -> boolean`.
- Extends: `saveCampaignSequence(campaignId, campaignName, sequence, automationStatus, stopOnReply)` and `upsertCampaign_(campaignId, campaignName, automationStatus, stopOnReply)`.

- [ ] **Step 1: Write failing schema and client wiring tests**

Require the Campaigns header to contain `stopOnReply`, bootstrap normalization to default missing values to true, campaign save to persist false, and the client toolbar/save call to expose the clarified checkbox.

```js
test('campaign reply policy defaults to stopping and persists an explicit continue mode', () => {
  const context = loadCode();
  assert.equal(context.normalizeStopOnReply_(''), true);
  assert.equal(context.normalizeStopOnReply_('false'), false);
});

test('campaign editor exposes the clarified stop-on-reply toggle', () => {
  const script = clientScript();
  assert.match(script, /Stop sequence when a lead replies/);
  assert.match(script, /Unsubscribes and bounces always stop/);
  assert.match(script, /stopOnReply/);
});
```

- [ ] **Step 2: Run focused tests for RED**

Run: `node --test --test-isolation=none --test-name-pattern="reply policy defaults|stop-on-reply toggle" tests/replyDetection.test.js tests/clientUi.test.js`

Expected: FAIL because the campaign field and checkbox do not exist.

- [ ] **Step 3: Implement the campaign field and normalization**

Add `stopOnReply` to the Campaigns headers, default rows, setup row, bootstrap mapping, upsert path, and save response.

```js
function normalizeStopOnReply_(value) {
  return !isExplicitlyFalse_(value);
}
```

Store the normalized boolean when a campaign is saved. A missing argument preserves an existing explicit false value and otherwise defaults true.

- [ ] **Step 4: Implement the clarified campaign checkbox**

Read and pass `#campaign-stop-on-reply` from `saveSequence`, include it in `applyOptimisticSequenceSave`, normalize it in client campaign state, and render:

```html
<label class="check-label campaign-reply-toggle">
  <input id="campaign-stop-on-reply" type="checkbox">
  Stop sequence when a lead replies
</label>
<p class="muted">When off, replies are recorded but scheduled messages continue. Unsubscribes and bounces always stop.</p>
```

- [ ] **Step 5: Run focused tests for GREEN**

Run: `node --test --test-isolation=none --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: all current and new tests pass.

### Task 2: Reply State and Analytics

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Produces: `campaignStopsOnReply_(campaignId, campaigns) -> boolean` and `uniqueReplyLeadIds_(replies, leads) -> Set<string>`.
- Consumes: `Campaigns.stopOnReply`, `Replies.leadId`, and existing lead send-state fields.

- [ ] **Step 1: Write failing reply-policy tests**

Add tests proving stop mode clears the schedule, continue mode preserves `status`, `currentStep`, `nextSendAt`, and `completedAt`, and unsubscribe always stops even in continue mode.

```js
test('normal reply preserves an active sequence when campaign stopOnReply is false', () => {
  const { writes, appends } = runSync({
    campaigns: [{ campaignId: 'broadcast', stopOnReply: false }],
    leads: [{
      id: 'lead-1', email: 'alex@example.com', campaignId: 'broadcast',
      status: 'waiting', currentStep: 3,
      nextSendAt: '2026-07-12T10:00:00.000Z', threadId: 'thread-1',
      lastSentAt: '2026-07-10T10:00:00.000Z'
    }],
    searchResults: { 'in:anywhere newer_than:30d': [thread('thread-1', [inbound])] }
  });
  assert.equal(writes.Leads[0].status, 'waiting');
  assert.equal(writes.Leads[0].currentStep, 3);
  assert.equal(writes.Leads[0].nextSendAt, '2026-07-12T10:00:00.000Z');
  assert.equal(appends.Replies.length, 1);
});
```

- [ ] **Step 2: Run reply tests for RED**

Run: `node --test --test-isolation=none --test-name-pattern="preserves an active sequence|unsubscribe always stops|reply analytics" tests/replyDetection.test.js`

Expected: FAIL because replies always set status to replied and analytics depend on status.

- [ ] **Step 3: Implement campaign-aware inbound reply merging**

Read Campaigns inside `mergeReplySyncResults_`. For a normal reply, apply the existing stop behavior only when `campaignStopsOnReply_` returns true. In continue mode, update `lastActivity` and `threadId` but preserve all send-state fields. Process unsubscribe before the campaign policy and update every row sharing the email.

```js
function campaignStopsOnReply_(campaignId, campaigns) {
  const campaign = (campaigns || []).find((item) => String(item.campaignId) === String(campaignId || 'default'));
  return campaign ? normalizeStopOnReply_(campaign.stopOnReply) : true;
}
```

- [ ] **Step 4: Make ColdPilot inbox replies follow the campaign policy**

Read Campaigns in `sendInboxReply`. Keep its Gmail send and SentEmails record. Stop the sequence only for stop-on-reply campaigns; otherwise preserve the existing send-state and schedule.

- [ ] **Step 5: Count unique replied leads from Replies**

Update `getStats_` and `getCampaignStats_` to derive reply counts from unique `Replies.leadId` values that still map to existing leads.

```js
function uniqueReplyLeadIds_(replies, leads) {
  const existing = new Set((leads || []).map((lead) => String(lead.id)));
  return new Set((replies || []).map((reply) => String(reply.leadId)).filter((id) => existing.has(id)));
}
```

- [ ] **Step 6: Run backend tests for GREEN**

Run: `node --test --test-isolation=none --test-reporter=spec tests/replyDetection.test.js`

Expected: all backend tests pass.

### Task 3: Five-Message Sequence Reliability

**Files:**
- Modify: `tests/replyDetection.test.js`
- Modify only if tests expose a defect: `coldpilot-app/Code.gs`

**Interfaces:**
- Verifies: `saveCampaignSequence`, `campaignStepsFor_`, `finalizeClaimedSend_`, `getNextSendAt_`, and `sendCampaignMessage_`.

- [ ] **Step 1: Write five-message persistence and advancement tests**

Save five mixed same/new-thread steps and assert all rows persist in order. Simulate finalization of steps 2, 3, 4, and 5 and assert currentStep transitions `2 -> 3 -> 4 -> 5`, configured `scheduledAt` values become `nextSendAt`, and step 5 sets status `done`.

```js
const fiveSteps = Array.from({ length: 5 }, (_, index) => ({
  step: index + 1,
  subject: `Message ${index + 1}`,
  body: `Body ${index + 1}`,
  scheduledAt: `2026-07-${String(11 + index).padStart(2, '0')}T10:00:00.000Z`,
  threadMode: index === 0 || index === 3 ? 'new' : 'followup'
}));
```

- [ ] **Step 2: Run five-message tests**

Run: `node --test --test-isolation=none --test-name-pattern="five-message" tests/replyDetection.test.js`

Expected: PASS if the dynamic engine is correct; otherwise FAIL at the exact later-step defect.

- [ ] **Step 3: Fix only defects exposed by the five-message tests**

Keep sequence rows contiguous and use the next numbered campaign step. Do not add a fixed limit or special-case step 3, 4, or 5.

- [ ] **Step 4: Verify later thread modes**

Add explicit step 4 new-thread and step 5 same-thread sender tests using the existing Gmail draft doubles. Confirm each selected `threadMode` reaches the correct Gmail path.

- [ ] **Step 5: Run backend tests for GREEN**

Run: `node --test --test-isolation=none --test-reporter=spec tests/replyDetection.test.js`

Expected: all backend tests pass.

### Task 4: Full Verification

**Files:**
- Verify: `coldpilot-app/Code.gs`
- Verify: `coldpilot-app/Client.html`
- Verify: `tests/replyDetection.test.js`
- Verify: `tests/clientUi.test.js`

**Interfaces:**
- Consumes all behavior delivered by Tasks 1-3.

- [ ] **Step 1: Run the complete suite**

Run: `node --test --test-isolation=none --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: zero failures.

- [ ] **Step 2: Parse both application scripts**

Run: `node -e "const fs=require('fs'),vm=require('vm'); new vm.Script(fs.readFileSync('coldpilot-app/Code.gs','utf8')); new vm.Script(fs.readFileSync('coldpilot-app/Client.html','utf8').replace(/^\\s*<script>\\s*/, '').replace(/\\s*<\\/script>\\s*$/, '')); console.log('syntax ok')"`

Expected: `syntax ok`.

- [ ] **Step 3: Check whitespace and focused source paths**

Run: `git diff --check`

Expected: no output and exit code 0.
