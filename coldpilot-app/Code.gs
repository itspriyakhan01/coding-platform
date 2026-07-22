const SPREADSHEET_ID = '1pVljEDN-Vccx63xhjSWhhyIomAKmNbgYRvlS99L8lgg';
const OUTREACH_TRIGGER_MINUTES = 1;
const REPLY_SYNC_MINUTES = 1;
const REPLY_SEARCH_OVERLAP_MINUTES = 2;
const SEND_CLAIM_STALE_MINUTES = 10;
const PENDING_UNSUBSCRIBE_PREFIX = 'pendingUnsubscribe:';
const ADMIN_EMAIL_PROPERTY = 'coldPilotAdminEmail';
const TENANT_PROPERTY_PREFIX = 'coldPilotTenant:';
const UNSUBSCRIBE_SECRET_PROPERTY = 'coldPilotUnsubscribeSecret';
const DASHBOARD_URL_PROPERTY = 'coldPilotDashboardUrl';
const UNSUBSCRIBE_URL_PROPERTY = 'coldPilotUnsubscribeUrl';
const DEFAULT_DASHBOARD_URL = 'https://script.google.com/macros/s/AKfycbxFBXOwZmK_v-TMyCHdPtKOLtouoZAMdV22X8FwPX8dbsYVLutWetN_WIUaP1CMijGjag/exec';
const DEFAULT_UNSUBSCRIBE_URL = 'https://script.google.com/macros/s/AKfycbz6YCs0V4KLNETtRvkx53rAwrtHmAXTQoVljoOQW-zV5eSdZ8_vDKh6OXOPzmm63-qgTg/exec';
const PUBLIC_UNSUBSCRIBE_ONLY = false;
const LOCK_WAIT_SLICE_MS = 10000;
const LOCK_WAIT_ATTEMPTS = 9;
let ACTIVE_TENANT_CONTEXT = null;

const TABLES = {
  leads: {
    name: 'Leads',
    headers: ['id', 'email', 'firstName', 'company', 'intro', 'status', 'currentStep', 'sender', 'lastActivity', 'lastSentAt', 'nextSendAt', 'completedAt', 'threadId', 'campaignId', 'sendClaimId', 'sendClaimedAt', 'attributes']
  },
  campaigns: {
    name: 'Campaigns',
    headers: ['campaignId', 'name', 'status', 'createdAt', 'automationStatus', 'stopOnReply']
  },
  sequenceSteps: {
    name: 'SequenceSteps',
    headers: ['campaignId', 'step', 'delayDays', 'subject', 'body', 'delayUnit', 'messageMode', 'htmlBody', 'scheduledAt', 'threadMode']
  },
  campaignEnrollments: {
    name: 'CampaignEnrollments',
    headers: ['enrollmentId', 'leadId', 'campaignId', 'status', 'currentStep', 'lastActivity', 'lastSentAt', 'nextSendAt', 'completedAt', 'threadId', 'sendClaimId', 'sendClaimedAt', 'createdAt']
  },
  replies: {
    name: 'Replies',
    headers: ['id', 'leadId', 'enrollmentId', 'campaignId', 'from', 'subject', 'snippet', 'receivedAt', 'threadId']
  },
  sentEmails: {
    name: 'SentEmails',
    headers: ['id', 'leadId', 'enrollmentId', 'campaignId', 'sender', 'recipient', 'step', 'subject', 'sentAt', 'threadId']
  },
  settings: {
    name: 'Settings',
    headers: ['key', 'value']
  },
  suppressionList: {
    name: 'SuppressionList',
    headers: ['email', 'reason', 'createdAt']
  }
};

function doGet(e) {
  if (e && e.parameter && e.parameter.unsubscribe) {
    return renderUnsubscribeConfirmationPage_(e.parameter.unsubscribe);
  }

  try {
    const tenant = assertCustomerAccess_();
    assertMatchingCustomerLink_(e, tenant);
    return HtmlService.createTemplateFromFile('Index')
      .evaluate()
      .setTitle('ColdPilot');
  } catch (error) {
    return renderAccessDeniedPage_(error);
  }
}

function doPost(e) {
  const token = e && e.parameter ? e.parameter.unsubscribe : '';
  return renderUnsubscribePage_(confirmUnsubscribe(token));
}

function confirmUnsubscribe(value) {
  const token = String(value || '').trim();
  const target = resolveUnsubscribeTarget_(token);
  if (!target) return unsubscribeNotFoundResult_();

  markPendingUnsubscribe_(target);
  const result = withTenantContext_(target.tenant, () => handleUnsubscribe_(target.leadId));
  clearPendingUnsubscribe_(target);
  return result;
}

function include_(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

function getCustomerAdminData() {
  assertOwnerAccess_();
  return getCustomerAdminData_();
}

function inviteCustomer(email) {
  const ownerTenant = assertOwnerAccess_();
  const customerEmail = normalizeEmail_(email);
  if (!isValidRecipientEmail_(customerEmail)) throw new Error('Enter a valid Google account email.');
  if (customerEmail === ownerTenant.email) throw new Error('The owner account already has access.');

  return withScriptLock_(() => {
    if (!rememberDashboardUrl_()) {
      throw new Error('Open the production ColdPilot dashboard before inviting customers.');
    }
    if (!getGlobalUnsubscribeUrl_()) {
      throw new Error('Set the public unsubscribe deployment URL in Settings before inviting customers.');
    }
    let tenant = getTenantByEmail_(customerEmail);
    if (!tenant) {
      const ownerSettings = objectFromSettings_(readObjects_('Settings'));
      const unsubscribeUrl = getGlobalUnsubscribeUrl_()
        || normalizeWebAppBaseUrl_(ownerSettings.unsubscribeBaseUrl);
      const spreadsheet = SpreadsheetApp.create(`ColdPilot - ${customerEmail}`);
      const now = new Date().toISOString();
      tenant = {
        tenantId: Utilities.getUuid(),
        email: customerEmail,
        status: 'active',
        spreadsheetId: spreadsheet.getId(),
        createdAt: now,
        updatedAt: now,
        revokedAt: '',
        role: 'customer'
      };

      try {
        spreadsheet.addEditor(customerEmail);
        withTenantContext_(tenant, () => {
          resetDatabase_();
          if (unsubscribeUrl) {
            setSetting_('unsubscribeBaseUrl', unsubscribeUrl);
          }
        });
        saveTenant_(tenant);
      } catch (error) {
        throw new Error(`Customer workspace could not be created: ${error.message || error}`);
      }
    } else {
      SpreadsheetApp.openById(tenant.spreadsheetId).addEditor(customerEmail);
      tenant.status = 'active';
      tenant.revokedAt = '';
      tenant.updatedAt = new Date().toISOString();
      saveTenant_(tenant);
    }

    return {
      ok: true,
      customerLink: getCustomerAccessUrl_(tenant),
      admin: getCustomerAdminData_()
    };
  });
}

function updateCustomerAccess(email, status) {
  assertOwnerAccess_();
  const customerEmail = normalizeEmail_(email);
  const requestedStatus = status === 'active' ? 'active' : 'revoked';
  if (customerEmail === getAdminEmail_()) throw new Error('The owner account cannot be revoked.');

  return withScriptLock_(() => {
    const tenant = getTenantByEmail_(customerEmail);
    if (!tenant) throw new Error('Customer not found.');
    const spreadsheet = SpreadsheetApp.openById(tenant.spreadsheetId);
    let sharingWarning = '';

    try {
      if (requestedStatus === 'active') {
        spreadsheet.addEditor(customerEmail);
      } else {
        spreadsheet.removeEditor(customerEmail);
      }
    } catch (error) {
      sharingWarning = error && error.message ? error.message : String(error);
      if (requestedStatus === 'active') {
        throw new Error(`Access could not be restored: ${sharingWarning}`);
      }
    }

    tenant.status = requestedStatus;
    tenant.revokedAt = requestedStatus === 'revoked' ? new Date().toISOString() : '';
    tenant.updatedAt = new Date().toISOString();
    saveTenant_(tenant);
    return {
      ok: true,
      status: requestedStatus,
      sharingWarning: sharingWarning,
      admin: getCustomerAdminData_()
    };
  });
}

function getCustomerAdminData_() {
  const owner = ensureOwnerTenant_();
  const appUrl = rememberDashboardUrl_();
  const unsubscribeUrl = getGlobalUnsubscribeUrl_();
  const customers = listTenants_()
    .filter((tenant) => tenant.email !== owner.email)
    .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')))
    .map((tenant) => ({
      tenantId: tenant.tenantId,
      email: tenant.email,
      status: tenant.status,
      createdAt: tenant.createdAt || '',
      updatedAt: tenant.updatedAt || '',
      revokedAt: tenant.revokedAt || '',
      spreadsheetId: tenant.spreadsheetId,
      accessUrl: getCustomerAccessUrl_(tenant, appUrl)
    }));
  return {
    appUrl: appUrl,
    unsubscribeUrl: unsubscribeUrl,
    unsubscribeReady: Boolean(unsubscribeUrl),
    ownerEmail: owner.email,
    customers: customers,
    activeCount: customers.filter((tenant) => tenant.status === 'active').length,
    revokedCount: customers.filter((tenant) => tenant.status === 'revoked').length
  };
}

function getCustomerAccessUrl_(tenant, dashboardUrl) {
  const appUrl = normalizeWebAppBaseUrl_(dashboardUrl || rememberDashboardUrl_());
  const tenantId = String(tenant && tenant.tenantId || '').trim();
  if (!appUrl || !tenantId) return '';
  return `${appUrl}?customer=${encodeURIComponent(tenantId)}`;
}

function assertMatchingCustomerLink_(event, tenant) {
  const requestedTenantId = String(event && event.parameter && event.parameter.customer || '').trim();
  if (!requestedTenantId || tenant.role === 'owner') return;
  if (requestedTenantId !== String(tenant.tenantId || '')) {
    throw new Error('Access denied. This customer link belongs to a different ColdPilot workspace.');
  }
}

function rememberDashboardUrl_() {
  const properties = PropertiesService.getScriptProperties();
  const storedUrl = normalizeWebAppBaseUrl_(properties.getProperties()[DASHBOARD_URL_PROPERTY]);
  if (storedUrl) return storedUrl;
  if (DEFAULT_DASHBOARD_URL) {
    properties.setProperty(DASHBOARD_URL_PROPERTY, DEFAULT_DASHBOARD_URL);
    return DEFAULT_DASHBOARD_URL;
  }
  const currentUrl = getPublishedWebAppUrl_();
  if (/\/exec(?:$|\?)/.test(String(currentUrl || ''))) {
    properties.setProperty(DASHBOARD_URL_PROPERTY, currentUrl);
    return currentUrl;
  }
  return String(properties.getProperties()[DASHBOARD_URL_PROPERTY] || currentUrl || '');
}

function setupDatabase() {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  resetDatabase_();
  return getBootstrapData();
  });
}

function resetDatabase_() {
  const ss = getSpreadsheet_();

  Object.keys(TABLES).forEach((key) => {
    const table = TABLES[key];
    const sheet = ss.getSheetByName(table.name) || ss.insertSheet(table.name);
    sheet.clear();
    sheet.getRange(1, 1, 1, table.headers.length).setValues([table.headers]);
    sheet.setFrozenRows(1);
  });

  appendObjects_('SequenceSteps', [
    {
      campaignId: 'default',
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      scheduledAt: '',
      threadMode: 'new',
      subject: 'quick idea for {{company}}',
      body: 'Hi {{firstName}},\n\n{{intro}}. I had a quick idea that may help your team book cleaner outbound tests.\n\nOpen to a short note?'
    },
    {
      campaignId: 'default',
      step: 2,
      delayDays: 3,
      delayUnit: 'days',
      scheduledAt: '',
      threadMode: 'followup',
      subject: 'worth a look?',
      body: 'Hi {{firstName}},\n\nBumping this in case it got buried. Happy to send the two-minute version.'
    },
    {
      campaignId: 'default',
      step: 3,
      delayDays: 7,
      delayUnit: 'days',
      scheduledAt: '',
      threadMode: 'followup',
      subject: 'closing the loop',
      body: 'Hi {{firstName}},\n\nLast note from me. If this is not useful right now, I will close the loop here.'
    }
  ]);

  appendObjects_('Campaigns', [{
    campaignId: 'default',
    name: 'Default Campaign',
    status: 'active',
    createdAt: new Date().toISOString(),
    automationStatus: 'manual',
    stopOnReply: true
  }]);

  appendObjects_('Settings', [
    { key: 'autoSendEnabled', value: 'false' },
    { key: 'outreachTriggerMinutes', value: '' },
    { key: 'includeUnsubscribeFooter', value: 'true' },
    { key: 'unsubscribeBaseUrl', value: '' },
    { key: 'physicalAddress', value: '' },
    { key: 'lastHeartbeatAt', value: '' },
    { key: 'lastHeartbeatError', value: '' },
    { key: 'lastReplySyncAttemptAt', value: '' },
    { key: 'lastReplySyncAt', value: '' },
    { key: 'lastReplySyncError', value: '' }
  ]);

}

function getBootstrapData() {
  const tenant = assertCustomerAccess_();
  ensureDatabase_();
  const campaigns = readObjects_('Campaigns').map((campaign) => ({
    ...campaign,
    automationStatus: normalizeCampaignAutomation_(campaign.automationStatus),
    stopOnReply: normalizeStopOnReply_(campaign.stopOnReply)
  }));
  let automationEngineError = '';
  try {
    ensureAutomationEngineInstalled_(campaigns);
  } catch (error) {
    automationEngineError = error && error.message ? error.message : String(error);
  }
  const triggerStatus = getTriggerStatus_();
  triggerStatus.error = automationEngineError;
  const settings = objectFromSettings_(readObjects_('Settings'));
  settings.physicalAddress = normalizePhysicalAddress_(settings.physicalAddress);
  const isAdmin = tenant.email === getAdminEmail_();
  return {
    currentUser: getCurrentUserEmail_(),
    isAdmin: isAdmin,
    customerAdmin: isAdmin ? getCustomerAdminData_() : null,
    workspace: {
      tenantId: tenant.tenantId,
      spreadsheetId: tenant.spreadsheetId,
      status: tenant.status
    },
    campaigns: campaigns,
    leads: readObjects_('Leads').map((lead) => ({
      ...lead,
      campaignId: lead.campaignId || 'default',
      attributes: parseLeadAttributes_(lead.attributes)
    })),
    enrollments: readObjects_('CampaignEnrollments').map((enrollment) => ({
      ...enrollment,
      currentStep: Number(enrollment.currentStep || 1)
    })),
    sequence: readObjects_('SequenceSteps').map((step) => ({
      ...step,
      campaignId: step.campaignId || 'default',
      messageMode: step.messageMode || 'plain',
      htmlBody: step.htmlBody || '',
      scheduledAt: normalizeScheduledAt_(step.scheduledAt),
      threadMode: normalizeThreadMode_(step.threadMode, step.step),
      step: Number(step.step),
      delayDays: Number(step.delayDays)
    })),
    replies: readObjects_('Replies'),
    sentEmails: readObjects_('SentEmails'),
    settings: settings,
    stats: getStats_(),
    campaignStats: getCampaignStats_(),
    triggerStatus: triggerStatus
  };
}

