# Campaign State and Threading Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make campaign thread routing deterministic, make unsubscribe confirmation visibly immediate and fail-closed, and correct dashboard and lead status grouping.

**Architecture:** Keep the built-in Apps Script Gmail service and replace direct thread replies with reply drafts whose returned thread IDs can be verified. Use a temporary script-property unsubscribe marker to stop claims while Sheet persistence runs. Keep dashboard filtering in focused client helpers backed by behavior tests.

**Tech Stack:** Google Apps Script JavaScript, GmailApp, PropertiesService, LockService, HtmlService, browser JavaScript, Node test runner, Node VM.

## Global Constraints

- Do not require the Advanced Gmail service or any new customer setup.
- Same-thread sends must verify the returned Gmail thread ID before advancing a lead.
- New-thread sends must use a distinct subject when a repeated subject could be grouped by Gmail.
- The unsubscribe page must paint success before waiting for Apps Script, while server persistence remains authoritative.
- `Last 24 hours` must exclude import-only and schedule-only leads.
- Active statuses are exactly `ready`, `waiting`, `sending`, and `sent`; all other statuses appear in Done/stopped.
- Use TDD and preserve all unrelated behavior.

---

### Task 1: Deterministic Gmail Thread Routing

**Files:**
- Modify: `tests/replyDetection.test.js`
- Modify: `coldpilot-app/Code.gs`

**Interfaces:**
- Consumes: `sendCampaignMessage_(lead, step, subject, body, htmlBody, sentEmails)` and `finalizeClaimedSend_(claim, thread)`.
- Produces: `sendThreadFollowUp_(thread, body, htmlBody) -> GmailThread`, `effectiveNewThreadSubject_(subject, step, sentEmails) -> string`, and verified thread behavior for both modes.

- [ ] **Step 1: Write failing same-thread and new-thread tests**

Add tests that require same-thread sending to use a reply draft, verify the draft and sent message thread IDs, reject a mismatched draft before sending, and require a repeated new-thread subject to become `Subject - Message 2`.

```js
test('same-thread follow-up sends a reply draft and verifies its thread id', () => {
  const sentThread = { getId: () => 'thread-1', getFirstMessageSubject: () => 'Original subject' };
  const targetThread = {
    getId: () => 'thread-1',
    createDraftReplyAll: () => ({ send: () => ({ getThread: () => sentThread }) })
  };
  const context = loadCode();
  context.GmailApp = { getThreadById: () => targetThread };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'followup' },
    'Ignored follow-up subject',
    'Body',
    '<p>Body</p>',
    []
  );

  assert.equal(result.getId(), 'thread-1');
});

test('same-thread follow-up rejects a reply that Gmail puts on another thread', () => {
  const targetThread = {
    getId: () => 'thread-1',
    createDraftReplyAll: () => ({
      send: () => ({ getThread: () => ({ getId: () => 'thread-2' }) })
    })
  };
  const context = loadCode();
  context.GmailApp = { getThreadById: () => targetThread };

  assert.throws(() => context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'followup' },
    'Subject', 'Body', '<p>Body</p>', []
  ), /same Gmail thread/i);
});

test('new-thread step disambiguates a subject already used for that lead', () => {
  const drafts = [];
  const context = loadCode();
  context.GmailApp = {
    createDraft: (recipient, subject) => {
      drafts.push({ recipient, subject });
      return { send: () => ({ getThread: () => ({ getId: () => 'thread-2' }) }) };
    }
  };

  context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'new' },
    'Quick idea', 'Body', '<p>Body</p>',
    [{ leadId: 'lead-1', subject: 'Quick idea', threadId: 'thread-1' }]
  );

  assert.equal(drafts[0].subject, 'Quick idea - Message 2');
});
```

- [ ] **Step 2: Run the focused tests for RED**

Run: `node --test --test-name-pattern="same-thread follow-up sends|same-thread follow-up rejects|new-thread step disambiguates" tests/replyDetection.test.js`

Expected: FAIL because the current code calls `replyAll()` directly, does not verify the returned message thread, and does not disambiguate repeated subjects.

- [ ] **Step 3: Implement reply-draft verification and effective subjects**

Replace the direct reply helper and calculate the standalone subject before creating a new draft.

```js
function sendThreadFollowUp_(thread, body, htmlBody) {
  const expectedThreadId = String(thread.getId());
  const draft = thread.createDraftReplyAll(body, { htmlBody: htmlBody });
  const draftThread = draft.getMessage().getThread();
  if (!draftThread || String(draftThread.getId()) !== expectedThreadId) {
    draft.deleteDraft();
    throw new Error('Gmail could not prepare this follow-up in the same Gmail thread.');
  }
  const sentMessage = draft.send();
  const sentThread = sentMessage && sentMessage.getThread ? sentMessage.getThread() : null;
  if (!sentThread || String(sentThread.getId()) !== expectedThreadId) {
    throw new Error('Gmail did not keep this follow-up in the same Gmail thread.');
  }
  return sentThread;
}

function effectiveNewThreadSubject_(subject, step, sentEmails) {
  const requested = String(subject || '').trim();
  const duplicate = requested && (sentEmails || []).some((email) =>
    normalizeReplySubject_(email.subject) === normalizeReplySubject_(requested)
  );
  return duplicate ? `${requested} - Message ${Number(step.step || 1)}` : requested;
}
```

