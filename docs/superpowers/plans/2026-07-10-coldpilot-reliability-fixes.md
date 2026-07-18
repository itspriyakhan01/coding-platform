# ColdPilot Reliability Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix only the four reviewed reliability issues around parallel requests, Gmail thread safety, reply sync scaling, and unsubscribe scanner safety.

**Architecture:** Move Gmail calls outside long-held script locks by claiming and merging lead state in short locked sections. Replace unsafe Gmail thread fallback and per-lead reply scans with verified, bounded matching. Change unsubscribe GET into a read-only confirmation page and POST into the only mutating path.

**Tech Stack:** Google Apps Script JavaScript, GmailApp, LockService, HtmlService, Node test runner with VM-loaded Apps Script code.

## Global Constraints

- Do not change public app access, sales copy, quota policy, unrelated UI, or campaign behavior outside the four reliability fixes.
- Use TDD: each behavior change gets a failing test before production code.
- Use short locks for Sheets state transitions; no Gmail network call should run while the script lock is held.
- Same-thread follow-up may use stored lead thread ID, previous SentEmails thread ID, or exact prior campaign subject; it must not use email-only thread fallback.
- Browser silent auto-sync must skip when a background trigger is installed; manual sync remains available.
- Unsubscribe GET must not mutate data; unsubscribe POST performs the existing suppression and lead updates.

---

### Task 1: Add Regression Tests

**Files:**
- Modify: `tests/replyDetection.test.js`
- Modify: `tests/clientUi.test.js`

**Interfaces:**
- Consumes: existing `loadCode(overrides)`, `test`, `assert`, client source parsing helpers.
- Produces: failing regression coverage for concurrency lock duration, verified thread fallback, bounded sync, trigger-aware browser polling, and GET/POST unsubscribe behavior.

- [ ] **Step 1: Write failing backend tests**

Add tests that assert `sendDueBatch` calls Gmail with `lockHeld === false`, same-thread follow-up with no verified thread does not call email-only search, same-thread fallback can use a prior SentEmails subject, `syncReplies` uses bounded Gmail search calls with many leads, `doGet` with unsubscribe renders a confirmation without invoking mutation, and `doPost` invokes the unsubscribe handler path.

- [ ] **Step 2: Write failing client test**

Add a client test that finds the silent auto-sync timer callback and proves it checks `state.triggerStatus.installed` before calling `syncReplies({ silent: true })`, while the named `syncReplies` function remains callable for manual sync.

- [ ] **Step 3: Run tests for RED**

Run: `node --test --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: new tests fail for missing reliability behavior while existing tests still load.

### Task 2: Short-Lock Sending and Verified Thread Fallback

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Produces: `claimDueSends_(limit, now)`, `finalizeClaimedSend_(claim, result)`, `restoreClaimedSend_(claim, error)`, `findVerifiedSentThread_(lead, step)`.

- [ ] **Step 1: Implement claim/merge send flow**

Refactor `sendDueBatch` so it claims due leads under `withScriptLock_`, releases the lock, calls Gmail once per claim, then finalizes or restores each lead under a short lock by current lead ID and claim ID.

- [ ] **Step 2: Implement verified same-thread lookup**

Remove `findRecentSentThreadByEmail_` usage. Same-thread follow-up uses lead `threadId`, latest `SentEmails.threadId`, then exact prior sent subject search. Missing verified thread skips sending and records a clear activity without creating a fresh unrelated thread.

- [ ] **Step 3: Run backend tests**

Run: `node --test --test-reporter=spec tests/replyDetection.test.js`

Expected: concurrency and thread tests pass.

### Task 3: Bounded Reply Sync and Browser Stand-Down

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Modify: `coldpilot-app/Client.html`
- Test: `tests/replyDetection.test.js`
- Test: `tests/clientUi.test.js`

**Interfaces:**
- Produces: `createReplySyncSnapshot_()`, `scanRecentReplies_(snapshot)`, `mergeReplySyncResults_(results)`, `messageMatchesTrackedLead_(message, trackedLead)`.

- [ ] **Step 1: Refactor backend sync**

Make `syncReplies` snapshot lead/sent/reply data inside a short lock, perform one bounded recent Gmail search outside the lock, match replies by email plus thread ID or prior subject, then merge latest state under a short lock with duplicate reply protection.

- [ ] **Step 2: Update browser auto-sync**

Change `startAutoReplySync` so silent timer polling returns early when `state.triggerStatus.installed` is true. Leave manual `syncReplies()` behavior intact.

- [ ] **Step 3: Run sync tests**

Run: `node --test --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: bounded sync and client trigger tests pass.

### Task 4: POST-Confirmed Unsubscribe

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Produces: `doPost(e)`, `renderUnsubscribeConfirmationPage_(token)`.

- [ ] **Step 1: Implement read-only GET**

Change `doGet(e)` so `?unsubscribe=<token>` renders a confirmation form and does not call `handleUnsubscribe_`.

- [ ] **Step 2: Implement mutating POST**

Add `doPost(e)` so a submitted unsubscribe token calls `handleUnsubscribe_` and renders the existing result page. Invalid/missing token renders the existing error result.

- [ ] **Step 3: Run unsubscribe tests**

Run: `node --test --test-reporter=spec tests/replyDetection.test.js`

Expected: GET is read-only and POST mutates through the existing handler.

### Task 5: Full Verification

**Files:**
- Verify: `coldpilot-app/Code.gs`
- Verify: `coldpilot-app/Client.html`
- Verify: `tests/replyDetection.test.js`
- Verify: `tests/clientUi.test.js`

- [ ] **Step 1: Run full tests**

Run: `node --test --test-reporter=spec tests/clientUi.test.js tests/replyDetection.test.js`

Expected: all tests pass.

- [ ] **Step 2: Run syntax checks**

Run Node VM syntax checks for `Code.gs` and stripped `Client.html` script content.

Expected: both parse without throwing.

- [ ] **Step 3: Run whitespace diff check**

Run: `git diff --check`

Expected: no whitespace errors.