function importLeads(leads, fallbackCampaignId) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const campaigns = readObjects_('Campaigns');
  const sequence = readObjects_('SequenceSteps');
  const suppressionByEmail = suppressionMap_();
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const rows = leads
    .filter((lead) => lead.email)
    .map((lead, index) => {
      const fallback = fallbackCampaignId ? fallbackCampaignId : 'unassigned';
      const campaignId = resolveCampaignId_(lead.campaignId || lead.campaign, campaigns, fallback);
      const email = String(lead.email).trim().toLowerCase();
      const suppressionReason = suppressionByEmail[email] || '';
      const suppressedStatus = suppressedStatusFor_(suppressionReason);
      return {
        campaignId: campaignId,
        id: Utilities.getUuid(),
        email: email,
        firstName: lead.firstName || '',
        company: lead.company || '',
        intro: lead.intro || '',
        attributes: serializeLeadAttributes_(lead.attributes),
        status: suppressedStatus || 'ready',
        currentStep: 1,
        sender: '',
        lastActivity: suppressedStatus
          ? `Imported - ${suppressedStatus}`
          : campaignId === 'unassigned' ? 'Imported - choose campaign' : 'Imported',
        lastSentAt: '',
        nextSendAt: suppressedStatus ? '' : getInitialSendAtForCampaign_(campaignId, sequence, nowDate),
        completedAt: suppressedStatus ? now : '',
        threadId: ''
      };
    });

  if (rows.length) appendObjects_('Leads', rows);
  return getBootstrapData();
  });
}

function saveSequence(sequence) {
  assertCustomerAccess_();
  return saveCampaignSequence('default', 'Default Campaign', sequence);
}

function saveCampaignSequence(campaignId, campaignName, sequence, automationStatus, stopOnReply) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const requestedCampaignId = String(campaignId || 'default');
  const existingCampaign = readObjects_('Campaigns')
    .find((item) => String(item.campaignId) === requestedCampaignId);
  if (!existingCampaign) throw new Error('Campaign no longer exists. Refresh and choose a campaign again.');
  const campaign = upsertCampaign_(requestedCampaignId, campaignName || existingCampaign.name || 'Default Campaign', automationStatus, stopOnReply);
  const targetCampaignId = campaign.campaignId;
  const existingSteps = readObjects_('SequenceSteps')
    .filter((step) => String(step.campaignId || 'default') !== targetCampaignId);
  const nextSteps = dedupeSequenceSteps_(sequence.map((step) => ({
    campaignId: targetCampaignId,
    step: Number(step.step),
    delayDays: Number(step.delayDays),
    subject: step.subject || '',
    body: step.body || '',
    delayUnit: step.delayUnit || 'days',
    messageMode: step.messageMode || 'plain',
    htmlBody: step.htmlBody || '',
    scheduledAt: normalizeScheduledAt_(step.scheduledAt),
    threadMode: normalizeThreadMode_(step.threadMode, step.step)
  })));

  writeObjects_('SequenceSteps', dedupeSequenceSteps_(existingSteps.concat(nextSteps)));
  const rescheduled = rescheduleReadyStepOneLeads_(targetCampaignId, getInitialSendAtForCampaign_(targetCampaignId, nextSteps, new Date()));
  ensureAutomationEngineForCampaign_(campaign);
  const response = {
    ok: true,
    selectedCampaignId: targetCampaignId,
    campaign: campaign,
    sequence: nextSteps,
    updatedLeads: rescheduled.updatedLeads,
    updatedEnrollments: rescheduled.updatedEnrollments
  };

  if (normalizeCampaignAutomation_(campaign.automationStatus) === 'automatic') {
    response.triggerStatus = getTriggerStatus_();
    response.settings = objectFromSettings_(readObjects_('Settings'));
  }

  return response;
  });
}

function createCampaign(name) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const campaign = upsertCampaign_('', name || 'New Campaign');
  const allSteps = readObjects_('SequenceSteps');
  const blankSteps = [1].map((step) => ({
    campaignId: campaign.campaignId,
    step: step,
    delayDays: 0,
    subject: '',
    body: '',
    delayUnit: 'days',
    messageMode: 'plain',
    htmlBody: '',
    scheduledAt: '',
    threadMode: 'new'
  }));

  writeObjects_('SequenceSteps', allSteps.concat(blankSteps));
  return withSelectedCampaign_(getBootstrapData(), campaign.campaignId);
  });
}

function deleteCampaign(campaignId) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const targetCampaignId = String(campaignId || '').trim();
  if (!targetCampaignId) throw new Error('Choose a campaign to delete.');
  if (targetCampaignId === 'default') throw new Error('Default Campaign cannot be deleted.');

  const campaigns = readObjects_('Campaigns');
  const campaign = campaigns.find((item) => String(item.campaignId) === targetCampaignId);
  if (!campaign) throw new Error('Campaign not found.');

  const remainingCampaigns = campaigns.filter((item) => String(item.campaignId) !== targetCampaignId);
  const remainingSteps = readObjects_('SequenceSteps')
    .filter((step) => String(step.campaignId || 'default') !== targetCampaignId);
  const now = new Date().toISOString();
  const enrollmentRows = readObjects_('CampaignEnrollments');
  const enrollments = enrollmentRows.map((enrollment) => {
    if (String(enrollment.campaignId || 'default') !== targetCampaignId) return enrollment;
    if (isActiveEnrollmentStatus_(enrollment.status)) {
      return {
        ...enrollment,
        status: 'paused',
        nextSendAt: '',
        lastActivity: 'Campaign deleted - paused'
      };
    }
    return { ...enrollment, lastActivity: 'Campaign deleted' };
  });
  const leads = readObjects_('Leads').map((lead) => {
    if (enrollmentRows.length) return lead;
    if (String(lead.campaignId || 'default') !== targetCampaignId) return lead;

    const nextLead = {
      ...lead,
      campaignId: 'unassigned'
    };

    if (nextLead.status === 'ready') {
      nextLead.currentStep = 1;
      nextLead.nextSendAt = now;
      nextLead.lastActivity = 'Campaign deleted - choose campaign';
      return nextLead;
    }

    if (['sent', 'waiting'].includes(nextLead.status)) {
      nextLead.status = 'paused';
      nextLead.nextSendAt = '';
      nextLead.lastActivity = 'Campaign deleted - paused';
      return nextLead;
    }

    nextLead.lastActivity = 'Campaign deleted';
    return nextLead;
  });

  writeObjects_('Campaigns', remainingCampaigns);
  writeObjects_('SequenceSteps', remainingSteps);
  if (enrollmentRows.length) {
    writeObjects_('CampaignEnrollments', enrollments);
  } else {
    writeObjects_('Leads', leads);
  }

  const selectedCampaignId = remainingCampaigns.length ? remainingCampaigns[0].campaignId : 'default';
  return withSelectedCampaign_(getBootstrapData(), selectedCampaignId);
  });
}

function deleteLead(leadId) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const targetLeadId = String(leadId || '').trim();
  if (!targetLeadId) throw new Error('Choose a lead to delete.');

  const leads = readObjects_('Leads');
  const nextLeads = leads.filter((lead) => String(lead.id) !== targetLeadId);
  if (nextLeads.length === leads.length) throw new Error('Lead not found.');

  const enrollments = readObjects_('CampaignEnrollments');
  const nextEnrollments = enrollments.filter((enrollment) => String(enrollment.leadId) !== targetLeadId);

  writeObjects_('Leads', nextLeads);
  if (nextEnrollments.length !== enrollments.length) writeObjects_('CampaignEnrollments', nextEnrollments);
  return { ok: true, deletedLeadIds: [targetLeadId] };
  });
}

function deleteLeads(leadIds) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const selectedIds = new Set((leadIds || []).map(String).filter(Boolean));
  if (!selectedIds.size) throw new Error('Select at least one lead to delete.');

  const leads = readObjects_('Leads');
  const deletedLeadIds = leads
    .filter((lead) => selectedIds.has(String(lead.id)))
    .map((lead) => String(lead.id));
  const nextLeads = leads.filter((lead) => !selectedIds.has(String(lead.id)));
  if (nextLeads.length === leads.length) throw new Error('No selected leads were found.');

  const enrollments = readObjects_('CampaignEnrollments');
  const nextEnrollments = enrollments.filter((enrollment) => !selectedIds.has(String(enrollment.leadId)));

  writeObjects_('Leads', nextLeads);
  if (nextEnrollments.length !== enrollments.length) writeObjects_('CampaignEnrollments', nextEnrollments);
  return { ok: true, deletedLeadIds: deletedLeadIds };
  });
}

function assignCampaignToLeads(leadIds, campaignId) {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const campaigns = readObjects_('Campaigns');
  const targetCampaignId = String(campaignId || '').trim();
  const campaign = campaigns.find((item) => String(item.campaignId) === targetCampaignId);
  if (!campaign) throw new Error('Choose a valid campaign before assigning leads.');
  const selectedIds = new Set((leadIds || []).map(String).filter(Boolean));
  const sequence = readObjects_('SequenceSteps');
  const enrollments = readObjects_('CampaignEnrollments');
  const suppressionByEmail = suppressionMap_();
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const nextSendAt = getInitialSendAtForCampaign_(targetCampaignId, sequence, nowDate);
  const createdEnrollments = [];
  const skippedLeadIds = [];

  readObjects_('Leads').forEach((lead) => {
    const leadId = String(lead.id || '');
    if (!selectedIds.has(leadId)) return;
    const email = String(lead.email || '').trim().toLowerCase();
    const isSuppressed = Boolean(suppressionByEmail[email]) || ['unsubscribed', 'bounced'].includes(String(lead.status || ''));
    const hasActiveEnrollment = enrollments.some((enrollment) =>
      String(enrollment.leadId) === leadId
      && String(enrollment.campaignId) === String(targetCampaignId)
      && isActiveEnrollmentStatus_(enrollment.status)
    );

    if (isSuppressed || hasActiveEnrollment) {
      skippedLeadIds.push(leadId);
      return;
    }

    createdEnrollments.push(newEnrollment_(
      leadId,
      targetCampaignId,
      nextSendAt,
      now,
      campaign.name || targetCampaignId
    ));
  });

  if (createdEnrollments.length) appendObjects_('CampaignEnrollments', createdEnrollments);
  ensureAutomationEngineInstalled_([campaign]);
  return {
    ok: true,
    campaignId: targetCampaignId,
    createdEnrollments: createdEnrollments,
    skippedLeadIds: skippedLeadIds
  };
  });
}

function saveSettings(settings) {
  const tenant = assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  const nextSettings = { ...(settings || {}) };
  if (Object.prototype.hasOwnProperty.call(nextSettings, 'physicalAddress')) {
    nextSettings.physicalAddress = normalizePhysicalAddress_(nextSettings.physicalAddress);
  }
  if (tenant.email === getAdminEmail_() && Object.prototype.hasOwnProperty.call(nextSettings, 'unsubscribeBaseUrl')) {
    const unsubscribeUrl = normalizeWebAppBaseUrl_(nextSettings.unsubscribeBaseUrl);
    if (unsubscribeUrl) {
      if (isDashboardWebAppUrl_(unsubscribeUrl)) {
        throw new Error('The unsubscribe URL must use the public unsubscribe deployment, not the private dashboard URL.');
      }
      PropertiesService.getScriptProperties().setProperty(UNSUBSCRIBE_URL_PROPERTY, unsubscribeUrl);
      nextSettings.unsubscribeBaseUrl = unsubscribeUrl;
    }
  } else if (Object.prototype.hasOwnProperty.call(nextSettings, 'unsubscribeBaseUrl')) {
    nextSettings.unsubscribeBaseUrl = getGlobalUnsubscribeUrl_() || String(
      objectFromSettings_(readObjects_('Settings')).unsubscribeBaseUrl || ''
    );
  }
  Object.keys(nextSettings).forEach((key) => setSetting_(key, nextSettings[key]));
  return { ok: true, settings: nextSettings };
  });
}

function handleUnsubscribe_(leadId) {
  return withScriptLock_(() => {
  ensureDatabase_();
  const targetLeadId = String(leadId || '').trim();
  const leads = readObjects_('Leads');
  const targetLead = leads.find((lead) => String(lead.id) === targetLeadId);
  if (!targetLead) {
    return {
      ok: false,
      title: 'Unsubscribe link not found',
      message: 'We could not find this outreach record. You can still reply unsubscribe to stop future notes.'
    };
  }

  const email = String(targetLead.email || '').trim().toLowerCase();
  const now = new Date().toISOString();
  const matchingLeadIds = new Set(leads
    .filter((lead) => String(lead.email || '').trim().toLowerCase() === email)
    .map((lead) => String(lead.id)));
  const enrollments = readObjects_('CampaignEnrollments');
  let changedCount = 0;
  const stateRows = enrollments.length ? enrollments : leads;
  stateRows.forEach((stateRow) => {
    const matches = enrollments.length
      ? matchingLeadIds.has(String(stateRow.leadId))
      : String(stateRow.email || '').trim().toLowerCase() === email;
    if (!matches) return;
    stateRow.status = 'unsubscribed';
    stateRow.nextSendAt = '';
    stateRow.completedAt = now;
    stateRow.lastActivity = 'Unsubscribed';
    changedCount += 1;
  });

  writeObjects_(enrollments.length ? 'CampaignEnrollments' : 'Leads', stateRows);
  addSuppression_(email, 'unsubscribed', now);

  return {
    ok: true,
    title: 'You are unsubscribed',
    message: 'You will not receive more campaign emails from this sender.',
    email: email,
    count: changedCount
  };
  });
}

function sendDueBatch(limit, options) {
  assertCustomerAccess_();
  return sendDueBatch_(limit, options);
}

function sendDueBatch_(limit, options) {
  const claims = claimDueSends_(limit, options);
  const summary = {
    claimed: claims.length,
    sent: 0,
    skipped: 0,
    failed: 0,
    paused: 0,
    errors: []
  };

  claims.forEach((claim) => {
    try {
      const blockReason = claimedSendBlockReason_(claim);
      if (blockReason) {
        finalizeSkippedClaimedSend_(claim, blockReason);
        summary.skipped += 1;
        summary.errors.push(blockReason);
        return;
      }
      const thread = sendCampaignMessage_(claim.deliveryLead || claim.lead, claim.step, claim.subject, claim.body, claim.htmlBody, claim.sentEmails);
      if (!thread && claim.wasWaiting) {
        const message = 'Skipped follow-up: Gmail thread not found';
        finalizeSkippedClaimedSend_(claim, message);
        summary.skipped += 1;
        summary.errors.push(message);
        return;
      }
      if (finalizeClaimedSend_(claim, thread)) summary.sent += 1;
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (error && error.deliveryAmbiguous) {
        pauseAmbiguousClaimedSend_(claim, error);
        summary.paused += 1;
      } else {
        restoreClaimedSend_(claim, error);
        summary.failed += 1;
      }
      summary.errors.push(message);
    }
  });
  if (options && options.skipBootstrap) return { sendSummary: summary };

  const data = getBootstrapData();
  data.sendSummary = summary;
  return data;
}

function syncReplies(options) {
  assertCustomerAccess_();
  return syncReplies_(options);
}

function syncReplies_(options) {
  const snapshot = createReplySyncSnapshot_();
  const results = scanRecentReplies_(snapshot);
  mergeReplySyncResults_(results);
  if (options && options.skipBootstrap) return { ok: true };
  return getBootstrapData();
}