Return `sendThreadFollowUp_()` directly for same-thread paths. For standalone sends, call `GmailApp.createDraft()` with `effectiveNewThreadSubject_()`. Inspect `draft.getMessage().getThread()` before sending: if Gmail attached it to a prior stored thread, delete that draft, append ` - Message N` when not already present, and create one replacement draft. Reject before sending if the replacement is still attached to a prior thread. Verify the sent message thread once more after `send()`.

- [ ] **Step 4: Persist Gmail's effective subject**

In `finalizeClaimedSend_`, derive the stored subject from the thread when available.

```js
const effectiveSubject = thread && thread.getFirstMessageSubject
  ? thread.getFirstMessageSubject()
  : claim.subject;
```

Write `effectiveSubject` to `SentEmails.subject` so later verification searches for the actual Gmail subject.

- [ ] **Step 5: Run backend tests for GREEN**

Run: `node --test --test-reporter=spec tests/replyDetection.test.js`

Expected: all backend tests pass.

### Task 2: Instant and Fail-Closed Unsubscribe

**Files:**
- Modify: `tests/replyDetection.test.js`
- Modify: `coldpilot-app/Code.gs`

**Interfaces:**
- Produces: `markPendingUnsubscribe_(leadId)`, `clearPendingUnsubscribe_(leadId)`, `pendingUnsubscribeIds_() -> Set<string>`, and `confirmUnsubscribe(leadId)` using those markers.
- Consumes: `handleUnsubscribe_(leadId)` and `claimDueSends_(limit, options)`.

- [ ] **Step 1: Write failing pending-stop and page-order tests**

Add tests proving that `confirmUnsubscribe` sets a pending marker before persistence, clears it after success, leaves it after a thrown persistence error, and `claimDueSends_` excludes a pending lead. Extend the GET page test to assert the optimistic renderer appears before `google.script.run`.

```js
test('unsubscribe confirmation marks pending before persistence and clears after success', () => {
  const events = [];
  const properties = new Map();
  const context = loadCode({ PropertiesService: scriptPropertiesStub(properties, events) });
  context.handleUnsubscribe_ = () => {
    events.push('persist');
    return { ok: true, title: 'You are unsubscribed', message: 'Stopped.' };
  };

  context.confirmUnsubscribe('lead-1');

  assert.deepEqual(events, ['set:lead-1', 'persist', 'delete:lead-1']);
});

test('unsubscribe page paints success before starting the server call', () => {
  const html = renderUnsubscribeConfirmationForTest('lead-1');
  assert.ok(html.indexOf('showUnsubscribePending()') < html.indexOf('google.script.run'));
});
```

- [ ] **Step 2: Run unsubscribe tests for RED**

Run: `node --test --test-name-pattern="unsubscribe confirmation marks pending|unsubscribe page paints success|pending unsubscribe" tests/replyDetection.test.js`

Expected: FAIL because no pending marker exists and the page waits for the server result before showing success.

- [ ] **Step 3: Implement pending script-property markers**

Use a stable prefix and make send claiming filter marked lead IDs.

```js
const PENDING_UNSUBSCRIBE_PREFIX = 'pendingUnsubscribe:';

function markPendingUnsubscribe_(leadId) {
  PropertiesService.getScriptProperties().setProperty(
    `${PENDING_UNSUBSCRIBE_PREFIX}${String(leadId)}`,
    new Date().toISOString()
  );
}

function clearPendingUnsubscribe_(leadId) {
  PropertiesService.getScriptProperties().deleteProperty(
    `${PENDING_UNSUBSCRIBE_PREFIX}${String(leadId)}`
  );
}

function pendingUnsubscribeIds_() {
  const properties = PropertiesService.getScriptProperties().getProperties();
  return new Set(Object.keys(properties)
    .filter((key) => key.startsWith(PENDING_UNSUBSCRIBE_PREFIX))
    .map((key) => key.slice(PENDING_UNSUBSCRIBE_PREFIX.length)));
}
```

`confirmUnsubscribe` sets the marker, invokes persistence, clears only on `result.ok`, and rethrows failures with the marker intact. `doPost` calls `confirmUnsubscribe`. `claimDueSends_` filters pending IDs before claiming.

- [ ] **Step 4: Paint the confirmation page immediately**

At the start of the JavaScript-enabled submit path, prevent navigation, hide the form, set the success heading/message, then invoke `google.script.run`. The existing failure handler changes the page to `Could not unsubscribe`, restores the form, and changes the button to `Try again`.

