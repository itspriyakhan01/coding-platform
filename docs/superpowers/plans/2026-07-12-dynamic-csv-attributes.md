# Dynamic CSV Attributes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve every imported CSV column and allow exact-header, case-insensitive placeholders such as `{{First Name}}`, `{{Position}}`, and `{{Recent News}}` in campaign subjects, plain-text bodies, and HTML bodies.

**Architecture:** `Client.html` parses CSV rows into the existing core lead fields plus an `attributes` object keyed by the original header text. `Code.gs` stores that object as JSON in a new `attributes` column on `Leads`, parses it on reads, and renders any `{{Header}}` token case-insensitively. Existing `{{firstName}}`, `{{company}}`, and `{{intro}}` templates remain compatible.

**Tech Stack:** Google Apps Script V8, vanilla browser JavaScript, Google Sheets, Node.js `node:test` and `vm` test harnesses.

## Global Constraints

- Preserve every non-empty CSV header automatically; there is no column-selection UI.
- Auto-detect common email headers, including `Email`, `Email Address`, and `Work Email`.
- Keep placeholder spelling based on the original CSV header while matching capitalization case-insensitively.
- Replace missing values with an empty string.
- Support custom placeholders in subjects, plain-text bodies, and HTML bodies.
- Show a confirmation preview containing lead count, detected email header, and available placeholders before import.
- Do not add a variable picker or fallback-placeholder syntax.
- Preserve all current campaign, scheduling, threading, reply, and unsubscribe behavior.

---

### Task 1: Preserve CSV Headers And Preview Import

**Files:**
- Modify: `coldpilot-app/Client.html`
- Test: `tests/clientUi.test.js`

**Interfaces:**
- Produces: `parseCsvImport(csvText) -> { leads, headers, emailHeader }`
- Produces: each lead contains `attributes: Record<string, string>` using original headers.
- Consumes: existing `parseCsv`, `normalizeCsvHeader`, and `showConfirmDialog` helpers.

- [ ] **Step 1: Add failing parser tests**

Test `abc.csv`-style input and assert that `First Name`, `Position`, `Recent News`, and all other columns survive in `lead.attributes`; assert `Email Address` is detected as the recipient field.

- [ ] **Step 2: Run parser tests and verify failure**

Run: `node --test --test-name-pattern='dynamic CSV' tests/clientUi.test.js`

Expected: FAIL because `attributes` and `parseCsvImport` do not exist.

- [ ] **Step 3: Implement import metadata and confirmation**

Refactor `parseCsvLeads` through `parseCsvImport`. Keep original trimmed header labels, build a normalized lookup only for core-field detection, and place every header/value pair in `attributes`. Update `handleCsvImport` to await a confirmation dialog showing the detected email column and placeholders before calling `importLeads`.

- [ ] **Step 4: Run focused tests**

Run: `node --test --test-name-pattern='dynamic CSV' tests/clientUi.test.js`

Expected: PASS.

---

### Task 2: Persist Attributes And Render Dynamic Placeholders

**Files:**
- Modify: `coldpilot-app/Code.gs`
- Test: `tests/replyDetection.test.js`

**Interfaces:**
- Produces: `serializeLeadAttributes_(attributes) -> string`
- Produces: `parseLeadAttributes_(value) -> Record<string, string>`
- Updates: `renderTemplate_(template, lead)` to resolve arbitrary placeholders.
- Consumes: `lead.attributes` from Task 1.

- [ ] **Step 1: Add failing persistence and rendering tests**

Assert the `Leads` schema contains `attributes`; imported custom values are JSON-serialized; existing rows with blank attributes remain valid; `{{Position}}`, `{{position}}`, and `{{POSITION}}` all resolve; unknown or missing values become blank; dynamic values render in subject, plain text, and HTML paths.

- [ ] **Step 2: Run focused tests and verify failure**

Run: `node --test --test-name-pattern='dynamic attribute' tests/replyDetection.test.js`

Expected: FAIL because custom attribute storage and rendering are not implemented.

- [ ] **Step 3: Implement storage and rendering**

Append `attributes` to the `Leads` schema. Serialize only plain key/value data during `importLeads`, parse JSON when returning leads to the client, and construct a case-insensitive render map combining custom attributes with backward-compatible aliases for `firstName`, `company`, and `intro`. Replace every `{{...}}` token; trim only the token lookup, not the stored header.

- [ ] **Step 4: Run focused tests**

Run: `node --test --test-name-pattern='dynamic attribute' tests/replyDetection.test.js`

Expected: PASS.

---

### Task 3: Regression Verification And Deployment

**Files:**
- Verify: `coldpilot-app/Code.gs`
- Verify: `coldpilot-app/Client.html`
- Verify: `coldpilot-app/Index.html`
- Verify: `coldpilot-app/Styles.html`
- Verify: `coldpilot-app/appsscript.json`

**Interfaces:**
- Consumes: dynamic import and rendering behavior from Tasks 1-2.
- Produces: private dashboard deployment and matching public unsubscribe deployment.

- [ ] **Step 1: Run complete verification**

Run: `node --test tests/replyDetection.test.js tests/clientUi.test.js`

Expected: all tests pass with zero failures.

- [ ] **Step 2: Parse server and client JavaScript**

Run Node syntax checks for `Code.gs` and the script body inside `Client.html`.

Expected: both parse successfully.

- [ ] **Step 3: Push and deploy**

Publish current code to a new anonymous version for the existing public unsubscribe deployment, restore `appsscript.json` to `MYSELF`, then publish a new private dashboard version.

- [ ] **Step 4: Verify deployment boundaries**

Confirm the public unsubscribe URL returns HTTP 200 anonymously, the private dashboard redirects anonymous requests to Google sign-in, and `clasp deployments` reports the new versions.

- [ ] **Step 5: Verify a real CSV example locally**

Parse `abc.csv` and render a template containing `{{First Name}}`, `{{Position}}`, and `{{Recent News}}`. Expected first-row output includes `Elena`, `VP of Sales`, and `Promoted Elena to VP of Sales`.