function claimDueSends_(limit, options) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const userEmail = getCurrentUserEmail_();
    const settings = objectFromSettings_(readObjects_('Settings') || []);
    const leads = readObjects_('Leads');
    const enrollments = readObjects_('CampaignEnrollments');
    const campaigns = readObjects_('Campaigns');
    const sequence = readObjects_('SequenceSteps');
    const sentEmails = readObjects_('SentEmails');
    const sentEmailsByLeadId = sentEmailsByLeadId_(sentEmails);
    const sentEmailsByEnrollmentId = sentEmailsByEnrollmentId_(sentEmails);
    const leadById = new Map(leads.map((lead) => [String(lead.id), lead]));
    const enrollmentMode = enrollments.length > 0;
    const executionRows = enrollmentMode ? enrollments : leads;
    const suppression = new Set(readObjects_('SuppressionList').map((item) => String(item.email).toLowerCase()));
    const pendingUnsubscribeIds = pendingUnsubscribeIds_();
    const pendingUnsubscribeEmails = new Set(leads
      .filter((lead) => pendingUnsubscribeIds.has(String(lead.id)))
      .map((lead) => String(lead.email || '').trim().toLowerCase())
      .filter(Boolean));
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const claims = [];
    let changed = reconcileLoggedSendClaims_(executionRows, sentEmails, sequence);
    if (recoverStaleSendClaims_(executionRows, nowDate)) changed = true;

    executionRows.forEach((row) => {
      if (!['ready', 'waiting'].includes(String(row.status || ''))) return;
      const issue = sendTimeIssue_(row.nextSendAt);
      if (!issue || row.lastActivity === issue) return;
      row.lastActivity = issue;
      changed = true;
    });

    executionRows
      .filter((row) => ['ready', 'waiting'].includes(row.status))
      .filter((row) => {
        const lead = enrollmentMode ? leadById.get(String(row.leadId)) : row;
        return lead && !pendingUnsubscribeIds.has(String(lead.id));
      })
      .filter((row) => {
        const lead = enrollmentMode ? leadById.get(String(row.leadId)) : row;
        return lead && !pendingUnsubscribeEmails.has(String(lead.email || '').trim().toLowerCase());
      })
      .filter((row) => !sendTimeIssue_(row.nextSendAt))
      .filter((row) => isSendDue_(row.nextSendAt, nowDate))
      .filter((row) => {
        const lead = enrollmentMode ? leadById.get(String(row.leadId)) : row;
        return lead && !suppression.has(String(lead.email).toLowerCase());
      })
      .filter((row) => isCampaignSendable_(row.campaignId, campaigns, options))
      .forEach((row, index) => {
        const lead = enrollmentMode ? leadById.get(String(row.leadId)) : row;
        const sentStep = Number(row.currentStep || 1);
        const campaignId = row.campaignId || 'default';
        if (!isAssignedCampaign_(campaignId, campaigns)) {
          row.lastActivity = 'Skipped: choose campaign first';
          changed = true;
          return;
        }

        const campaignSteps = campaignStepsFor_(campaignId, sequence);
        const step = campaignSteps.find((item) => Number(item.step) === sentStep);
        if (!step) {
          row.lastActivity = `Not sent: campaign message ${sentStep} is missing`;
          changed = true;
          return;
        }

        const subject = renderTemplate_(step.subject, lead);
        const renderedBody = renderMessageBodies_(step, lead);
        const messageIssue = campaignMessageIssue_(step, subject, renderedBody.body, renderedBody.htmlBody, lead.email);
        if (messageIssue) {
          row.lastActivity = messageIssue;
          changed = true;
          return;
        }
        const messageBody = appendComplianceFooter_(lead, renderedBody.body, renderedBody.htmlBody, settings);
        const claimId = `${Utilities.getUuid()}-${index}-${nowDate.getTime()}`;
        const previous = {
          status: row.status,
          lastActivity: row.lastActivity,
          nextSendAt: row.nextSendAt,
          completedAt: row.completedAt,
          currentStep: row.currentStep
        };
        row.status = 'sending';
        row.sendClaimId = claimId;
        row.sendClaimedAt = now;
        row.lastActivity = `Sending step ${sentStep} through Gmail`;
        changed = true;

        const enrollmentSentEmails = enrollmentMode
          ? (sentEmailsByEnrollmentId[String(row.enrollmentId)] || []).concat(
              (sentEmailsByLeadId[String(lead.id)] || []).filter((email) =>
                !email.enrollmentId && String(email.campaignId || campaignId) === String(campaignId)
              )
            )
          : (sentEmailsByLeadId[String(lead.id)] || []);
        const deliveryLead = {
          ...lead,
          campaignId: campaignId,
          status: previous.status,
          currentStep: sentStep,
          nextSendAt: previous.nextSendAt || '',
          completedAt: previous.completedAt || '',
          threadId: row.threadId || ''
        };

        claims.push({
          claimId: claimId,
          lead: { ...lead },
          enrollment: enrollmentMode ? { ...row, status: previous.status } : null,
          deliveryLead: deliveryLead,
          previous: previous,
          step: { ...step },
          campaignSteps: campaignSteps.map((item) => ({ ...item })),
          sentEmails: enrollmentSentEmails.map((item) => ({ ...item })),
          subject: subject,
          body: messageBody.body,
          htmlBody: messageBody.htmlBody,
          sentStep: sentStep,
          campaignId: campaignId,
          scheduledFor: normalizeScheduledAt_(row.nextSendAt),
          stepSnapshot: campaignStepSnapshot_(step),
          automatedOnly: Boolean(options && options.automatedOnly),
          userEmail: userEmail,
          wasWaiting: previous.status === 'waiting',
          claimedAt: now
        });
      });

    if (changed) writeObjects_(enrollmentMode ? 'CampaignEnrollments' : 'Leads', executionRows);
    return claims;
  });
}

function finalizeClaimedSend_(claim, thread) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const tableName = claim.enrollment ? 'CampaignEnrollments' : 'Leads';
    const stateRows = readObjects_(tableName);
    const stateRow = claim.enrollment
      ? stateRows.find((item) => String(item.enrollmentId) === String(claim.enrollment.enrollmentId))
      : stateRows.find((item) => String(item.id) === String(claim.lead.id));
    if (!isMatchingSendClaim_(stateRow, claim)) return null;

    const sentAtDate = new Date();
    const sentAt = sentAtDate.toISOString();
    const threadId = thread && thread.getId ? thread.getId() : '';
    const effectiveSubject = thread && thread.getFirstMessageSubject
      ? thread.getFirstMessageSubject()
      : claim.subject;
    const nextStep = claim.campaignSteps.find((item) => Number(item.step) === Number(claim.sentStep) + 1);
    stateRow.status = nextStep ? 'waiting' : 'done';
    stateRow.sender = claim.userEmail;
    stateRow.lastActivity = `Sent step ${claim.sentStep}`;
    stateRow.lastSentAt = sentAt;
    stateRow.completedAt = nextStep ? '' : sentAt;
    stateRow.nextSendAt = nextStep ? getNextSendAt_(sentAtDate, nextStep) : '';
    stateRow.currentStep = nextStep ? Number(nextStep.step) : claim.sentStep;
    stateRow.threadId = threadId || stateRow.threadId || '';
    stateRow.sendClaimId = '';
    stateRow.sendClaimedAt = '';

    writeObjects_(tableName, stateRows);
    appendObjects_('SentEmails', [{
      id: Utilities.getUuid(),
      leadId: claim.lead.id,
      enrollmentId: claim.enrollment ? claim.enrollment.enrollmentId : '',
      campaignId: claim.enrollment ? claim.enrollment.campaignId : (claim.lead.campaignId || 'default'),
      sender: claim.userEmail,
      recipient: claim.lead.email,
      step: claim.sentStep,
      subject: effectiveSubject,
      sentAt: sentAt,
      threadId: stateRow.threadId || ''
    }]);
    return stateRow;
  });
}

function finalizeSkippedClaimedSend_(claim, message) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const tableName = claim.enrollment ? 'CampaignEnrollments' : 'Leads';
    const rows = readObjects_(tableName);
    const row = claimedStateRow_(rows, claim);
    if (!isMatchingSendClaim_(row, claim)) return null;
    row.status = claim.previous.status;
    row.nextSendAt = claim.previous.nextSendAt || '';
    row.completedAt = claim.previous.completedAt || '';
    row.currentStep = claim.previous.currentStep || claim.sentStep;
    row.lastActivity = message;
    row.sendClaimId = '';
    row.sendClaimedAt = '';
    writeObjects_(tableName, rows);
    return row;
  });
}

function restoreClaimedSend_(claim, error) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const tableName = claim.enrollment ? 'CampaignEnrollments' : 'Leads';
    const rows = readObjects_(tableName);
    const row = claimedStateRow_(rows, claim);
    if (!isMatchingSendClaim_(row, claim)) return null;
    row.status = claim.previous.status;
    row.nextSendAt = claim.previous.nextSendAt || '';
    row.completedAt = claim.previous.completedAt || '';
    row.currentStep = claim.previous.currentStep || claim.sentStep;
    row.lastActivity = `Send failed: ${error && error.message ? error.message : String(error)}`;
    row.sendClaimId = '';
    row.sendClaimedAt = '';
    writeObjects_(tableName, rows);
    return row;
  });
}

function pauseAmbiguousClaimedSend_(claim, error) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const tableName = claim.enrollment ? 'CampaignEnrollments' : 'Leads';
    const rows = readObjects_(tableName);
    const row = claimedStateRow_(rows, claim);
    if (!isMatchingSendClaim_(row, claim)) return null;
    const detail = error && error.message ? error.message : String(error || 'Delivery could not be verified');
    row.status = 'paused';
    row.nextSendAt = '';
    row.lastActivity = `Paused: ${detail}`;
    row.sendClaimId = '';
    row.sendClaimedAt = '';
    writeObjects_(tableName, rows);
    return row;
  });
}

function claimedSendBlockReason_(claim) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const leads = readObjects_('Leads');
    const lead = leads.find((item) => String(item.id) === String(claim.lead.id));
    if (!lead) return 'Skipped: lead no longer exists';
    const stateRows = claim.enrollment ? readObjects_('CampaignEnrollments') : leads;
    const stateRow = claimedStateRow_(stateRows, claim);

    const email = String(lead.email || claim.lead.email || '').trim().toLowerCase();
    const pendingIds = pendingUnsubscribeIds_();
    const pendingEmails = new Set(leads
      .filter((item) => pendingIds.has(String(item.id)))
      .map((item) => String(item.email || '').trim().toLowerCase())
      .filter(Boolean));
    const suppressedEmails = new Set(readObjects_('SuppressionList')
      .map((item) => String(item.email || '').trim().toLowerCase())
      .filter(Boolean));

    if (String(lead.status || '') === 'unsubscribed'
      || pendingIds.has(String(lead.id))
      || pendingEmails.has(email)
      || suppressedEmails.has(email)) {
      return 'Skipped: unsubscribe requested';
    }
    if (!isMatchingSendClaim_(stateRow, claim)) return 'Skipped: campaign enrollment changed before send';

    const recipient = String(lead.email || '').trim().toLowerCase();
    const claimedRecipient = String(claim.lead.email || '').trim().toLowerCase();
    if (!isValidRecipientEmail_(recipient) || recipient !== claimedRecipient) {
      return 'Skipped: recipient changed or is invalid';
    }

    const campaignId = String(claim.campaignId || (claim.enrollment && claim.enrollment.campaignId) || claim.lead.campaignId || 'default');
    if (String(stateRow.campaignId || claim.lead.campaignId || 'default') !== campaignId
      || Number(stateRow.currentStep || 1) !== Number(claim.sentStep || 1)) {
      return 'Skipped: campaign or message changed before send';
    }
    if (normalizeScheduledAt_(stateRow.nextSendAt) !== String(claim.scheduledFor || '')) {
      return 'Skipped: sending time changed before send';
    }

    const campaigns = readObjects_('Campaigns');
    if (!isCampaignSendable_(campaignId, campaigns, { automatedOnly: Boolean(claim.automatedOnly) })) {
      return 'Skipped: campaign is no longer enabled for this send';
    }

    const step = campaignStepsFor_(campaignId, readObjects_('SequenceSteps'))
      .find((item) => Number(item.step) === Number(claim.sentStep));
    if (!step || campaignStepSnapshot_(step) !== String(claim.stepSnapshot || '')) {
      return 'Skipped: campaign message changed before send';
    }

    const settings = objectFromSettings_(readObjects_('Settings'));
    const subject = renderTemplate_(step.subject, lead);
    const renderedBody = renderMessageBodies_(step, lead);
    const issue = campaignMessageIssue_(step, subject, renderedBody.body, renderedBody.htmlBody, lead.email);
    if (issue) return issue.replace(/^Not sent:/, 'Skipped:');
    const currentMessage = appendComplianceFooter_(lead, renderedBody.body, renderedBody.htmlBody, settings);
    if (subject !== claim.subject || currentMessage.body !== claim.body || currentMessage.htmlBody !== claim.htmlBody) {
      return 'Skipped: recipient data or message settings changed before send';
    }
    return '';
  });
}

function isMatchingSendClaim_(lead, claim) {
  if (!lead) return false;
  return String(lead.status || '') === 'sending' && String(lead.sendClaimId || '') === String(claim.claimId || '');
}

function claimedStateRow_(rows, claim) {
  if (claim.enrollment) {
    return (rows || []).find((item) => String(item.enrollmentId) === String(claim.enrollment.enrollmentId));
  }
  return (rows || []).find((item) => String(item.id) === String(claim.lead.id));
}

function createReplySyncSnapshot_() {
  return withScriptLock_(() => {
    ensureDatabase_();
    const settings = objectFromSettings_(readObjects_('Settings') || []);
    return {
      leads: readObjects_('Leads').map((lead) => ({ ...lead })),
      enrollments: readObjects_('CampaignEnrollments').map((enrollment) => ({ ...enrollment })),
      replies: readObjects_('Replies').map((reply) => ({ ...reply })),
      sentEmails: readObjects_('SentEmails').map((email) => ({ ...email })),
      gmailSearchQuery: recentGmailSearchQuery_(settings.lastReplySyncAt)
    };
  });
}

function scanRecentReplies_(snapshot) {
  if (isAdvancedGmailAvailable_()) return scanRecentRepliesWithGmailApi_(snapshot);
  return scanRecentRepliesWithGmailApp_(snapshot);
}

function scanRecentRepliesWithGmailApi_(snapshot) {
  const gmailSearchQuery = snapshot.gmailSearchQuery || 'newer_than:1d';
  const threads = gmailApiReplyThreads_(gmailSearchQuery);
  const bouncedEmails = bouncedEmailsFromThreads_(threads, snapshot.leads, snapshot.enrollments || []);
  return matchReplyThreads_(snapshot, threads, bouncedEmails);
}

function scanRecentRepliesWithGmailApp_(snapshot) {
  const gmailSearchQuery = snapshot.gmailSearchQuery || 'newer_than:1d';
  const bouncedEmails = scanBouncedEmails_(snapshot.leads, snapshot.enrollments || [], gmailSearchQuery);
  const threads = GmailApp.search(`in:anywhere ${gmailSearchQuery}`, 0, 100);
  return matchReplyThreads_(snapshot, threads, bouncedEmails);
}

function matchReplyThreads_(snapshot, threads, bouncedEmails) {
  const trackers = replyTrackers_(snapshot.leads, snapshot.sentEmails, bouncedEmails, snapshot.enrollments || []);
  const replyMatches = [];
  const currentUserEmail = String(getCurrentUserEmail_() || '').trim().toLowerCase();
  const matchedTrackerIds = new Set();
  (threads || []).forEach((thread) => {
    const threadId = thread.getId();
    thread.getMessages().slice().reverse().forEach((message) => {
      if (isBounceSender_(message.getFrom(), message.getSubject(), message.getPlainBody())) return;
      const email = extractEmail_(message.getFrom());
      if (!email || email === currentUserEmail) return;
      const candidates = trackers.filter((tracker) =>
        !matchedTrackerIds.has(tracker.trackerId)
        && (tracker.email === email || tracker.threadIds.has(String(threadId || '')))
      );
      const match = candidates.find((tracker) => messageMatchesTrackedLead_(message, threadId, tracker));
      if (!match) return;
      matchedTrackerIds.add(match.trackerId);
      replyMatches.push({
        leadId: match.leadId,
        enrollmentId: match.enrollmentId || '',
        campaignId: match.campaignId || '',
        email: match.email,
        message: message,
        threadId: threadId
      });
    });
  });

  return {
    bouncedEmails: bouncedEmails,
    replyMatches: replyMatches
  };
}