```js
function showUnsubscribePending() {
  document.getElementById('unsubscribe-form').hidden = true;
  document.getElementById('unsubscribe-title').textContent = 'You are unsubscribed';
  document.getElementById('unsubscribe-message').textContent =
    'You will not receive more campaign emails from this sender.';
}
```

- [ ] **Step 5: Run backend tests for GREEN**

Run: `node --test --test-reporter=spec tests/replyDetection.test.js`

Expected: all unsubscribe, send-claim, and existing backend tests pass.

### Task 3: Campaign-Only Activity and Immediate Done Grouping

**Files:**
- Modify: `tests/clientUi.test.js`
- Modify: `coldpilot-app/Client.html`

**Interfaces:**
- Produces: `isActiveLead(lead) -> boolean`, `isArchivedLead(lead) -> boolean`, and corrected `recentLeadMovement()` / `activityTimeFor(lead)`.
- Consumes: `state.leads`, `state.campaigns`, and `isAssignedCampaign(campaignId)`.

- [ ] **Step 1: Add an executable client test harness and failing behavior tests**

Load the stripped client script in a VM where DOM registration and timers are inert, then evaluate helpers against explicit state.

```js
function loadClientContext() {
  const context = {
    console,
    setInterval: () => 0,
    HTMLElement: function HTMLElement() {},
    document: {
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    }
  };
  vm.createContext(context);
  vm.runInContext(clientScript(), context);
  return context;
}

test('recent activity excludes imported and merely scheduled leads', () => {
  const context = loadClientContext();
  vm.runInContext(`
    state.campaigns = [{ campaignId: 'campaign-1' }];
    state.leads = [
      { id: 'imported', campaignId: 'campaign-1', status: 'ready', lastActivity: 'Imported', nextSendAt: new Date().toISOString() },
      { id: 'sent', campaignId: 'campaign-1', status: 'waiting', lastActivity: 'Sent step 1', lastSentAt: new Date().toISOString() },
      { id: 'unassigned', campaignId: 'unassigned', status: 'done', completedAt: new Date().toISOString() }
    ];
  `, context);
  assert.deepEqual(Array.from(vm.runInContext('recentLeadMovement().map((lead) => lead.id)', context)), ['sent']);
});

test('all stopped statuses move to Done immediately', () => {
  const context = loadClientContext();
  const result = vm.runInContext(`
    ['done', 'replied', 'unsubscribed', 'bounced', 'paused']
      .map((status) => isArchivedLead({ status }))
  `, context);
  assert.deepEqual(Array.from(result), [true, true, true, true, true]);
});
```

- [ ] **Step 2: Run client tests for RED**

Run: `node --test --test-name-pattern="recent activity excludes|all stopped statuses" tests/clientUi.test.js`

Expected: FAIL because `nextSendAt` counts as activity and terminal statuses wait 24 hours before archiving.

- [ ] **Step 3: Implement explicit status and activity predicates**

```js
function isActiveLead(lead) {
  return ['ready', 'waiting', 'sending', 'sent'].includes(String(lead.status || ''));
}

function isArchivedLead(lead) {
  return !isActiveLead(lead);
}

function activityTimeFor(lead) {
  if (/^Imported\b/i.test(String(lead.lastActivity || ''))) return 0;
  const value = lead.completedAt || lead.lastSentAt || '';
  const time = value ? new Date(value).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
}
```

Filter `recentLeadMovement()` through `isAssignedCampaign(lead.campaignId)` before the 24-hour timestamp test. Rename the second lead panel heading to `Done / stopped` and update its explanatory copy.

- [ ] **Step 4: Run client tests for GREEN**

Run: `node --test --test-reporter=spec tests/clientUi.test.js`

Expected: all client tests pass.

### Task 4: Full Regression Verification

**Files:**
- Verify: `coldpilot-app/Code.gs`
- Verify: `coldpilot-app/Client.html`
- Verify: `tests/replyDetection.test.js`
- Verify: `tests/clientUi.test.js`

**Interfaces:**
- Consumes: all behavior delivered by Tasks 1-3.
- Produces: verified deployment-ready source files.

- [ ] **Step 1: Run the complete test suite**

Run: `node --test --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: every test passes with zero failures.

- [ ] **Step 2: Parse both application scripts**

Run: `node -e "const fs=require('fs'),vm=require('vm'); new vm.Script(fs.readFileSync('coldpilot-app/Code.gs','utf8')); new vm.Script(fs.readFileSync('coldpilot-app/Client.html','utf8').replace(/^\\s*<script>\\s*/, '').replace(/\\s*<\\/script>\\s*$/, '')); console.log('syntax ok')"`

Expected: `syntax ok` and exit code 0.

- [ ] **Step 3: Check whitespace and inspect the focused diff**

Run: `git diff --check`

Expected: no output and exit code 0.

Inspect only the four application/test files and confirm no unrelated behavior changed.
