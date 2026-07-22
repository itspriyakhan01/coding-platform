const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function clientScript() {
  return fs.readFileSync('coldpilot-app/Client.html', 'utf8')
    .replace(/^\s*<script>\s*/, '')
    .replace(/\s*<\/script>\s*$/, '');
}

function stylesSource() {
  return fs.readFileSync('coldpilot-app/Styles.html', 'utf8');
}

function indexSource() {
  return fs.readFileSync('coldpilot-app/Index.html', 'utf8');
}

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

test('client uses in-app dialogs instead of native browser popups', () => {
  const script = clientScript();

  assert.doesNotMatch(script, /\bwindow\.(confirm|prompt|alert)\b/);
  assert.match(script, /showConfirmDialog/);
  assert.match(script, /showTextInputDialog/);
});

test('dynamic CSV import preserves original headers and every column value', () => {
  const context = loadClientContext();
  const csv = [
    'Email Address,First Name,Organization,Position,Recent News',
    'elena@brightpath.example,Elena,BrightPath,VP of Sales,Promoted Elena to VP of Sales'
  ].join('\n');

  const result = JSON.parse(JSON.stringify(context.parseCsvImport(csv)));

  assert.deepEqual(result.headers, ['Email Address', 'First Name', 'Organization', 'Position', 'Recent News']);
  assert.equal(result.emailHeader, 'Email Address');
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].email, 'elena@brightpath.example');
  assert.equal(result.leads[0].firstName, 'Elena');
  assert.equal(result.leads[0].company, 'BrightPath');
  assert.deepEqual(result.leads[0].attributes, {
    'Email Address': 'elena@brightpath.example',
    'First Name': 'Elena',
    Organization: 'BrightPath',
    Position: 'VP of Sales',
    'Recent News': 'Promoted Elena to VP of Sales'
  });
});

test('dynamic CSV import preview lists detected placeholders before upload', () => {
  const context = loadClientContext();
  const preview = context.csvImportPreview({
    headers: ['Email Address', 'First Name', 'Position'],
    emailHeader: 'Email Address',
    leads: [{ email: 'elena@example.com' }]
  });
  const script = clientScript();

  assert.match(preview, /1 lead/);
  assert.match(preview, /Email Address/);
  assert.match(preview, /\{\{Email Address\}\}/);
  assert.match(preview, /\{\{First Name\}\}/);
  assert.match(preview, /\{\{Position\}\}/);
  assert.match(script, /await showConfirmDialog/);
  assert.match(script, /confirmText:\s*'Import leads'/);
});

test('dynamic CSV import auto-detects a Work Email recipient column', () => {
  const context = loadClientContext();
  const result = context.parseCsvImport([
    'Work Email,Full Name,Position',
    'james@example.com,James Wilson,Head of Growth'
  ].join('\n'));

  assert.equal(result.emailHeader, 'Work Email');
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].email, 'james@example.com');
});

test('campaign editor explains message thread behavior', () => {
  const script = clientScript();

  assert.match(script, /Thread behavior/);
  assert.match(script, /Start new thread/);
  assert.match(script, /Follow up in same thread/);
});

test('campaign editor exposes per-campaign automation states', () => {
  const script = clientScript();

  assert.match(script, /Automation/);
  assert.match(script, /Manual/);
  assert.match(script, /Automatic/);
  assert.match(script, /Paused/);
});

test('campaign editor exposes the clarified stop-on-reply toggle', () => {
  const script = clientScript();

  assert.match(script, /id="campaign-stop-on-reply"/);
  assert.match(script, /Stop sequence when a lead replies/);
  assert.match(script, /When off, replies are recorded but scheduled messages continue/);
  assert.match(script, /Unsubscribes and bounces always stop/);
  assert.match(script, /stopOnReply/);
  assert.match(script, /saveCampaignSequence\(campaignId, campaignName, sequence, automationStatus, stopOnReply\)/);
});

test('campaign editor wires preview button to current unsaved message fields', () => {
  const script = clientScript();

  assert.match(script, /data-preview-step/);
  assert.match(script, /event\.target\.dataset\.previewStep\) previewSequenceStep\(event\.target\.dataset\.previewStep\)/);
  assert.match(script, /function previewSequenceStep\(stepNumber\)/);
  assert.match(script, /function sequenceStepFromCard\(card\)/);
  assert.match(script, /showPreviewDialog/);
});