function isAdvancedGmailAvailable_() {
  return typeof Gmail !== 'undefined'
    && Gmail.Users
    && Gmail.Users.Messages
    && typeof Gmail.Users.Messages.list === 'function'
    && typeof Gmail.Users.Messages.get === 'function';
}

function gmailApiReplyThreads_(gmailSearchQuery) {
  const messageRefs = [];
  let pageToken = '';
  do {
    const options = {
      q: `in:anywhere ${gmailSearchQuery || 'newer_than:1d'} -from:me`,
      maxResults: 100
    };
    if (pageToken) options.pageToken = pageToken;
    const response = Gmail.Users.Messages.list('me', options) || {};
    (response.messages || []).forEach((message) => messageRefs.push(message));
    pageToken = response.nextPageToken || '';
  } while (pageToken);

  const seenMessageIds = new Set();
  const messagesByThreadId = new Map();
  messageRefs.forEach((messageRef) => {
    const messageId = String(messageRef && messageRef.id || '');
    if (!messageId || seenMessageIds.has(messageId)) return;
    seenMessageIds.add(messageId);
    const resource = Gmail.Users.Messages.get('me', messageId, { format: 'full' });
    if (!resource || (resource.labelIds || []).includes('SENT')) return;
    const threadId = String(resource.threadId || messageRef.threadId || messageId);
    const messages = messagesByThreadId.get(threadId) || [];
    messages.push(gmailApiMessageAdapter_(resource));
    messagesByThreadId.set(threadId, messages);
  });

  return Array.from(messagesByThreadId.entries()).map(([threadId, messages]) => ({
    getId: () => threadId,
    getMessages: () => messages.sort((left, right) => left.getDate().getTime() - right.getDate().getTime())
  }));
}

function gmailApiMessageAdapter_(resource) {
  const headers = gmailApiHeaders_(resource && resource.payload && resource.payload.headers);
  const plainBody = gmailApiPlainBody_(resource && resource.payload) || String(resource && resource.snippet || '');
  const internalDate = Number(resource && resource.internalDate);
  const receivedAt = Number.isFinite(internalDate) && internalDate > 0 ? new Date(internalDate) : new Date();
  return {
    getFrom: () => headers.from || '',
    getSubject: () => headers.subject || '',
    getPlainBody: () => plainBody,
    getDate: () => receivedAt
  };
}

function gmailApiHeaders_(headers) {
  return (headers || []).reduce((result, header) => {
    const name = String(header && header.name || '').trim().toLowerCase();
    if (name) result[name] = String(header && header.value || '');
    return result;
  }, {});
}

function gmailApiPlainBody_(payload) {
  if (!payload) return '';
  const mimeType = String(payload.mimeType || '').toLowerCase();
  const decoded = decodeGmailApiData_(payload.body && payload.body.data);
  if (mimeType === 'text/plain' && decoded) return decoded;

  const parts = payload.parts || [];
  for (const part of parts) {
    const plain = gmailApiPlainBody_(part);
    if (plain) return plain;
  }

  if (mimeType === 'text/html' && decoded) return stripHtml_(decoded);
  return '';
}

function decodeGmailApiData_(data) {
  if (!data) return '';
  try {
    return Utilities.newBlob(Utilities.base64DecodeWebSafe(String(data))).getDataAsString();
  } catch (error) {
    return '';
  }
}

function bouncedEmailsFromThreads_(threads, leads, enrollments) {
  const activeEmails = activeBounceEmails_(leads, enrollments);
  if (!activeEmails.size) return new Set();
  const bouncedEmails = new Set();
  (threads || []).forEach((thread) => {
    thread.getMessages().forEach((message) => {
      const subject = message.getSubject();
      const body = message.getPlainBody();
      if (!isBounceSender_(message.getFrom(), subject, body)) return;
      const email = findBouncedEmail_(`${subject}\n${body}`, activeEmails);
      if (email) bouncedEmails.add(email);
    });
  });
  return bouncedEmails;
}

function mergeReplySyncResults_(results) {
  return withScriptLock_(() => {
    ensureDatabase_();
    const leads = readObjects_('Leads');
    const enrollments = readObjects_('CampaignEnrollments');
    const enrollmentMode = enrollments.length > 0;
    const stateRows = enrollmentMode ? enrollments : leads;
    const leadById = new Map(leads.map((lead) => [String(lead.id), lead]));
    const campaigns = readObjects_('Campaigns');
    const existingReplies = readObjects_('Replies');
    const existingReplyKeys = new Set(existingReplies.map((reply) =>
      enrollmentMode && reply.enrollmentId
        ? `enrollment:${String(reply.enrollmentId)}`
        : `lead:${String(reply.leadId)}`
    ));
    const newReplies = [];
    const now = new Date().toISOString();
    const bouncedEmails = results.bouncedEmails || new Set();
    let changed = false;

    stateRows.forEach((stateRow) => {
      const lead = enrollmentMode ? leadById.get(String(stateRow.leadId)) : stateRow;
      const email = String(lead && lead.email || '').trim().toLowerCase();
      if (!bouncedEmails.has(email)) return;
      stateRow.status = 'bounced';
      stateRow.nextSendAt = '';
      stateRow.completedAt = now;
      stateRow.lastActivity = 'Bounce detected';
      changed = true;
    });
    bouncedEmails.forEach((email) => addSuppression_(email, 'bounced', now));

    (results.replyMatches || []).forEach((match) => {
      const lead = leads.find((item) => String(item.id) === String(match.leadId));
      const stateRow = enrollmentMode
        ? enrollments.find((item) => String(item.enrollmentId) === String(match.enrollmentId))
        : lead;
      if (!lead || !stateRow || !isReplyTrackableStatus_(stateRow.status)) return;
      const message = match.message;
      const plainBody = message.getPlainBody();
      const replyText = extractNewReplyText_(plainBody) || plainBody;
      const replyFrom = extractEmail_(message.getFrom()) || message.getFrom();
      if (isUnsubscribeText_(plainBody)) {
        const leadEmail = String(lead.email || '').trim().toLowerCase();
        stateRows.forEach((matchingState) => {
          const matchingLead = enrollmentMode ? leadById.get(String(matchingState.leadId)) : matchingState;
          if (!matchingLead || String(matchingLead.email || '').trim().toLowerCase() !== leadEmail) return;
          matchingState.status = 'unsubscribed';
          matchingState.nextSendAt = '';
          matchingState.completedAt = now;
          matchingState.lastActivity = `Unsubscribed by reply from ${replyFrom}`;
        });
        addSuppression_(lead.email, 'unsubscribed', now);
      } else if (campaignStopsOnReply_(stateRow.campaignId || lead.campaignId, campaigns)) {
        stateRow.status = 'replied';
        stateRow.nextSendAt = '';
        stateRow.completedAt = now;
        stateRow.lastActivity = `Reply detected from ${replyFrom}`;
      } else {
        stateRow.lastActivity = `Reply detected from ${replyFrom} - sequence continues`;
      }
      stateRow.threadId = match.threadId;
      changed = true;

      const replyKey = enrollmentMode
        ? `enrollment:${String(stateRow.enrollmentId)}`
        : `lead:${String(lead.id)}`;
      if (!existingReplyKeys.has(replyKey)) {
        existingReplyKeys.add(replyKey);
        newReplies.push({
          id: Utilities.getUuid(),
          leadId: lead.id,
          enrollmentId: enrollmentMode ? stateRow.enrollmentId : '',
          campaignId: enrollmentMode ? stateRow.campaignId : (lead.campaignId || 'default'),
          from: message.getFrom(),
          subject: message.getSubject(),
          snippet: replyText.slice(0, 180),
          receivedAt: message.getDate().toISOString(),
          threadId: match.threadId
        });
      }
    });

    if (changed) writeObjects_(enrollmentMode ? 'CampaignEnrollments' : 'Leads', stateRows);
    if (newReplies.length) appendObjects_('Replies', newReplies);
  });
}

function scanBouncedEmails_(leads, enrollments, gmailSearchQuery) {
  const activeEmails = activeBounceEmails_(leads, enrollments);
  if (!activeEmails.size) return new Set();

  const bouncedEmails = new Set();
  const threads = GmailApp.search(
    `from:(mailer-daemon OR postmaster OR "Mail Delivery Subsystem") ${gmailSearchQuery || 'newer_than:1d'}`,
    0,
    20
  );
  threads.forEach((thread) => {
    thread.getMessages().forEach((message) => {
      const subject = message.getSubject();
      const body = message.getPlainBody();
      if (!isBounceSender_(message.getFrom(), subject, body)) return;
      const email = findBouncedEmail_(`${subject}\n${body}`, activeEmails);
      if (email) bouncedEmails.add(email);
    });
  });
  return bouncedEmails;
}

function activeBounceEmails_(leads, enrollments) {
  const leadById = new Map((leads || []).map((lead) => [String(lead.id), lead]));
  const source = enrollments && enrollments.length ? enrollments : leads;
  return new Set(
    source
      .filter((row) => ['sent', 'waiting', 'done'].includes(row.status))
      .map((row) => enrollments && enrollments.length ? leadById.get(String(row.leadId)) : row)
      .map((lead) => String(lead && lead.email || '').trim().toLowerCase())
      .filter(Boolean)
  );
}

function replyTrackers_(leads, sentEmails, bouncedEmails, enrollments) {
  const sentByLeadId = sentEmailsByLeadId_(sentEmails);
  const sentByEnrollmentId = sentEmailsByEnrollmentId_(sentEmails);
  const enrollmentMode = enrollments && enrollments.length;
  const leadById = new Map((leads || []).map((lead) => [String(lead.id), lead]));
  const source = enrollmentMode ? enrollments : leads;
  return source
    .filter((row) => isReplyTrackableStatus_(row.status))
    .map((row) => ({ row, lead: enrollmentMode ? leadById.get(String(row.leadId)) : row }))
    .filter(({ lead }) => lead && !bouncedEmails.has(String(lead.email || '').trim().toLowerCase()))
    .map(({ row, lead }) => {
      const leadSentEmails = enrollmentMode
        ? (sentByEnrollmentId[String(row.enrollmentId)] || []).concat(
            (sentByLeadId[String(lead.id)] || []).filter((email) =>
              !email.enrollmentId && String(email.campaignId || row.campaignId) === String(row.campaignId)
            )
          )
        : (sentByLeadId[String(lead.id)] || []);
      const threadIds = new Set([row.threadId].concat(leadSentEmails.map((email) => email.threadId)).filter(Boolean).map(String));
      const subjects = new Set(leadSentEmails.map((email) => normalizeReplySubject_(email.subject)).filter(Boolean));
      return {
        trackerId: enrollmentMode ? `enrollment:${String(row.enrollmentId)}` : `lead:${String(lead.id)}`,
        leadId: String(lead.id),
        enrollmentId: enrollmentMode ? String(row.enrollmentId) : '',
        campaignId: enrollmentMode ? String(row.campaignId || 'default') : String(lead.campaignId || 'default'),
        email: String(lead.email || '').trim().toLowerCase(),
        sentAt: latestSentAt_(row, leadSentEmails),
        threadIds: threadIds,
        subjects: subjects
      };
    })
    .filter((tracker) => tracker.email && (tracker.threadIds.size || tracker.subjects.size));
}

function messageMatchesTrackedLead_(message, threadId, tracker) {
  const messageAt = message.getDate().getTime();
  if (tracker.sentAt && messageAt < tracker.sentAt) return false;
  if (tracker.threadIds.has(String(threadId || ''))) return true;
  return tracker.subjects.has(normalizeReplySubject_(message.getSubject()));
}

function installOutreachTrigger() {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  removeOutreachTriggers_();
  ScriptApp.newTrigger('outreachHeartbeat').timeBased().everyMinutes(OUTREACH_TRIGGER_MINUTES).create();
  setSetting_('outreachTriggerMinutes', String(OUTREACH_TRIGGER_MINUTES));
  setSetting_('triggerInstalledBy', getCurrentUserEmail_());
  setSetting_('triggerInstalledAt', new Date().toISOString());
  return getBootstrapData();
  });
}

function ensureAutomationEngineForCampaign_(campaign) {
  if (normalizeCampaignAutomation_(campaign && campaign.automationStatus) !== 'automatic') return;
  ensureOutreachTrigger_();
  setSetting_('autoSendEnabled', 'true');
  setSetting_('triggerInstalledBy', getCurrentUserEmail_());
  setSetting_('triggerInstalledAt', new Date().toISOString());
}

function ensureAutomationEngineInstalled_(campaigns) {
  const hasAutomaticCampaign = (campaigns || []).some((campaign) =>
    normalizeCampaignAutomation_(campaign && campaign.automationStatus) === 'automatic'
  );
  if (!hasAutomaticCampaign) return;

  const triggers = getOutreachTriggers_();
  const settings = objectFromSettings_(readObjects_('Settings'));
  if (hasHealthyOutreachTrigger_(triggers)
      && Number(settings.outreachTriggerMinutes) === OUTREACH_TRIGGER_MINUTES) return;

  removeOutreachTriggers_();
  ScriptApp.newTrigger('outreachHeartbeat').timeBased().everyMinutes(OUTREACH_TRIGGER_MINUTES).create();
  setSetting_('autoSendEnabled', 'true');
  setSetting_('outreachTriggerMinutes', String(OUTREACH_TRIGGER_MINUTES));
  setSetting_('triggerInstalledBy', getCurrentUserEmail_());
  setSetting_('triggerInstalledAt', new Date().toISOString());
}

function ensureOutreachTrigger_() {
  const triggers = getOutreachTriggers_();
  if (hasHealthyOutreachTrigger_(triggers)) {
    setSetting_('outreachTriggerMinutes', String(OUTREACH_TRIGGER_MINUTES));
    return;
  }
  removeOutreachTriggers_();
  ScriptApp.newTrigger('outreachHeartbeat').timeBased().everyMinutes(OUTREACH_TRIGGER_MINUTES).create();
  setSetting_('outreachTriggerMinutes', String(OUTREACH_TRIGGER_MINUTES));
}

function removeOutreachTrigger() {
  assertCustomerAccess_();
  return withScriptLock_(() => {
  ensureDatabase_();
  removeOutreachTriggers_();
  setSetting_('triggerInstalledBy', '');
  setSetting_('triggerInstalledAt', '');
  setSetting_('outreachTriggerMinutes', '');
  return getBootstrapData();
  });
}

function outreachHeartbeat(e) {
  if (!isVerifiedOutreachTriggerEvent_(e, 'outreachHeartbeat')) assertCustomerAccess_();
  return outreachHeartbeat_();
}

function outreachHeartbeat_() {
  const tenant = assertExecutionTenantAccess_();
  if (!tenant) return { ok: false, revoked: true };
  ensureDatabase_();
  const now = new Date().toISOString();
  const settings = objectFromSettings_(readObjects_('Settings'));
  let sendSummary = null;
  let sendError = '';
  let replyError = '';

  // Campaign automation is authoritative. The legacy global setting must never
  // silently disable campaigns that the user explicitly marked Automatic.
  try {
    const result = sendDueBatch_(null, {
      automatedOnly: true,
      skipBootstrap: true
    });
    sendSummary = result && result.sendSummary;
    const hasSendProblem = sendSummary && (sendSummary.failed || sendSummary.paused || sendSummary.skipped);
    sendError = hasSendProblem && Array.isArray(sendSummary.errors)
      ? sendSummary.errors.filter(Boolean).join(' | ').slice(0, 500)
      : '';
  } catch (error) {
    sendError = error && error.message ? error.message : String(error);
  }

  // Sending stays on the one-minute heartbeat. Gmail inbox scanning is less
  // frequent and cursor-based so an idle app does not burn the daily Gmail quota.
  if (isReplySyncDue_(settings.lastReplySyncAttemptAt || settings.lastReplySyncAt, new Date(now))) {
    try {
      syncReplies_({ skipBootstrap: true });
      setSetting_('lastReplySyncAt', now);
      setSetting_('lastReplySyncError', '');
    } catch (error) {
      replyError = error && error.message ? error.message : String(error);
      setSetting_('lastReplySyncError', replyError);
    }
    setSetting_('lastReplySyncAttemptAt', now);
  }

  setSetting_('lastHeartbeatAt', now);
  setSetting_('lastHeartbeatError', sendError);
  return { ok: !sendError, sendSummary: sendSummary, sendError: sendError, replyError: replyError };
}

function sendInboxReply(replyId, body) {
  assertCustomerAccess_();
  if (!body || !String(body).trim()) throw new Error('Reply body is empty.');
  const messageBody = String(body).trim();
  const htmlBody = messageBody.replace(/\n/g, '<br>');
  const delivery = withScriptLock_(() => {
    ensureDatabase_();
    const replies = readObjects_('Replies');
    const leads = readObjects_('Leads');
    const enrollments = readObjects_('CampaignEnrollments');
    const reply = replies.find((item) => item.id === replyId);
    if (!reply) throw new Error('Reply not found.');

    const lead = leads.find((item) => item.id === reply.leadId);
    if (!lead) throw new Error('Lead not found for this reply.');
    return {
      reply: { ...reply },
      lead: { ...lead },
      subject: reply.subject && /^re:/i.test(reply.subject)
        ? reply.subject
        : `Re: ${reply.subject || 'your note'}`
    };
  });

  const thread = getReplyThread_(delivery.reply, delivery.lead);
  if (thread) {
    thread.reply(messageBody, { htmlBody: htmlBody });
  } else {
    GmailApp.sendEmail(delivery.lead.email, delivery.subject, messageBody, { htmlBody: htmlBody });
  }

  withScriptLock_(() => {
    ensureDatabase_();
    const leads = readObjects_('Leads');
    const enrollments = readObjects_('CampaignEnrollments');
    const campaigns = readObjects_('Campaigns');
    const lead = leads.find((item) => String(item.id) === String(delivery.lead.id));
    if (!lead) throw new Error('Lead was removed before the reply could be recorded.');
    const enrollment = delivery.reply.enrollmentId
      ? enrollments.find((item) => String(item.enrollmentId) === String(delivery.reply.enrollmentId))
      : null;
    const stateRow = enrollment || lead;
    const sentAt = new Date().toISOString();

    stateRow.lastSentAt = sentAt;
    if (campaignStopsOnReply_(stateRow.campaignId || lead.campaignId, campaigns)) {
      stateRow.status = 'replied';
      stateRow.lastActivity = 'Replied from app';
      stateRow.nextSendAt = '';
      stateRow.completedAt = sentAt;
    } else {
      stateRow.lastActivity = 'Replied from app - sequence continues';
    }
    writeObjects_(enrollment ? 'CampaignEnrollments' : 'Leads', enrollment ? enrollments : leads);

    appendObjects_('SentEmails', [{
      id: Utilities.getUuid(),
      leadId: lead.id,
      enrollmentId: enrollment ? enrollment.enrollmentId : '',
      campaignId: enrollment ? enrollment.campaignId : (lead.campaignId || 'default'),
      sender: getCurrentUserEmail_(),
      recipient: lead.email,
      step: 'reply',
      subject: delivery.subject,
      sentAt: sentAt
    }]);
  });

  return getBootstrapData();
}

function getStats_() {
  const leads = readObjects_('Leads');
  const enrollments = readObjects_('CampaignEnrollments');
  const replies = readObjects_('Replies');
  const sentEmails = readObjects_('SentEmails');
  const campaigns = readObjects_('Campaigns');
  const suppression = new Set(readObjects_('SuppressionList').map((item) => String(item.email).toLowerCase()));
  const now = Date.now();
  const todayKey = new Date().toISOString().slice(0, 10);
  const leadById = new Map(leads.map((lead) => [String(lead.id), lead]));
  const executionRows = enrollments.length ? enrollments : leads;
  return {
    dueToday: executionRows
      .filter((row) => ['ready', 'waiting'].includes(row.status))
      .filter((row) => isAssignedCampaign_(row.campaignId, campaigns))
      .filter((row) => {
        const lead = enrollments.length ? leadById.get(String(row.leadId)) : row;
        return lead && !suppression.has(String(lead.email).toLowerCase());
      })
      .filter((row) => !row.nextSendAt || new Date(row.nextSendAt).getTime() <= now)
      .length,
    sent: sentEmails.filter((email) => String(email.sentAt || '').slice(0, 10) === todayKey).length,
    replies: uniqueReplyLeadIds_(replies, leads).size,
    paused: executionRows.filter((row) => ['paused', 'done', 'unsubscribed', 'bounced'].includes(row.status)).length
  };
}

function getCampaignStats_() {
  const campaigns = readObjects_('Campaigns');
  const leads = readObjects_('Leads');
  const enrollments = readObjects_('CampaignEnrollments');
  const repliesTable = readObjects_('Replies');
  const sentEmails = readObjects_('SentEmails');
  const todayKey = new Date().toISOString().slice(0, 10);

  return campaigns.map((campaign) => {
    const campaignId = String(campaign.campaignId || 'default');
    const campaignEnrollments = enrollments.filter((row) => String(row.campaignId || 'default') === campaignId);
    const enrollmentIds = new Set(campaignEnrollments.map((row) => String(row.enrollmentId)));
    const legacyCampaignLeads = leads.filter((lead) => String(lead.campaignId || 'default') === campaignId);
    const leadIds = new Set((campaignEnrollments.length ? campaignEnrollments : legacyCampaignLeads)
      .map((row) => String(campaignEnrollments.length ? row.leadId : row.id)));
    const campaignSent = sentEmails.filter((email) =>
      String(email.campaignId || '') === campaignId
      || enrollmentIds.has(String(email.enrollmentId || ''))
      || (!enrollments.length && leadIds.has(String(email.leadId)))
    );
    const replyLeadIds = new Set(repliesTable
      .filter((reply) =>
        String(reply.campaignId || '') === campaignId
        || enrollmentIds.has(String(reply.enrollmentId || ''))
        || (!enrollments.length && leadIds.has(String(reply.leadId)))
      )
      .map((reply) => String(reply.leadId || ''))
      .filter((leadId) => leadIds.has(leadId)));
    const replies = replyLeadIds.size;
    const sentTotal = campaignSent.length;
    const statusRows = campaignEnrollments.length ? campaignEnrollments : legacyCampaignLeads;

    return {
      campaignId: campaignId,
      name: campaign.name || campaignId,
      leads: leadIds.size,
      ready: statusRows.filter((row) => row.status === 'ready').length,
      waiting: statusRows.filter((row) => row.status === 'waiting').length,
      sentTotal: sentTotal,
      sentToday: campaignSent.filter((email) => String(email.sentAt || '').slice(0, 10) === todayKey).length,
      replies: replies,
      unsubscribed: statusRows.filter((row) => row.status === 'unsubscribed').length,
      bounced: statusRows.filter((row) => row.status === 'bounced').length,
      done: statusRows.filter((row) => row.status === 'done').length,
      replyRate: sentTotal ? Math.round((replies / sentTotal) * 100) : 0
    };
  });
}

function uniqueReplyLeadIds_(replies, leads) {
  const existingLeadIds = new Set((leads || []).map((lead) => String(lead.id || '')).filter(Boolean));
  return new Set((replies || [])
    .map((reply) => String(reply.leadId || ''))
    .filter((leadId) => leadId && existingLeadIds.has(leadId)));
}

function withScriptLock_(callback) {
  const lock = LockService.getUserLock
    ? LockService.getUserLock()
    : LockService.getScriptLock();
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS && !acquired; attempt += 1) {
    if (lock.tryLock) {
      acquired = lock.tryLock(LOCK_WAIT_SLICE_MS);
    } else {
      lock.waitLock(LOCK_WAIT_SLICE_MS);
      acquired = true;
    }
  }
  if (!acquired) {
    throw new Error('ColdPilot is busy finishing another request. Please retry in a moment.');
  }
  try {
    return callback();
  } finally {
    lock.releaseLock();
  }
}

function ensureDatabase_() {
  const ss = getSpreadsheet_();
  Object.keys(TABLES).forEach((key) => {
    const table = TABLES[key];
    const sheet = ss.getSheetByName(table.name) || ss.insertSheet(table.name);
    const lastColumn = Math.max(sheet.getLastColumn(), table.headers.length, 1);
    const firstRow = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
    if (firstRow.join('') === '') {
      sheet.getRange(1, 1, 1, table.headers.length).setValues([table.headers]);
      sheet.setFrozenRows(1);
      return;
    }

    const existingHeaders = firstRow.filter((header) => header !== '');
    const missingHeaders = table.headers.filter((header) => !existingHeaders.includes(header));
    if (missingHeaders.length) {
      sheet.getRange(1, existingHeaders.length + 1, 1, missingHeaders.length).setValues([missingHeaders]);
      sheet.setFrozenRows(1);
    }
  });
  ensureDefaultRows_();
  backfillCampaignIds_();
  migrateLegacyEnrollments_();
  dedupeSequenceRows_();
}

function ensureDefaultRows_() {
  const now = new Date().toISOString();
  if (!readObjects_('Campaigns').length) {
    appendObjects_('Campaigns', [{
      campaignId: 'default',
      name: 'Default Campaign',
      status: 'active',
      createdAt: now,
      automationStatus: 'manual',
      stopOnReply: true
    }]);
  }

  ensureSetting_('autoSendEnabled', 'false');
  ensureSetting_('outreachTriggerMinutes', '');
  ensureSetting_('includeUnsubscribeFooter', 'true');
  ensureSetting_('unsubscribeBaseUrl', '');
  ensureSetting_('physicalAddress', '');
  ensureSetting_('lastHeartbeatAt', '');
  ensureSetting_('lastHeartbeatError', '');
  ensureSetting_('lastReplySyncAttemptAt', '');
  ensureSetting_('lastReplySyncAt', '');
  ensureSetting_('lastReplySyncError', '');
}

function backfillCampaignIds_() {
  const leads = readObjects_('Leads');
  let leadsChanged = false;
  leads.forEach((lead) => {
    if (!lead.campaignId) {
      lead.campaignId = 'default';
      leadsChanged = true;
    }
  });
  if (leadsChanged) writeObjects_('Leads', leads);

  const steps = readObjects_('SequenceSteps');
  let stepsChanged = false;
  steps.forEach((step) => {
    if (!step.campaignId) {
      step.campaignId = 'default';
      stepsChanged = true;
    }
  });
  if (stepsChanged) writeObjects_('SequenceSteps', steps);
}

function dedupeSequenceRows_() {
  const steps = readObjects_('SequenceSteps');
  const deduped = dedupeSequenceSteps_(steps);
  if (deduped.length !== steps.length) writeObjects_('SequenceSteps', deduped);
}

function dedupeSequenceSteps_(steps) {
  const byKey = new Map();
  steps.forEach((step) => {
    const campaignId = String(step.campaignId || 'default');
    const stepNumber = Number(step.step || 1);
    byKey.set(`${campaignId}::${stepNumber}`, {
      campaignId: campaignId,
      step: stepNumber,
      delayDays: Number(step.delayDays || 0),
      subject: step.subject || '',
      body: step.body || '',
      delayUnit: step.delayUnit || 'days',
      messageMode: step.messageMode || 'plain',
      htmlBody: step.htmlBody || '',
      scheduledAt: normalizeScheduledAt_(step.scheduledAt),
      threadMode: normalizeThreadMode_(step.threadMode, stepNumber)
    });
  });

  return Array.from(byKey.values()).sort((left, right) => {
    const campaignCompare = String(left.campaignId).localeCompare(String(right.campaignId));
    return campaignCompare || Number(left.step) - Number(right.step);
  });
}

function upsertCampaign_(campaignId, campaignName, automationStatus, stopOnReply) {
  const campaigns = readObjects_('Campaigns');
  const existingId = resolveCampaignId_(campaignId, campaigns, '');
  const now = new Date().toISOString();
  const normalizedAutomation = normalizeCampaignAutomation_(automationStatus);

  if (existingId) {
    const campaign = campaigns.find((item) => item.campaignId === existingId);
    campaign.name = campaignName || campaign.name || existingId;
    campaign.status = campaign.status || 'active';
    campaign.createdAt = campaign.createdAt || now;
    campaign.automationStatus = automationStatus == null || automationStatus === ''
      ? normalizeCampaignAutomation_(campaign.automationStatus)
      : normalizedAutomation;
    campaign.stopOnReply = stopOnReply == null || stopOnReply === ''
      ? normalizeStopOnReply_(campaign.stopOnReply)
      : normalizeStopOnReply_(stopOnReply);
    writeObjects_('Campaigns', campaigns);
    return campaign;
  }

  const name = campaignName || 'New Campaign';
  const nextCampaign = {
    campaignId: uniqueCampaignId_(slugifyCampaignId_(name), campaigns),
    name: name,
    status: 'active',
    createdAt: now,
    automationStatus: normalizedAutomation,
    stopOnReply: normalizeStopOnReply_(stopOnReply)
  };
  appendObjects_('Campaigns', [nextCampaign]);
  return nextCampaign;
}

function resolveCampaignId_(value, campaigns, fallbackCampaignId) {
  const fallback = arguments.length >= 3 ? fallbackCampaignId : 'default';
  const raw = String(value || '').trim();
  if (!raw) return fallback;

  const exact = campaigns.find((campaign) => String(campaign.campaignId) === raw);
  if (exact) return exact.campaignId;

  const byName = campaigns.find((campaign) => String(campaign.name || '').toLowerCase() === raw.toLowerCase());
  if (byName) return byName.campaignId;

  return fallback;
}

function isAssignedCampaign_(campaignId, campaigns) {
  const id = String(campaignId || '').trim();
  if (!id || id === 'unassigned') return false;
  return campaigns.some((campaign) => String(campaign.campaignId) === id);
}

function migrateLegacyEnrollments_() {
  const campaigns = readObjects_('Campaigns');
  const campaignIds = new Set(campaigns.map((campaign) => String(campaign.campaignId || '')));
  const enrollments = readObjects_('CampaignEnrollments');
  const enrollmentIds = new Set(enrollments.map((enrollment) => String(enrollment.enrollmentId || '')));
  const createdEnrollments = [];

  readObjects_('Leads').forEach((lead) => {
    const leadId = String(lead.id || '');
    const campaignId = String(lead.campaignId || '');
    const enrollmentId = `legacy-${leadId}-${campaignId}`;
    if (!leadId || !campaignIds.has(campaignId) || enrollmentIds.has(enrollmentId)) return;

    createdEnrollments.push({
      enrollmentId: enrollmentId,
      leadId: leadId,
      campaignId: campaignId,
      status: lead.status || 'ready',
      currentStep: Number(lead.currentStep || 1),
      lastActivity: lead.lastActivity || 'Migrated campaign enrollment',
      lastSentAt: lead.lastSentAt || '',
      nextSendAt: lead.nextSendAt || '',
      completedAt: lead.completedAt || '',
      threadId: lead.threadId || '',
      sendClaimId: lead.sendClaimId || '',
      sendClaimedAt: lead.sendClaimedAt || '',
      createdAt: lead.lastSentAt || new Date().toISOString()
    });
    enrollmentIds.add(enrollmentId);
  });

  if (createdEnrollments.length) appendObjects_('CampaignEnrollments', createdEnrollments);
  return enrollments.concat(createdEnrollments);
}