test('plain text mode hides all HTML-only editor fields', () => {
  const script = clientScript();
  const styles = stylesSource();

  assert.match(script, /data-html-fields/);
  assert.match(script, /updateMessageModeFields\(event\.target\.closest\('\.step-card'\)\)/);
  assert.match(script, /htmlFields\.hidden = !isHtml/);
  assert.match(script, /isHtml \? 'Plain text fallback' : 'Message'/);
  assert.match(styles, /\.message-html-fields\[hidden\]\s*\{[\s\S]*?display:\s*none/);
});

test('campaign cards preview only through the Preview button dialog', () => {
  const script = clientScript();
  const styles = stylesSource();

  assert.match(script, /data-preview-step/);
  assert.match(script, /showPreviewDialog/);
  assert.doesNotMatch(script, /data-preview-frame/);
  assert.doesNotMatch(script, /updateInlinePreview/);
  assert.doesNotMatch(styles, /\.email-preview/);
});

test('unsaved campaign timing survives one-minute background data refreshes', () => {
  const script = clientScript();

  assert.match(script, /campaignDrafts:\s*\{\}/);
  assert.match(script, /document\.addEventListener\('input', handleCampaignDraftInput\)/);
  assert.match(script, /function captureCampaignDraft\(\)/);
  assert.match(script, /scheduledAt:\s*datetimeLocalToIso\(fieldValue\(card, 'scheduledAt'\)\)/);
  assert.match(script, /function restoreCampaignDrafts\(\)/);
  assert.match(script, /restoreCampaignDrafts\(\);[\s\S]*?render\(\)/);
  assert.match(script, /onSuccess:\s*\(\) => clearCampaignDraft\(campaignId\)/);
});

test('background refresh leaves the active unsaved campaign DOM untouched', () => {
  const script = clientScript();
  const renderBlock = script.match(/function render\(options = \{\}\) \{[\s\S]*?\n\}/)?.[0] || '';

  assert.match(script, /function hasUnsavedCampaignDraft\(\)/);
  assert.match(renderBlock, /if \(options\.forceSequence \|\| !hasUnsavedCampaignDraft\(\)\) renderSequence\(\)/);
  assert.doesNotMatch(renderBlock, /\n\s*renderSequence\(\);/);
  assert.match(script, /onSuccess:\s*\(\) => clearCampaignDraft\(campaignId\)/);
});

test('client uses optimistic fast mutations for non-Gmail actions', () => {
  const script = clientScript();

  assert.match(script, /function runFastMutation\(/);
  assert.match(script, /function snapshotFastState\(/);
  assert.match(script, /function mergeFastResponse\(/);
  assert.match(script, /applyOptimisticDeleteLeads\(\[leadId\]\)/);
  assert.match(script, /applyOptimisticAssignCampaign\(leadIds,\s*campaignId\)/);
  assert.match(
    script,
    /applyOptimisticSequenceSave\(campaignId,\s*campaignName,\s*sequence,\s*automationStatus,\s*stopOnReply\)/
  );
});

test('client keeps campaign enrollments as independent optimistic state', () => {
  const script = clientScript();

  assert.match(script, /enrollments:\s*\[\]/);
  assert.match(script, /state\.enrollments\s*=\s*data\.enrollments\s*\|\|\s*\[\]/);
  assert.match(script, /enrollments:\s*cloneFastData\(state\.enrollments\)/);
  assert.match(script, /if \(data\.createdEnrollments\) mergeEnrollmentRows\(data\.createdEnrollments\)/);
  assert.match(script, /if \(data\.skippedLeadIds\) removeSkippedOptimisticEnrollments\(data\.skippedLeadIds, data\.campaignId\)/);
  assert.match(script, /function mergeEnrollmentRows\(/);
  assert.match(script, /function removeSkippedOptimisticEnrollments\(/);
  assert.match(script, /applyOptimisticAssignCampaign\(leadIds,\s*campaignId\)/);
  assert.doesNotMatch(
    script.match(/function applyOptimisticAssignCampaign\([\s\S]*?\n\}/)?.[0] || '',
    /state\.leads\s*=\s*state\.leads\.map/
  );
});

test('fast mutation completion does not force the user back after they changed tabs', () => {
  const script = clientScript();
  const successBlock = script.match(/\.withSuccessHandler\(\(data\) => \{[\s\S]*?\}\)\s*\.withFailureHandler/)?.[0] || '';

  assert.match(script, /const startedTab = activeTabId\(\)/);
  assert.match(script, /setActiveTabIfStillOn\(startedTab,\s*options\.activeTab\)/);
  assert.doesNotMatch(successBlock, /setActiveTab\(options\.activeTab\)/);
});

test('fast mutation failure rollback does not erase newer parallel actions', () => {
  const script = clientScript();

  assert.match(script, /fastMutationVersion:\s*0/);
  assert.match(script, /const mutationVersion = \+\+state\.fastMutationVersion/);
  assert.match(script, /if \(mutationVersion === state\.fastMutationVersion\) \{/);
  assert.match(script, /state\.fastMutationRefreshNeeded = true/);
  assert.match(script, /finishFastMutation\(\)/);
});

test('reply sync queues overlapping requests instead of ignoring the second one', () => {
  const script = clientScript();

  assert.match(script, /pendingSyncOptions:\s*null/);
  assert.match(script, /function queueSyncReplies\(options\)/);
  assert.match(script, /function finishSyncReplies\(\)/);
  assert.match(script, /if \(state\.syncInFlight\) \{\s*queueSyncReplies\(options\);\s*return;\s*\}/);
  assert.doesNotMatch(script, /if \(state\.syncInFlight\) return;/);
});

test('server success callbacks never directly force a tab switch', () => {
  const script = clientScript();
  const successHandlers = [...script.matchAll(/\.withSuccessHandler\(\(data\) => \{[\s\S]*?\}\)\s*\.withFailureHandler/g)];

  assert.ok(successHandlers.length > 4);
  successHandlers.forEach((handler) => {
    assert.doesNotMatch(handler[0], /setActiveTab\('/);
  });
});

test('dashboard explains that automatic sending runs every minute while closed', () => {
  const script = clientScript();

  assert.match(script, /AUTO_SYNC_MS\s*=\s*1\s*\*\s*60\s*\*\s*1000/);
  assert.match(script, /Automatic sends are checked every minute, even while this app is closed/);
});

test('open dashboard runs due automation when the background heartbeat is stale', () => {
  const script = clientScript();
  const autoSyncBlock = script.match(/function startAutoReplySync\(\) \{[\s\S]*?\n\}/)?.[0] || '';

  assert.match(autoSyncBlock, /maybeRunOpenAppAutomation\(\)/);
  assert.match(autoSyncBlock, /backgroundHeartbeatIsFresh\(\)/);
  assert.match(autoSyncBlock, /return/);
  assert.match(autoSyncBlock, /syncReplies\(\{\s*silent:\s*true\s*\}\)/);
  assert.match(script, /function hasDueAutomaticEnrollment\(now = Date\.now\(\)\)/);
  assert.match(script, /\.outreachHeartbeat\(\)/);
  assert.match(script, /HEARTBEAT_STALE_MS\s*=\s*2\s*\*\s*60\s*\*\s*1000/);
  assert.match(script, /function syncReplies\(options = \{\}\)/);
});

test('open app automation targets only due enrollments in automatic campaigns', () => {
  const context = loadClientContext();
  vm.runInContext(`
    state.campaigns = [
      { campaignId: 'automatic', automationStatus: 'automatic' },
      { campaignId: 'manual', automationStatus: 'manual' }
    ];
    state.enrollments = [
      { campaignId: 'manual', status: 'ready', nextSendAt: '2026-07-22T10:00:00.000Z' },
      { campaignId: 'automatic', status: 'ready', nextSendAt: '2026-07-22T11:00:00.000Z' }
    ];
  `, context);

  assert.equal(context.hasDueAutomaticEnrollment(new Date('2026-07-22T10:30:00.000Z').getTime()), false);
  assert.equal(context.hasDueAutomaticEnrollment(new Date('2026-07-22T11:01:00.000Z').getTime()), true);
});

test('settings hides manual background trigger controls from customers', () => {
  const script = clientScript();

  assert.doesNotMatch(script, /Background sending/);
  assert.doesNotMatch(script, /Send due emails from trigger/);
  assert.doesNotMatch(script, /Install 5-minute trigger/);
  assert.doesNotMatch(script, /id === 'install-trigger'/);
  assert.doesNotMatch(script, /id === 'remove-trigger'/);
});

test('settings exposes unsubscribe footer toggle', () => {
  const script = clientScript();

  assert.match(script, /include-unsubscribe-footer/);
  assert.match(script, /Add unsubscribe footer to every email/);
  assert.match(script, /includeUnsubscribeFooter:\s*document\.querySelector\('#include-unsubscribe-footer'\)\?\.checked/);
});

test('settings saves an editable business mailing address', () => {
  const script = clientScript();

  assert.match(script, /id="physical-address"/);
  assert.match(script, /Business mailing address/);
  assert.match(script, /physicalAddress:\s*document\.querySelector\('#physical-address'\)\?\.value\?\.trim\(\)/);
});

test('queue only previews leads due within the next 24 hours', () => {
  const script = clientScript();

  assert.match(script, /QUEUE_LOOKAHEAD_MS\s*=\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/);
  assert.match(script, /state\.enrollments/);
  assert.match(script, /\.filter\(\(item\) => isQueueEligible\(item\.enrollment, now\)\)/);
  assert.match(script, /nextSendTimeFor\(enrollment\)\s*<=\s*now\s*\+\s*QUEUE_LOOKAHEAD_MS/);
  assert.match(script, /campaignNameFor\(enrollment\.campaignId\)/);
});

test('queue distinguishes due-now sends from upcoming previews', () => {
  const script = clientScript();
  const context = loadClientContext();

  assert.match(script, /Send all due now/);
  assert.doesNotMatch(script, /batch-limit/);
  assert.doesNotMatch(script, /Daily cap:/);
  assert.match(script, /\$\{escapeHtml\(dueCount\)\} due now/);
  assert.match(script, /function sendSummaryNotice\(summary\)/);
  assert.equal(
    vm.runInContext(`sendSummaryNotice({ claimed: 0, sent: 0, failed: 0, paused: 0, errors: [] })`, context),
    'No emails are due yet. Queue also previews emails scheduled within the next 24 hours.'
  );
  assert.match(
    vm.runInContext(`sendSummaryNotice({ claimed: 1, sent: 0, failed: 1, paused: 0, errors: ['Gmail quota exceeded'] })`, context),
    /Gmail quota exceeded/
  );
});

test('open queue refreshes sheet state after background trigger runs', () => {
  const script = clientScript();
  const countdownBlock = script.match(/function startQueueCountdown\(\) \{[\s\S]*?\n\}/)?.[0] || '';

  assert.match(script, /dataLoadInFlight:\s*false/);
  assert.match(script, /if \(options\.silent && state\.dataLoadInFlight\) return/);
  assert.match(countdownBlock, /renderQueue\(\)/);
  assert.match(countdownBlock, /state\.triggerStatus\?\.installed/);
  assert.match(countdownBlock, /loadData\(\{\s*silent:\s*true\s*\}\)/);
});

test('recent activity excludes imported, merely scheduled, and unassigned leads', () => {
  const context = loadClientContext();
  vm.runInContext(`
    state.campaigns = [{ campaignId: 'campaign-1' }];
    state.leads = [
      { id: 'imported' },
      { id: 'imported-suppressed', status: 'unsubscribed' },
      { id: 'sent' },
      { id: 'replied' },
      { id: 'unassigned' }
    ];
    state.enrollments = [
      { enrollmentId: 'e-sent', leadId: 'sent', campaignId: 'campaign-1', status: 'waiting', lastActivity: 'Sent step 1', lastSentAt: new Date().toISOString() },
      { enrollmentId: 'e-replied', leadId: 'replied', campaignId: 'campaign-1', status: 'replied', lastActivity: 'Reply detected', completedAt: new Date().toISOString() }
    ];
  `, context);

  const ids = Array.from(vm.runInContext('recentLeadMovement().map((lead) => lead.id)', context)).sort();

  assert.deepEqual(ids, ['replied', 'sent']);
});

test('lead grouping uses campaign enrollments for New Active and Done', () => {
  const context = loadClientContext();
  vm.runInContext(`
    state.leads = [
      { id: 'new' },
      { id: 'active' },
      { id: 'done' },
      { id: 'mixed' }
    ];
    state.enrollments = [
      { enrollmentId: 'e-active', leadId: 'active', status: 'waiting' },
      { enrollmentId: 'e-done', leadId: 'done', status: 'done' },
      { enrollmentId: 'e-mixed-old', leadId: 'mixed', status: 'done' },
      { enrollmentId: 'e-mixed-live', leadId: 'mixed', status: 'paused' }
    ];
  `, context);

  const result = Array.from(vm.runInContext(
    `state.leads.map((lead) => ({ id: lead.id, bucket: leadBucketFor(lead) }))`,
    context
  ), (item) => ({ ...item }));

  assert.deepEqual(result, [
    { id: 'new', bucket: 'new' },
    { id: 'active', bucket: 'active' },
    { id: 'done', bucket: 'done' },
    { id: 'mixed', bucket: 'active' }
  ]);
});

test('lead cards show the current campaign message and delivery phase', () => {
  const context = loadClientContext();
  vm.runInContext(`
    state.campaigns = [{ campaignId: 'campaign-1', name: 'Outreach' }];
    state.leads = [{ id: 'lead-1', email: 'alex@example.com', firstName: 'Alex' }];
    state.enrollments = [{
      enrollmentId: 'e-1',
      leadId: 'lead-1',
      campaignId: 'campaign-1',
      status: 'sending',
      currentStep: 2,
      lastActivity: 'Sending step 2 through Gmail',
      createdAt: '2026-07-10T10:00:00.000Z'
    }];
  `, context);

  const html = vm.runInContext(`renderLeadCard(state.leads[0], 'active')`, context);

  assert.match(html, /Message 2/);
  assert.match(html, /Sending step 2 through Gmail/);
});

test('Leads tab renders three independently scrollable lead boxes', () => {
  const script = clientScript();
  const styles = stylesSource();

  assert.match(script, /renderLeadBox\('new',\s*'New'/);
  assert.match(script, /renderLeadBox\('active',\s*'Active'/);
  assert.match(script, /renderLeadBox\('done',\s*'Done'/);
  assert.match(script, /data-lead-box-scroll/);
  assert.match(script, /data-scroll-lead-box/);
  assert.match(script, /\+\$\{escapeHtml\(hiddenCount\)\} more/);
  assert.match(script, /Not used in a campaign yet/);
  assert.match(script, /\+\$\{escapeHtml\(historyCount - 1\)\} campaigns/);
  assert.match(styles, /\.lead-box-list[\s\S]*?overflow-y:\s*auto/);
  assert.match(styles, /scroll-snap-type:\s*y mandatory/);
  assert.match(styles, /\.lead-card[\s\S]*?scroll-snap-align:\s*start/);
});

test('each lead box has scoped select, campaign, assign, and delete controls', () => {
  const script = clientScript();

  assert.match(script, /data-select-all-lead-bucket/);
  assert.match(script, /data-lead-campaign-select/);
  assert.match(script, /data-assign-lead-bucket/);
  assert.match(script, /data-delete-lead-bucket/);
  assert.match(script, /function selectedLeadIds\(bucket\)/);
  assert.match(script, /leadBox\.querySelectorAll\('\[data-lead-checkbox\]:checked'\)/);
  assert.match(script, /function updateLeadBoxSelectionState\(leadBox\)/);
  assert.doesNotMatch(script, /id="select-all-leads"/);
  assert.doesNotMatch(script, /data-lead-checkbox[^>]*disabled/);
});

test('campaign toolbar wraps instead of forcing one overflowing row', () => {
  const styles = stylesSource();
  const toolbarRule = styles.match(/\.campaign-toolbar\s*\{[\s\S]*?\}/)?.[0] || '';

  assert.match(toolbarRule, /flex-wrap:\s*wrap/);
  assert.doesNotMatch(toolbarRule, /repeat\(4,\s*auto\)/);
});

test('owner-only customer manager supports invite revoke restore and link sharing', () => {
  const index = indexSource();
  const script = clientScript();

  assert.match(index, /id="admin-nav"[^>]*hidden/);
  assert.match(index, /id="tab-admin"/);
  assert.match(script, /state\.isAdmin/);
  assert.match(script, /\.inviteCustomer\(/);
  assert.match(script, /\.updateCustomerAccess\(/);
  assert.match(script, /data-customer-access="revoked:/);
  assert.match(script, /data-customer-access="active:/);
  assert.match(script, /data-copy-customer-link=/);
  assert.match(script, /copyCustomerAppLink/);
  assert.match(script, /will not send an invitation email/);
  assert.doesNotMatch(script, /resendCustomerInvitation/);
});

test('client script parses after dialog wiring changes', () => {
  new vm.Script(clientScript());
});