function newEnrollment_(leadId, campaignId, nextSendAt, now, campaignName) {
  return {
    enrollmentId: Utilities.getUuid(),
    leadId: String(leadId || ''),
    campaignId: String(campaignId || 'default'),
    status: 'ready',
    currentStep: 1,
    lastActivity: `Assigned to ${campaignName || campaignId || 'campaign'}`,
    lastSentAt: '',
    nextSendAt: nextSendAt || now || new Date().toISOString(),
    completedAt: '',
    threadId: '',
    sendClaimId: '',
    sendClaimedAt: '',
    createdAt: now || new Date().toISOString()
  };
}

function isActiveEnrollmentStatus_(status) {
  return ['ready', 'waiting', 'sending', 'paused'].includes(String(status || ''));
}

function isCampaignSendable_(campaignId, campaigns, options) {
  const id = String(campaignId || '').trim();
  const campaign = campaigns.find((item) => String(item.campaignId) === id);
  if (!campaign) return false;
  if (campaign.status && String(campaign.status).toLowerCase() !== 'active') return false;

  const automationStatus = normalizeCampaignAutomation_(campaign.automationStatus);
  if (automationStatus === 'paused') return false;
  if (options && options.automatedOnly) return automationStatus === 'automatic';
  return true;
}

function isReplySyncDue_(lastReplySyncAt, nowDate) {
  const lastSyncTime = dateValue_(lastReplySyncAt);
  if (!lastSyncTime) return true;
  return nowDate.getTime() - lastSyncTime >= REPLY_SYNC_MINUTES * 60 * 1000;
}

function recentGmailSearchQuery_(lastReplySyncAt) {
  const lastSyncTime = dateValue_(lastReplySyncAt);
  if (!lastSyncTime) return 'newer_than:1d';
  const overlapMs = REPLY_SEARCH_OVERLAP_MINUTES * 60 * 1000;
  return `after:${Math.floor((lastSyncTime - overlapMs) / 1000)}`;
}

function isSendDue_(nextSendAt, nowDate) {
  const scheduledTime = dateValue_(nextSendAt);
  return Boolean(scheduledTime) && scheduledTime <= nowDate.getTime();
}

function sendTimeIssue_(nextSendAt) {
  if (!nextSendAt) return 'Not sent: sending time is missing';
  return dateValue_(nextSendAt) ? '' : 'Not sent: sending time is invalid';
}

function isValidRecipientEmail_(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function campaignMessageIssue_(step, subject, body, htmlBody, recipient) {
  if (!isValidRecipientEmail_(recipient)) return 'Not sent: recipient email is invalid';
  const startsNewThread = normalizeThreadMode_(step && step.threadMode, step && step.step) === 'new';
  if (startsNewThread && !String(subject || '').trim()) return 'Not sent: subject is empty';
  const mode = String(step && step.messageMode || 'plain').toLowerCase();
  const content = mode === 'html' ? htmlBody : body;
  if (!String(content || '').trim()) return 'Not sent: message body is empty';
  return '';
}

function campaignStepSnapshot_(step) {
  const row = step || {};
  return JSON.stringify({
    campaignId: String(row.campaignId || 'default'),
    step: Number(row.step || 1),
    delayDays: Number(row.delayDays || 0),
    delayUnit: String(row.delayUnit || 'days'),
    subject: String(row.subject || ''),
    body: String(row.body || ''),
    messageMode: String(row.messageMode || 'plain'),
    htmlBody: String(row.htmlBody || ''),
    scheduledAt: normalizeScheduledAt_(row.scheduledAt),
    threadMode: normalizeThreadMode_(row.threadMode, row.step)
  });
}

function recoverStaleSendClaims_(rows, nowDate) {
  const staleBefore = nowDate.getTime() - (SEND_CLAIM_STALE_MINUTES * 60 * 1000);
  let changed = false;

  (rows || []).forEach((row) => {
    if (String(row.status || '') !== 'sending') return;
    const claimedAt = dateValue_(row.sendClaimedAt);
    if (claimedAt && claimedAt > staleBefore) return;

    row.status = Number(row.currentStep || 1) > 1 || row.lastSentAt ? 'waiting' : 'ready';
    row.sendClaimId = '';
    row.sendClaimedAt = '';
    row.lastActivity = 'Retrying after interrupted background send';
    changed = true;
  });

  return changed;
}

function reconcileLoggedSendClaims_(rows, sentEmails, sequence) {
  let changed = false;

  (rows || []).forEach((row) => {
    const status = String(row.status || '');
    if (!['ready', 'waiting', 'sending'].includes(status)) return;
    if (status === 'sending' && !row.sendClaimedAt) return;
    const baseline = status === 'sending' ? dateValue_(row.sendClaimedAt) : dateValue_(row.lastSentAt);
    const sentStep = Number(row.currentStep || 1);
    const matching = (sentEmails || [])
      .filter((email) => row.enrollmentId
        ? String(email.enrollmentId || '') === String(row.enrollmentId)
        : String(email.leadId || '') === String(row.id || row.leadId || ''))
      .filter((email) => Number(email.step || 0) === sentStep)
      .filter((email) => status === 'sending'
        ? dateValue_(email.sentAt) >= baseline
        : dateValue_(email.sentAt) > baseline)
      .sort((left, right) => dateValue_(right.sentAt) - dateValue_(left.sentAt))[0];
    if (!matching) return;

    const sentAt = matching.sentAt || new Date().toISOString();
    const sentAtDate = new Date(sentAt);
    const nextStep = campaignStepsFor_(row.campaignId, sequence)
      .find((step) => Number(step.step) === sentStep + 1);
    row.status = nextStep ? 'waiting' : 'done';
    row.currentStep = nextStep ? Number(nextStep.step) : sentStep;
    row.lastActivity = `Sent step ${sentStep}`;
    row.lastSentAt = sentAt;
    row.nextSendAt = nextStep ? getNextSendAt_(sentAtDate, nextStep) : '';
    row.completedAt = nextStep ? '' : sentAt;
    row.threadId = matching.threadId || row.threadId || '';
    row.sendClaimId = '';
    row.sendClaimedAt = '';
    changed = true;
  });

  return changed;
}

function campaignStopsOnReply_(campaignId, campaigns) {
  const id = String(campaignId || 'default');
  const campaign = (campaigns || []).find((item) => String(item.campaignId || 'default') === id);
  return campaign ? normalizeStopOnReply_(campaign.stopOnReply) : true;
}

function normalizeCampaignAutomation_(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'automatic') return 'automatic';
  if (normalized === 'paused') return 'paused';
  return 'manual';
}

function normalizeStopOnReply_(value) {
  if (value === false) return false;
  return !isExplicitlyFalse_(value);
}

function withSelectedCampaign_(data, campaignId) {
  data.selectedCampaignId = campaignId;
  return data;
}

function slugifyCampaignId_(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `campaign-${Utilities.getUuid().slice(0, 8)}`;
}

function uniqueCampaignId_(baseId, campaigns) {
  const existingIds = new Set(campaigns.map((campaign) => String(campaign.campaignId)));
  if (!existingIds.has(baseId)) return baseId;

  let index = 2;
  while (existingIds.has(`${baseId}-${index}`)) index += 1;
  return `${baseId}-${index}`;
}

function getTriggerStatus_() {
  return {
    installed: getOutreachTriggers_().length > 0,
    currentUser: getCurrentUserEmail_()
  };
}

function getOutreachTriggers_() {
  return ScriptApp.getProjectTriggers()
    .filter((trigger) => trigger.getHandlerFunction
      && ['outreachHeartbeat_', 'outreachHeartbeat'].includes(trigger.getHandlerFunction()));
}

function hasHealthyOutreachTrigger_(triggers) {
  return triggers.length === 1
    && triggers[0].getHandlerFunction
    && triggers[0].getHandlerFunction() === 'outreachHeartbeat';
}

function isVerifiedOutreachTriggerEvent_(event, handlerName) {
  const triggerUid = String(event && event.triggerUid || '').trim();
  if (!triggerUid) return false;
  return ScriptApp.getProjectTriggers().some((trigger) =>
    trigger.getHandlerFunction
    && trigger.getUniqueId
    && trigger.getHandlerFunction() === handlerName
    && String(trigger.getUniqueId()) === triggerUid
  );
}

function removeOutreachTriggers_() {
  getOutreachTriggers_().forEach((trigger) => ScriptApp.deleteTrigger(trigger));
}

function ensureSetting_(key, value) {
  const settings = readObjects_('Settings');
  if (settings.some((item) => item.key === key)) return;
  appendObjects_('Settings', [{ key: key, value: value }]);
}

function setSetting_(key, value) {
  const settings = readObjects_('Settings');
  const existing = settings.find((item) => item.key === key);
  if (existing) {
    existing.value = String(value);
    writeObjects_('Settings', settings);
  } else {
    appendObjects_('Settings', [{ key: key, value: String(value) }]);
  }
}

function isTruthy_(value) {
  return ['true', 'yes', '1', 'on'].includes(String(value || '').toLowerCase());
}

function isExplicitlyFalse_(value) {
  return ['false', 'no', '0', 'off'].includes(String(value || '').toLowerCase());
}

function renderUnsubscribePage_(result) {
  const title = result.title || 'Unsubscribe';
  const message = result.message || '';
  return HtmlService.createHtmlOutput(`
    <!doctype html>
    <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${escapeHtml_(title)}</title>
      </head>
      <body style="margin:0;background:#edf4ff;font-family:Arial,Helvetica,sans-serif;color:#172033;">
        <main style="max-width:520px;margin:12vh auto;padding:32px;border-radius:20px;background:#fff;box-shadow:0 24px 60px rgba(28,42,74,0.14);">
          <p style="margin:0 0 8px;color:#2563eb;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;font-size:12px;">ColdPilot</p>
          <h1 style="margin:0 0 12px;font-size:30px;line-height:1.1;">${escapeHtml_(title)}</h1>
          <p style="margin:0;color:#667085;font-size:16px;line-height:1.6;">${escapeHtml_(message)}</p>
        </main>
      </body>
    </html>
  `);
}

function renderAccessDeniedPage_(error) {
  const message = error && error.message
    ? error.message
    : 'This Google account has not been invited to ColdPilot.';
  return HtmlService.createHtmlOutput(`
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Access denied</title>
      </head>
      <body style="margin:0;background:#f5f7fb;color:#172033;font-family:Arial,sans-serif;">
        <main style="min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;">
          <section style="width:min(460px,100%);background:#fff;border:1px solid #dbe3ef;border-radius:8px;padding:32px;box-sizing:border-box;box-shadow:0 18px 50px rgba(23,32,51,.10);">
            <p style="margin:0 0 8px;color:#b42318;font-size:13px;font-weight:800;text-transform:uppercase;">Private dashboard</p>
            <h1 style="margin:0 0 12px;font-size:30px;line-height:1.15;">Access denied</h1>
            <p style="margin:0;color:#667085;font-size:16px;line-height:1.6;">${escapeHtml_(message)}</p>
          </section>
        </main>
      </body>
    </html>
  `).setTitle('Access denied');
}

function renderUnsubscribeConfirmationPage_(leadId) {
  const token = String(leadId || '').trim();
  if (!token) {
    return renderUnsubscribePage_({
      ok: false,
      title: 'Unsubscribe link not found',
      message: 'This unsubscribe link is missing its outreach record. You can still reply unsubscribe to stop future notes.'
    });
  }

  const postUrl = getGlobalUnsubscribeUrl_();

  return HtmlService.createHtmlOutput(`
    <!doctype html>
    <html>
      <head>
        <base target="_top">
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Confirm unsubscribe</title>
      </head>
      <body style="margin:0;background:#edf4ff;font-family:Arial,Helvetica,sans-serif;color:#172033;">
        <main style="max-width:520px;margin:12vh auto;padding:32px;border-radius:20px;background:#fff;box-shadow:0 24px 60px rgba(28,42,74,0.14);">
          <p style="margin:0 0 8px;color:#2563eb;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;font-size:12px;">ColdPilot</p>
          <h1 id="unsubscribe-title" style="margin:0 0 12px;font-size:30px;line-height:1.1;">Confirm unsubscribe</h1>
          <p id="unsubscribe-message" style="margin:0 0 22px;color:#667085;font-size:16px;line-height:1.6;">Click the button below to stop future campaign emails from this sender.</p>
          <form id="unsubscribe-form" method="post" action="${escapeAttribute_(postUrl)}" onsubmit="return submitUnsubscribe(event)">
            <input type="hidden" name="unsubscribe" value="${escapeAttribute_(token)}">
            <button id="unsubscribe-button" type="submit" style="border:0;border-radius:12px;background:#172033;color:#fff;font-size:15px;font-weight:800;padding:13px 18px;cursor:pointer;">Unsubscribe</button>
          </form>
        </main>
        <script>
          const unsubscribeToken = ${JSON.stringify(token)};

          function submitUnsubscribe(event) {
            if (!window.google || !google.script || !google.script.run) return true;
            event.preventDefault();
            showUnsubscribePending();

            google.script.run
              .withSuccessHandler(showUnsubscribeResult)
              .withFailureHandler(showUnsubscribeFailure)
              .confirmUnsubscribe(unsubscribeToken);
            return false;
          }

          function showUnsubscribePending() {
            document.getElementById('unsubscribe-form').hidden = true;
            document.getElementById('unsubscribe-title').textContent = 'You are unsubscribed';
            document.getElementById('unsubscribe-message').textContent = 'You will not receive more campaign emails from this sender.';
          }

          function showUnsubscribeResult(result) {
            document.getElementById('unsubscribe-form').hidden = true;
            document.getElementById('unsubscribe-title').textContent = result.title || 'Unsubscribe';
            document.getElementById('unsubscribe-message').textContent = result.message || '';
          }

          function showUnsubscribeFailure(error) {
            document.getElementById('unsubscribe-form').hidden = false;
            const button = document.getElementById('unsubscribe-button');
            button.disabled = false;
            button.textContent = 'Try again';
            document.getElementById('unsubscribe-title').textContent = 'Could not unsubscribe';
            document.getElementById('unsubscribe-message').textContent = error && error.message
              ? error.message
              : 'Please try again or reply unsubscribe to the email.';
          }
        </script>
      </body>
    </html>
  `);
}

function appendComplianceFooter_(lead, body, htmlBody, settings) {
  if (isExplicitlyFalse_(settings.includeUnsubscribeFooter)) {
    return {
      body: body || '',
      htmlBody: htmlBody || ''
    };
  }

  const messageBody = stripLegacyUnsubscribePrompt_(body);
  const unsubscribeUrl = getUnsubscribeUrl_(lead, settings);
  const address = normalizePhysicalAddress_(settings.physicalAddress);
  const plainFooter = unsubscribeUrl
    ? `\n\n--\nUnsubscribe: ${unsubscribeUrl}${address ? `\nMailing address: ${address}` : ''}`
    : `\n\n--\nReply unsubscribe if you do not want more notes.${address ? `\nMailing address: ${address}` : ''}`;
  const htmlFooter = unsubscribeUrl
    ? `
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid #e5eaf3;color:#8a94a6;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;">
        <a href="${escapeAttribute_(unsubscribeUrl)}" style="display:inline-block;padding:10px 14px;border-radius:10px;background:#eef4ff;color:#2563eb;text-decoration:none;font-weight:800;">Unsubscribe</a>
        ${address ? `<div style="margin-top:10px;">${escapeHtml_(address)}</div>` : ''}
      </div>
    `
    : `
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid #e5eaf3;color:#8a94a6;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;">
        Reply unsubscribe if you do not want more notes.
        ${address ? `<div style="margin-top:10px;">${escapeHtml_(address)}</div>` : ''}
      </div>
    `;

  const messageHtml = htmlBody || plainTextEmailHtml_(messageBody);
  return {
    body: `${messageBody}${plainFooter}`,
    htmlBody: appendHtmlFooter_(messageHtml, htmlFooter)
  };
}

function stripLegacyUnsubscribePrompt_(body) {
  return String(body || '').replace(
    /\s*Reply unsubscribe if you do not want more notes\.\s*$/i,
    ''
  );
}

function normalizePhysicalAddress_(value) {
  const address = String(value || '').trim();
  return address.toLowerCase() === 'add your business mailing address here'
    ? ''
    : address;
}

function plainTextEmailHtml_(body) {
  const content = escapeHtml_(String(body || ''))
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '<br>');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#172033;">${content}</div>`;
}

function appendHtmlFooter_(html, footer) {
  const source = String(html || '');
  if (/<\/body>/i.test(source)) return source.replace(/<\/body>/i, `${footer}</body>`);
  return `${source}${footer}`;
}

function getUnsubscribeUrl_(lead, settings) {
  const url = getGlobalUnsubscribeUrl_()
    || normalizeWebAppBaseUrl_(settings.unsubscribeBaseUrl);
  if (!url) return '';
  return appendQueryParam_(url, 'unsubscribe', createUnsubscribeToken_(lead.id));
}

function getGlobalUnsubscribeUrl_() {
  const properties = PropertiesService.getScriptProperties();
  const existing = normalizeWebAppBaseUrl_(properties.getProperties()[UNSUBSCRIBE_URL_PROPERTY]);
  if (existing && !isDashboardWebAppUrl_(existing)) return existing;

  const fallback = normalizeWebAppBaseUrl_(DEFAULT_UNSUBSCRIBE_URL);
  if (fallback && !isDashboardWebAppUrl_(fallback)) {
    properties.setProperty(UNSUBSCRIBE_URL_PROPERTY, fallback);
    return fallback;
  }

  const tenant = ACTIVE_TENANT_CONTEXT;
  if (!tenant || tenant.email !== getAdminEmail_()) return '';
  try {
    const settings = objectFromSettings_(readObjects_('Settings'));
    const ownerUrl = normalizeWebAppBaseUrl_(settings.unsubscribeBaseUrl);
    if (!ownerUrl || isDashboardWebAppUrl_(ownerUrl)) return '';
    properties.setProperty(UNSUBSCRIBE_URL_PROPERTY, ownerUrl);
    return ownerUrl;
  } catch (error) {
    return '';
  }
}

function isDashboardWebAppUrl_(value) {
  const normalized = normalizeWebAppBaseUrl_(value);
  if (!normalized) return false;

  const properties = PropertiesService.getScriptProperties().getProperties();
  const configured = normalizeWebAppBaseUrl_(properties[DASHBOARD_URL_PROPERTY]);
  const fallback = normalizeWebAppBaseUrl_(DEFAULT_DASHBOARD_URL);
  return Boolean((configured && normalized === configured) || (fallback && normalized === fallback));
}

function normalizeWebAppBaseUrl_(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '');

  const match = raw.match(/AKfy[a-zA-Z0-9_-]+/);
  if (!match) return raw;
  return `https://script.google.com/macros/s/${match[0]}/exec`;
}

function getPublishedWebAppUrl_() {
  if (typeof ScriptApp === 'undefined' || !ScriptApp.getService) return '';
  const service = ScriptApp.getService();
  return service && service.getUrl ? service.getUrl() : '';
}

function appendQueryParam_(url, key, value) {
  const separator = String(url).includes('?') ? '&' : '?';
  return `${String(url).replace(/[?&]$/, '')}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

function addSuppression_(email, reason, now) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) return;

  const suppressions = readObjects_('SuppressionList');
  const existing = suppressions.find((item) => String(item.email || '').trim().toLowerCase() === normalizedEmail);
  if (existing) {
    existing.reason = reason || existing.reason || 'suppressed';
    existing.createdAt = existing.createdAt || now || new Date().toISOString();
    writeObjects_('SuppressionList', suppressions);
    return;
  }

  appendObjects_('SuppressionList', [{
    email: normalizedEmail,
    reason: reason || 'suppressed',
    createdAt: now || new Date().toISOString()
  }]);
}

function markPendingUnsubscribe_(target) {
  const pending = normalizePendingUnsubscribeTarget_(target);
  PropertiesService.getScriptProperties().setProperty(
    pendingUnsubscribeKeyForTarget_(pending),
    new Date().toISOString()
  );
}

function clearPendingUnsubscribe_(target) {
  const pending = normalizePendingUnsubscribeTarget_(target);
  PropertiesService.getScriptProperties().deleteProperty(
    pendingUnsubscribeKeyForTarget_(pending)
  );
}

function pendingUnsubscribeIds_() {
  const tenant = ACTIVE_TENANT_CONTEXT || assertExecutionTenantAccess_();
  if (!tenant) return new Set();
  const tenantPrefix = `${PENDING_UNSUBSCRIBE_PREFIX}${tenant.tenantId}:`;
  const properties = PropertiesService.getScriptProperties().getProperties();
  return new Set(Object.keys(properties)
    .filter((key) => key.startsWith(tenantPrefix)
      || (tenant.tenantId === 'owner'
        && key.startsWith(PENDING_UNSUBSCRIBE_PREFIX)
        && !key.slice(PENDING_UNSUBSCRIBE_PREFIX.length).includes(':')))
    .map((key) => key.startsWith(tenantPrefix)
      ? key.slice(tenantPrefix.length)
      : key.slice(PENDING_UNSUBSCRIBE_PREFIX.length)));
}

function createUnsubscribeToken_(leadId) {
  const tenant = ACTIVE_TENANT_CONTEXT || assertExecutionTenantAccess_();
  if (!tenant) throw new Error('ColdPilot workspace is unavailable for unsubscribe links.');
  const targetLeadId = String(leadId || '').trim();
  const payload = `${tenant.tenantId}.${targetLeadId}`;
  return `${payload}.${signUnsubscribePayload_(payload)}`;
}

function resolveUnsubscribeTarget_(token) {
  const value = String(token || '').trim();
  if (!value) return null;
  const parts = value.split('.');

  if (parts.length === 3) {
    const tenant = getTenantById_(parts[0]);
    const leadId = parts[1];
    const payload = `${parts[0]}.${leadId}`;
    if (!tenant || !leadId || !constantTimeEquals_(parts[2], signUnsubscribePayload_(payload))) return null;
    return { tenant: tenant, leadId: leadId };
  }

  // Links sent before customer workspaces were introduced belong to the owner workspace.
  return { tenant: ensureOwnerTenant_(), leadId: value, legacy: true };
}

function signUnsubscribePayload_(payload) {
  const signature = Utilities.computeHmacSha256Signature(
    String(payload || ''),
    getUnsubscribeSecret_()
  );
  return signature.map((byte) => (`0${((Number(byte) + 256) % 256).toString(16)}`).slice(-2)).join('');
}

function getUnsubscribeSecret_() {
  const properties = PropertiesService.getScriptProperties();
  const existing = String(properties.getProperties()[UNSUBSCRIBE_SECRET_PROPERTY] || '');
  if (existing) return existing;
  const secret = `${Utilities.getUuid()}${Utilities.getUuid()}`;
  properties.setProperty(UNSUBSCRIBE_SECRET_PROPERTY, secret);
  return secret;
}

function constantTimeEquals_(left, right) {
  const leftValue = String(left || '');
  const rightValue = String(right || '');
  let mismatch = leftValue.length ^ rightValue.length;
  const length = Math.max(leftValue.length, rightValue.length);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (leftValue.charCodeAt(index) || 0) ^ (rightValue.charCodeAt(index) || 0);
  }
  return mismatch === 0;
}

function normalizePendingUnsubscribeTarget_(target) {
  if (target && target.tenant && target.leadId) return target;
  const tenant = ACTIVE_TENANT_CONTEXT || assertExecutionTenantAccess_() || ensureOwnerTenant_();
  return { tenant: tenant, leadId: String(target || '') };
}

function pendingUnsubscribeKey_(tenantId, leadId) {
  return `${PENDING_UNSUBSCRIBE_PREFIX}${String(tenantId)}:${String(leadId)}`;
}

function pendingUnsubscribeKeyForTarget_(target) {
  if (target.legacy) return `${PENDING_UNSUBSCRIBE_PREFIX}${String(target.leadId)}`;
  return pendingUnsubscribeKey_(target.tenant.tenantId, target.leadId);
}

function unsubscribeNotFoundResult_() {
  return {
    ok: false,
    title: 'Unsubscribe link not found',
    message: 'We could not find this outreach record. You can still reply unsubscribe to stop future notes.'
  };
}

function suppressionMap_() {
  return readObjects_('SuppressionList').reduce((map, item) => {
    const email = String(item.email || '').trim().toLowerCase();
    if (email) map[email] = String(item.reason || 'suppressed').trim().toLowerCase();
    return map;
  }, {});
}

function suppressedStatusFor_(reason) {
  const normalized = String(reason || '').trim().toLowerCase();
  if (normalized === 'bounced') return 'bounced';
  if (normalized === 'unsubscribed') return 'unsubscribed';
  return normalized ? 'paused' : '';
}

function escapeHtml_(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttribute_(value) {
  return escapeHtml_(value);
}

function getReplyThread_(reply, lead) {
  if (reply.threadId) {
    const thread = GmailApp.getThreadById(reply.threadId);
    if (thread && String(thread.getId()) === String(reply.threadId) && threadContainsEmail_(thread, lead.email)) {
      return thread;
    }
  }

  const safeSubject = String(reply.subject || '').replace(/^re:\s*/i, '').replace(/"/g, '');
  if (!safeSubject) return null;
  const threads = GmailApp.search(`from:${lead.email} subject:"${safeSubject}" newer_than:30d`, 0, 10)
    .filter((thread) => threadMatchesSentEmail_(thread, lead.email, safeSubject));
  return threads.length === 1 ? threads[0] : null;
}

function sendCampaignMessage_(lead, step, subject, body, htmlBody, sentEmails) {
  const startNewThread = shouldStartNewThread_(lead, step);
  if (!startNewThread && lead.threadId) {
    const existingThread = GmailApp.getThreadById(lead.threadId);
    if (existingThread
      && String(existingThread.getId()) === String(lead.threadId)
      && threadContainsEmail_(existingThread, lead.email)) {
      return sendThreadFollowUp_(existingThread, body, htmlBody);
    }
  }

  if (!startNewThread && lead.status === 'waiting') {
    const verifiedThread = findVerifiedSentThread_(lead, sentEmails || []);
    if (verifiedThread) {
      return sendThreadFollowUp_(verifiedThread, body, htmlBody);
    }
    return null;
  }

  return sendNewThreadMessage_(lead, step, subject, body, htmlBody, sentEmails || []);
}

function shouldStartNewThread_(lead, step) {
  if (String(lead.status || '') !== 'waiting') return true;
  return normalizeThreadMode_(step.threadMode, step.step) === 'new';
}

function sendThreadFollowUp_(thread, body, htmlBody) {
  const expectedThreadId = String(thread.getId());
  const draft = htmlBody
    ? thread.createDraftReplyAll(body, { htmlBody: htmlBody })
    : thread.createDraftReplyAll(body);
  const draftThread = threadForDraft_(draft);
  if (!draftThread || String(draftThread.getId()) !== expectedThreadId) {
    draft.deleteDraft();
    throw new Error('Gmail could not prepare this follow-up in the same Gmail thread.');
  }

  const sentMessage = draft.send();
  const sentThread = sentMessage && sentMessage.getThread ? sentMessage.getThread() : null;
  if (!sentThread || String(sentThread.getId()) !== expectedThreadId) {
    throw ambiguousDeliveryError_('Gmail did not keep this follow-up in the same Gmail thread.');
  }
  return sentThread;
}

function sendNewThreadMessage_(lead, step, subject, body, htmlBody, sentEmails) {
  let effectiveSubject = effectiveNewThreadSubject_(subject, step, sentEmails);
  const priorThreadIds = priorThreadIds_(lead, sentEmails);
  let draft = createCampaignDraft_(lead.email, effectiveSubject, body, htmlBody);
  let draftThread = threadForDraft_(draft);

  if (draftThread && priorThreadIds.has(String(draftThread.getId()))) {
    draft.deleteDraft();
    effectiveSubject = disambiguatedNewThreadSubject_(subject, step);
    draft = createCampaignDraft_(lead.email, effectiveSubject, body, htmlBody);
    draftThread = threadForDraft_(draft);
  }

  if (draftThread && priorThreadIds.has(String(draftThread.getId()))) {
    draft.deleteDraft();
    throw new Error('Gmail could not prepare this message as a new Gmail thread.');
  }

  const sentMessage = draft.send();
  const sentThread = sentMessage && sentMessage.getThread ? sentMessage.getThread() : null;
  if (!sentThread || priorThreadIds.has(String(sentThread.getId()))) {
    throw ambiguousDeliveryError_('Gmail did not keep this message in a new Gmail thread.');
  }
  return sentThread;
}

function createCampaignDraft_(recipient, subject, body, htmlBody) {
  return htmlBody
    ? GmailApp.createDraft(recipient, subject, body, { htmlBody: htmlBody })
    : GmailApp.createDraft(recipient, subject, body);
}

function threadForDraft_(draft) {
  const message = draft && draft.getMessage ? draft.getMessage() : null;
  return message && message.getThread ? message.getThread() : null;
}

function priorThreadIds_(lead, sentEmails) {
  const ids = new Set();
  if (lead && lead.threadId) ids.add(String(lead.threadId));
  (sentEmails || []).forEach((email) => {
    if (email.threadId) ids.add(String(email.threadId));
  });
  return ids;
}

function ambiguousDeliveryError_(message) {
  const error = new Error(message);
  error.deliveryAmbiguous = true;
  return error;
}

function effectiveNewThreadSubject_(subject, step, sentEmails) {
  const requested = String(subject || '').trim();
  const normalized = normalizeReplySubject_(requested);
  const duplicate = normalized && (sentEmails || []).some((email) =>
    normalizeReplySubject_(email.subject) === normalized
  );
  return duplicate ? disambiguatedNewThreadSubject_(requested, step) : requested;
}

function disambiguatedNewThreadSubject_(subject, step) {
  const requested = String(subject || '').trim();
  const stepNumber = Number(step && step.step || 1);
  const suffix = ` - Message ${stepNumber}`;
  if (requested.endsWith(suffix)) return requested;
  return requested ? `${requested}${suffix}` : `Message ${stepNumber}`;
}

function findVerifiedSentThread_(lead, sentEmails) {
  const email = String(lead.email || '').trim().toLowerCase();
  const recent = recentSentEmailsForLead_(sentEmails);
  for (const sentEmail of recent) {
    if (sentEmail.threadId) {
      const thread = GmailApp.getThreadById(sentEmail.threadId);
      if (thread
        && String(thread.getId()) === String(sentEmail.threadId)
        && threadMatchesSentEmail_(thread, email, sentEmail.subject)) {
        return thread;
      }
    }
  }

  for (const sentEmail of recent) {
    const subject = safeGmailSearchPhrase_(sentEmail.subject);
    if (!subject) continue;
    const threads = GmailApp.search(`to:${email} subject:"${subject}" newer_than:30d`, 0, 10);
    const verified = threads.filter((thread) => threadMatchesSentEmail_(thread, email, subject));
    if (verified.length === 1) return verified[0];
  }

  return null;
}

function threadMatchesSentEmail_(thread, email, subject) {
  if (!thread || !thread.getFirstMessageSubject || !thread.getMessages) return false;
  if (normalizeReplySubject_(thread.getFirstMessageSubject()) !== normalizeReplySubject_(subject)) return false;
  return threadContainsEmail_(thread, email);
}

function threadContainsEmail_(thread, email) {
  if (!thread || typeof thread.getMessages !== 'function') return false;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  return Boolean(normalizedEmail)
    && thread.getMessages().some((message) => messageContainsEmail_(message, normalizedEmail));
}

function messageContainsEmail_(message, email) {
  if (!message || !email) return false;
  return ['getTo', 'getCc', 'getBcc', 'getFrom'].some((getter) => {
    if (typeof message[getter] !== 'function') return false;
    return String(message[getter]() || '').split(',')
      .some((address) => extractEmail_(address) === email);
  });
}

function isBounceSender_(from, subject, body) {
  const text = `${from || ''}\n${subject || ''}\n${body || ''}`.toLowerCase();
  return /mailer-daemon|postmaster|mail delivery subsystem|delivery status notification|undeliverable|could not be delivered|address not found/.test(text);
}

function findBouncedEmail_(text, candidateEmails) {
  const normalized = String(text || '').toLowerCase();
  for (const email of candidateEmails) {
    if (normalized.includes(email)) return email;
  }
  return '';
}

function isUnsubscribeText_(text) {
  const replyText = extractNewReplyText_(text);
  if (/\b(do not|don't|dont|not)\s+unsubscribe\b/i.test(replyText)) return false;
  return /\b(unsubscribe|remove me|opt out|stop emailing|do not email)\b/i.test(replyText);
}

function extractNewReplyText_(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const kept = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (isQuotedReplyBoundary_(trimmed, kept.length)) break;
    if (/^>/.test(trimmed)) continue;
    kept.push(line);
  }

  return kept.join('\n').trim();
}

function isQuotedReplyBoundary_(line, keptLineCount) {
  if (!line) return false;
  if (/^-{2,}\s*original message\s*-{2,}$/i.test(line)) return true;
  if (/^on .+ wrote:$/i.test(line)) return true;
  if (keptLineCount > 0 && /^(from|sent|to|subject):\s/i.test(line)) return true;
  return false;
}

function isReplyTrackableStatus_(status) {
  return ['sent', 'waiting', 'done', 'replied'].includes(String(status || ''));
}

function sentEmailsByLeadId_(sentEmails) {
  return (sentEmails || []).reduce((byLeadId, email) => {
    const leadId = String(email.leadId || '');
    if (!leadId) return byLeadId;
    byLeadId[leadId] = byLeadId[leadId] || [];
    byLeadId[leadId].push(email);
    return byLeadId;
  }, {});
}

function sentEmailsByEnrollmentId_(sentEmails) {
  return (sentEmails || []).reduce((byEnrollmentId, email) => {
    const enrollmentId = String(email.enrollmentId || '');
    if (!enrollmentId) return byEnrollmentId;
    byEnrollmentId[enrollmentId] = byEnrollmentId[enrollmentId] || [];
    byEnrollmentId[enrollmentId].push(email);
    return byEnrollmentId;
  }, {});
}

function recentSentEmailsForLead_(sentEmails) {
  return (sentEmails || [])
    .filter((email) => email.subject || email.threadId)
    .sort((left, right) => dateValue_(right.sentAt) - dateValue_(left.sentAt))
    .slice(0, 5);
}

function latestSentAt_(lead, sentEmails) {
  const dates = [lead.lastSentAt].concat((sentEmails || []).map((email) => email.sentAt));
  return dates.reduce((latest, value) => {
    const time = dateValue_(value);
    return time > latest ? time : latest;
  }, 0);
}

function normalizeReplySubject_(value) {
  return String(value || '')
    .replace(/^\s*((re|fw|fwd):\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function dateValue_(value) {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function normalizeScheduledAt_(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function normalizeThreadMode_(value, stepNumber) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'new') return 'new';
  if (normalized === 'followup') return 'followup';
  return Number(stepNumber || 1) === 1 ? 'new' : 'followup';
}

function campaignStepsFor_(campaignId, sequence) {
  const targetCampaignId = String(campaignId || 'default');
  return (sequence || [])
    .filter((step) => String(step.campaignId || 'default') === targetCampaignId)
    .sort((left, right) => Number(left.step || 1) - Number(right.step || 1));
}

function getInitialSendAtForCampaign_(campaignId, sequence, fallbackDate) {
  const fallback = fallbackDate instanceof Date ? fallbackDate : new Date(fallbackDate || Date.now());
  const steps = campaignStepsFor_(campaignId, sequence);
  const firstStep = steps.find((step) => Number(step.step || 1) === 1) || steps[0];
  const scheduledAt = firstStep ? normalizeScheduledAt_(firstStep.scheduledAt) : '';
  if (scheduledAt) return scheduledAt;
  return firstStep ? getNextSendAt_(fallback, firstStep) : fallback.toISOString();
}

function rescheduleReadyStepOneLeads_(campaignId, nextSendAt) {
  const scheduledAt = normalizeScheduledAt_(nextSendAt);
  if (!scheduledAt) return { updatedLeads: [], updatedEnrollments: [] };

  const targetCampaignId = String(campaignId || 'default');
  const leads = readObjects_('Leads');
  const enrollments = readObjects_('CampaignEnrollments');
  const enrollmentMode = enrollments.length > 0;
  const rows = enrollmentMode ? enrollments : leads;
  const updatedRows = [];
  let changed = false;
  rows.forEach((row) => {
    if (String(row.campaignId || 'default') !== targetCampaignId) return;
    if (String(row.status || '') !== 'ready') return;
    if (Number(row.currentStep || 1) !== 1) return;

    row.nextSendAt = scheduledAt;
    row.lastActivity = row.lastActivity || 'Scheduled';
    updatedRows.push({ ...row });
    changed = true;
  });

  if (changed) writeObjects_(enrollmentMode ? 'CampaignEnrollments' : 'Leads', rows);
  return {
    updatedLeads: enrollmentMode ? [] : updatedRows,
    updatedEnrollments: enrollmentMode ? updatedRows : []
  };
}

function safeGmailSearchPhrase_(value) {
  return String(value || '').replace(/"/g, '').trim();
}

function getSpreadsheet_() {
  const tenant = ACTIVE_TENANT_CONTEXT || assertExecutionTenantAccess_();
  if (!tenant || !tenant.spreadsheetId) {
    throw new Error('ColdPilot workspace is not available for this account.');
  }
  return SpreadsheetApp.openById(tenant.spreadsheetId);
}

function getSheet_(name) {
  const sheet = getSpreadsheet_().getSheetByName(name);
  if (!sheet) throw new Error(`Missing sheet: ${name}. Run setupDatabase first.`);
  return sheet;
}

function readObjects_(name) {
  const sheet = getSheet_(name);
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  return values.slice(1)
    .filter((row) => row.some((cell) => cell !== ''))
    .map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
}

function writeObjects_(name, objects) {
  const sheet = getSheet_(name);
  const headers = getSheetHeaders_(sheet);
  clearBody_(sheet);
  if (!objects.length) return;
  const rows = objects.map((object) => headers.map((header) => object[header] == null ? '' : object[header]));
  sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
}

function appendObjects_(name, objects) {
  if (!objects.length) return;
  const sheet = getSheet_(name);
  const headers = getSheetHeaders_(sheet);
  const rows = objects.map((object) => headers.map((header) => object[header] == null ? '' : object[header]));
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
}

function getSheetHeaders_(sheet) {
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
    .filter((header) => header !== '');
}

function clearBody_(sheet) {
  const lastRow = sheet.getLastRow();
  const lastColumn = sheet.getLastColumn();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, lastColumn).clearContent();
}

function objectFromSettings_(settings) {
  return Object.fromEntries(settings.map((item) => [item.key, item.value]));
}

function parseLeadAttributes_(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [String(key), item == null ? '' : String(item)]));
  }
  if (!value) return {};
  try {
    const parsed = JSON.parse(String(value));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([key, item]) => [String(key), item == null ? '' : String(item)]));
  } catch (error) {
    return {};
  }
}

function serializeLeadAttributes_(value) {
  return JSON.stringify(parseLeadAttributes_(value));
}

function renderTemplate_(template, lead) {
  const variables = new Map();
  Object.entries(parseLeadAttributes_(lead && lead.attributes)).forEach(([key, value]) => {
    variables.set(String(key).trim().toLowerCase(), value);
  });
  [
    ['firstName', lead && lead.firstName],
    ['company', lead && lead.company],
    ['intro', lead && lead.intro]
  ].forEach(([key, value]) => variables.set(key.toLowerCase(), value == null ? '' : String(value)));

  return String(template || '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, key) =>
    variables.get(String(key).trim().toLowerCase()) || ''
  );
}

function renderMessageBodies_(step, lead) {
  const body = renderTemplate_(step.body, lead);
  if (String(step.messageMode || 'plain') === 'html' && step.htmlBody) {
    return {
      body: body || stripHtml_(renderTemplate_(step.htmlBody, lead)),
      htmlBody: renderTemplate_(step.htmlBody, lead)
    };
  }

  return {
    body: body,
    htmlBody: ''
  };
}

function stripHtml_(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractEmail_(value) {
  const match = String(value || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  return match ? match[0] : '';
}

function getNextSendAt_(sentAt, nextStep) {
  const scheduledAt = normalizeScheduledAt_(nextStep.scheduledAt);
  if (scheduledAt) return scheduledAt;

  const date = new Date(sentAt.getTime());
  const amount = Number(nextStep.delayDays || 0);
  if (String(nextStep.delayUnit || 'days') === 'minutes') {
    date.setUTCMinutes(date.getUTCMinutes() + amount);
  } else {
    date.setUTCDate(date.getUTCDate() + amount);
  }
  return date.toISOString();
}

function getCurrentUserEmail_() {
  return normalizeEmail_(Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail());
}

function assertDashboardRuntime_() {
  if (PUBLIC_UNSUBSCRIBE_ONLY) {
    throw new Error('Access denied. This deployment accepts unsubscribe requests only.');
  }
}

function assertCustomerAccess_() {
  assertDashboardRuntime_();
  const activeEmail = normalizeEmail_(Session.getActiveUser().getEmail());
  if (!activeEmail) {
    throw new Error('Access denied. Sign in with the Google account that was invited to ColdPilot.');
  }

  const adminEmail = getAdminEmail_();
  const tenant = activeEmail === adminEmail
    ? ensureOwnerTenant_()
    : getTenantByEmail_(activeEmail);
  if (!tenant) {
    throw new Error('Access denied. This Google account has not been invited to ColdPilot.');
  }
  if (tenant.status !== 'active') {
    throw new Error('Access revoked. Contact the ColdPilot owner to restore this account.');
  }

  ACTIVE_TENANT_CONTEXT = tenant;
  return tenant;
}

function assertExecutionTenantAccess_() {
  if (ACTIVE_TENANT_CONTEXT) {
    return ACTIVE_TENANT_CONTEXT.status === 'active' ? ACTIVE_TENANT_CONTEXT : null;
  }

  const email = getCurrentUserEmail_();
  if (!email) return null;
  const tenant = email === getAdminEmail_()
    ? ensureOwnerTenant_()
    : getTenantByEmail_(email);
  if (!tenant || tenant.status !== 'active') return null;
  ACTIVE_TENANT_CONTEXT = tenant;
  return tenant;
}

function assertOwnerAccess_() {
  const tenant = assertCustomerAccess_();
  if (tenant.email !== getAdminEmail_()) {
    throw new Error('Access denied. Customer management is available only to the ColdPilot owner.');
  }
  return tenant;
}

function getAdminEmail_() {
  const properties = PropertiesService.getScriptProperties();
  const stored = String((properties.getProperties()[ADMIN_EMAIL_PROPERTY]) || '').trim().toLowerCase();
  if (stored) return stored;

  const ownerEmail = String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
  if (!ownerEmail) throw new Error('ColdPilot owner could not be verified.');

  properties.setProperty(ADMIN_EMAIL_PROPERTY, ownerEmail);
  return ownerEmail;
}

function configureSaasOwner_() {
  const activeEmail = normalizeEmail_(Session.getActiveUser().getEmail());
  const effectiveEmail = normalizeEmail_(Session.getEffectiveUser().getEmail());
  if (!activeEmail || activeEmail !== effectiveEmail) {
    throw new Error('Run configureSaasOwner from the Apps Script editor while signed in as the owner.');
  }

  const properties = PropertiesService.getScriptProperties();
  const existingAdmin = normalizeEmail_(properties.getProperties()[ADMIN_EMAIL_PROPERTY]);
  if (existingAdmin && existingAdmin !== activeEmail) {
    throw new Error('ColdPilot already has a different owner configured.');
  }
  properties.setProperty(ADMIN_EMAIL_PROPERTY, activeEmail);
  ACTIVE_TENANT_CONTEXT = null;
  return ensureOwnerTenant_();
}

function ensureOwnerTenant_() {
  const adminEmail = getAdminEmail_();
  const existing = getTenantByEmail_(adminEmail);
  if (existing) return existing;

  const now = new Date().toISOString();
  return saveTenant_({
    tenantId: 'owner',
    email: adminEmail,
    status: 'active',
    spreadsheetId: SPREADSHEET_ID,
    createdAt: now,
    updatedAt: now,
    revokedAt: '',
    role: 'owner'
  });
}

function getTenantByEmail_(email) {
  const normalizedEmail = normalizeEmail_(email);
  if (!normalizedEmail) return null;
  const raw = PropertiesService.getScriptProperties().getProperties()[tenantPropertyKey_(normalizedEmail)];
  if (!raw) return null;
  try {
    const tenant = JSON.parse(raw);
    tenant.email = normalizeEmail_(tenant.email || normalizedEmail);
    tenant.status = tenant.status === 'revoked' ? 'revoked' : 'active';
    return tenant;
  } catch (error) {
    return null;
  }
}

function getTenantById_(tenantId) {
  const targetId = String(tenantId || '').trim();
  if (!targetId) return null;
  return listTenants_().find((tenant) => String(tenant.tenantId) === targetId) || null;
}

function listTenants_() {
  const properties = PropertiesService.getScriptProperties().getProperties();
  return Object.keys(properties)
    .filter((key) => key.startsWith(TENANT_PROPERTY_PREFIX))
    .map((key) => {
      try {
        return JSON.parse(properties[key]);
      } catch (error) {
        return null;
      }
    })
    .filter((tenant) => tenant && tenant.email && tenant.spreadsheetId)
    .map((tenant) => ({
      ...tenant,
      email: normalizeEmail_(tenant.email),
      status: tenant.status === 'revoked' ? 'revoked' : 'active'
    }));
}

function saveTenant_(tenant) {
  const normalizedEmail = normalizeEmail_(tenant && tenant.email);
  if (!normalizedEmail) throw new Error('A valid customer email is required.');
  const record = {
    ...tenant,
    email: normalizedEmail,
    status: tenant.status === 'revoked' ? 'revoked' : 'active'
  };
  PropertiesService.getScriptProperties().setProperty(
    tenantPropertyKey_(normalizedEmail),
    JSON.stringify(record)
  );
  return record;
}

function tenantPropertyKey_(email) {
  return `${TENANT_PROPERTY_PREFIX}${normalizeEmail_(email)}`;
}

function normalizeEmail_(value) {
  return String(value || '').trim().toLowerCase();
}

function withTenantContext_(tenant, callback) {
  const previous = ACTIVE_TENANT_CONTEXT;
  ACTIVE_TENANT_CONTEXT = tenant;
  try {
    return callback();
  } finally {
    ACTIVE_TENANT_CONTEXT = previous;
  }
}
