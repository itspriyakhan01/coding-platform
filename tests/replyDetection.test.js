const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function scriptPropertiesStub(properties = new Map(), events = []) {
  return {
    getScriptProperties: () => ({
      setProperty: (key, value) => {
        properties.set(String(key), String(value));
        events.push({ type: 'set', key: String(key) });
      },
      deleteProperty: (key) => {
        properties.delete(String(key));
        events.push({ type: 'delete', key: String(key) });
      },
      getProperties: () => Object.fromEntries(properties)
    })
  };
}

function loadCode(overrides = {}, options = {}) {
  const context = {
    console,
    Utilities: {
      getUuid: () => 'test-uuid',
      computeHmacSha256Signature: (value, key) => Array.from(
        crypto.createHmac('sha256', String(key)).update(String(value)).digest()
      )
    },
    GmailApp: {
      getThreadById: () => null,
      search: () => []
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => true,
        waitLock: () => {},
        releaseLock: () => {}
      })
    },
    PropertiesService: scriptPropertiesStub(),
    Session: {
      getActiveUser: () => ({ getEmail: () => 'sender@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => 'sender@example.com' })
    },
    ...overrides
  };

  let source = fs.readFileSync('coldpilot-app/Code.gs', 'utf8');
  if (options.publicUnsubscribeOnly) {
    source = source.replace(
      'const PUBLIC_UNSUBSCRIBE_ONLY = false;',
      'const PUBLIC_UNSUBSCRIBE_ONLY = true;'
    );
  }

  vm.createContext(context);
  vm.runInContext(source, context);
  return context;
}

function codeSource() {
  return fs.readFileSync('coldpilot-app/Code.gs', 'utf8');
}

function migrationHarness({ leads, campaigns, enrollments }) {
  const writes = {};
  const appends = {};
  let enrollmentRows = (enrollments || []).map((row) => ({ ...row }));
  const context = loadCode();

  context.readObjects_ = (name) => {
    const tables = {
      Leads: leads,
      Campaigns: campaigns || [{ campaignId: 'default', name: 'Default Campaign' }],
      CampaignEnrollments: enrollmentRows
    };
    return (tables[name] || []).map((row) => ({ ...row }));
  };
  context.writeObjects_ = (name, rows) => {
    writes[name] = rows.map((row) => ({ ...row }));
    if (name === 'CampaignEnrollments') enrollmentRows = writes[name].map((row) => ({ ...row }));
  };
  context.appendObjects_ = (name, rows) => {
    appends[name] = (appends[name] || []).concat(rows.map((row) => ({ ...row })));
    if (name === 'CampaignEnrollments') enrollmentRows = enrollmentRows.concat(rows.map((row) => ({ ...row })));
  };

  return { context, writes, appends, getEnrollments: () => enrollmentRows.map((row) => ({ ...row })) };
}

function message({ from = 'Alex <alex@example.com>', subject = 'Re: quick idea', body, date }) {
  return {
    getFrom: () => from,
    getSubject: () => subject,
    getPlainBody: () => body,
    getDate: () => new Date(date)
  };
}

function thread(id, messages) {
  return {
    getId: () => id,
    getMessages: () => messages
  };
}

function htmlServiceStub(outputs) {
  return {
    createHtmlOutput: (html) => {
      outputs.push(html);
      return {
        getContent: () => html,
        setTitle: () => ({
          setXFrameOptionsMode: () => ({})
        })
      };
    },
    createTemplateFromFile: () => ({
      evaluate: () => ({
        setTitle: () => ({
          setXFrameOptionsMode: () => ({})
        })
      })
    }),
    XFrameOptionsMode: {
      ALLOWALL: 'ALLOWALL'
    }
  };
}

test('enrollment schema links campaign state and message history', () => {
  const source = codeSource();

  assert.match(source, /name:\s*'CampaignEnrollments'/);
  assert.match(source, /headers:\s*\['enrollmentId',\s*'leadId',\s*'campaignId'/);
  assert.match(source, /name:\s*'Replies'[\s\S]*?'enrollmentId'[\s\S]*?'campaignId'/);
  assert.match(source, /name:\s*'SentEmails'[\s\S]*?'enrollmentId'[\s\S]*?'campaignId'/);
});

test('dynamic attributes are part of the lead schema and persist as JSON', () => {
  const source = codeSource();
  const { appends } = runImportLeads({
    leads: [{
      email: 'elena@example.com',
      firstName: 'Elena',
      company: 'BrightPath',
      attributes: {
        'Email Address': 'elena@example.com',
        'First Name': 'Elena',
        Position: 'VP of Sales',
        'Recent News': 'Promoted Elena to VP of Sales'
      }
    }],
    sequence: []
  });

  assert.match(source, /headers:\s*\[[^\]]*'attributes'/);
  assert.equal(typeof appends.Leads[0].attributes, 'string');
  assert.deepEqual(JSON.parse(appends.Leads[0].attributes), {
    'Email Address': 'elena@example.com',
    'First Name': 'Elena',
    Position: 'VP of Sales',
    'Recent News': 'Promoted Elena to VP of Sales'
  });
});

test('dynamic attribute placeholders match header capitalization and blank missing values', () => {
  const context = loadCode();
  const lead = {
    firstName: 'Elena',
    company: 'BrightPath',
    intro: '',
    attributes: JSON.stringify({
      'First Name': 'Elena',
      Position: 'VP of Sales',
      'Recent News': 'Promoted Elena to VP of Sales'
    })
  };

  const rendered = context.renderTemplate_(
    'Hi {{FIRST NAME}} / {{firstName}} at {{company}}. Role: {{position}}. News: {{Recent News}}. Missing: {{Phone Number}}',
    lead
  );

  assert.equal(
    rendered,
    'Hi Elena / Elena at BrightPath. Role: VP of Sales. News: Promoted Elena to VP of Sales. Missing: '
  );
});

test('dynamic attributes render in plain and HTML message bodies', () => {
  const context = loadCode();
  const lead = {
    attributes: JSON.stringify({ Position: 'VP of Sales', 'Recent News': 'Promoted this week' })
  };
  const plain = context.renderMessageBodies_({
    messageMode: 'plain',
    body: 'Role: {{Position}}; {{Missing}}'
  }, lead);
  const html = context.renderMessageBodies_({
    messageMode: 'html',
    body: '',
    htmlBody: '<strong>{{POSITION}}</strong><p>{{recent news}}</p>'
  }, lead);

  assert.equal(plain.body, 'Role: VP of Sales; ');
  assert.equal(plain.htmlBody, '');
  assert.equal(html.htmlBody, '<strong>VP of Sales</strong><p>Promoted this week</p>');
  assert.match(html.body, /VP of Sales/);
});

test('legacy campaign state migrates to one enrollment without duplication', () => {
  const lead = {
    id: 'lead-1',
    campaignId: 'default',
    status: 'waiting',
    currentStep: 3,
    lastActivity: 'Sent step 2',
    lastSentAt: '2026-07-10T10:00:00.000Z',
    nextSendAt: '2026-07-12T10:00:00.000Z',
    completedAt: '',
    threadId: 'thread-1',
    sendClaimId: '',
    sendClaimedAt: ''
  };
  const { context, writes, getEnrollments } = migrationHarness({ leads: [lead], enrollments: [] });

  context.migrateLegacyEnrollments_();
  context.migrateLegacyEnrollments_();

  const migrated = getEnrollments();
  assert.equal(writes.CampaignEnrollments, undefined);
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].enrollmentId, 'legacy-lead-1-default');
  assert.equal(migrated[0].leadId, 'lead-1');
  assert.equal(migrated[0].campaignId, 'default');
  assert.equal(migrated[0].status, 'waiting');
  assert.equal(migrated[0].currentStep, 3);
  assert.equal(migrated[0].nextSendAt, '2026-07-12T10:00:00.000Z');
  assert.equal(migrated[0].threadId, 'thread-1');
});

test('legacy migration appends missing rows without rewriting active enrollments', () => {
  const active = {
    enrollmentId: 'existing-enrollment',
    leadId: 'existing-lead',
    campaignId: 'default',
    status: 'sending',
    sendClaimId: 'live-claim'
  };
  const lead = {
    id: 'new-lead',
    campaignId: 'default',
    status: 'ready',
    currentStep: 1
  };
  const { context, writes, appends } = migrationHarness({ leads: [lead], enrollments: [active] });

  context.migrateLegacyEnrollments_();

  assert.equal(writes.CampaignEnrollments, undefined);
  assert.equal(appends.CampaignEnrollments.length, 1);
  assert.equal(appends.CampaignEnrollments[0].enrollmentId, 'legacy-new-lead-default');
});

function runSync({
  leads,
  enrollments = [],
  campaigns = [],
  replies = [],
  sentEmails = [],
  threadsById = {},
  searchResults = {}
}) {
  const writes = {};
  const appends = {};
  let enrollmentRows = enrollments.map((row) => ({ ...row }));
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.syncBounces_ = () => new Set();
  context.readObjects_ = (name) => {
    const tables = {
      Leads: leads,
      CampaignEnrollments: enrollmentRows,
      Campaigns: campaigns,
      Replies: replies,
      SentEmails: sentEmails
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
    if (name === 'CampaignEnrollments') enrollmentRows = writes[name].map((item) => ({ ...item }));
  };
  context.appendObjects_ = (name, objects) => {
    appends[name] = (appends[name] || []).concat(objects.map((item) => ({ ...item })));
  };
  context.addSuppression_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.GmailApp = {
    getThreadById: (id) => threadsById[id] || null,
    search: (query) => searchResults[query] || []
  };

  context.syncReplies();
  return { writes, appends, enrollments: enrollmentRows };
}

function runDeleteLeads({ leads, leadIds, enrollments = [] }) {
  const writes = {};
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.readObjects_ = (name) => {
    const tables = {
      Leads: leads,
      CampaignEnrollments: enrollments
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };

  const result = JSON.parse(JSON.stringify(context.deleteLeads(leadIds)));
  return { result, writes };
}

function runDeleteLeadsWithoutBootstrap({ leads, leadIds, enrollments = [] }) {
  const writes = {};
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => {
    throw new Error('deleteLeads should not reload the full dashboard');
  };
  context.readObjects_ = (name) => {
    const tables = {
      Leads: leads,
      CampaignEnrollments: enrollments
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };

  const result = JSON.parse(JSON.stringify(context.deleteLeads(leadIds)));
  return { result, writes };
}

function runAssignCampaignWithoutBootstrap({
  leads,
  sequence = [],
  enrollments = [],
  campaigns = [{ campaignId: 'default', name: 'Default Campaign' }],
  campaignId = 'default',
  suppression = []
}) {
  const writes = {};
  const appends = {};
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => {
    throw new Error('assignCampaignToLeads should not reload the full dashboard');
  };
  context.readObjects_ = (name) => {
    const tables = {
      Campaigns: campaigns,
      SequenceSteps: sequence,
      Leads: leads,
      CampaignEnrollments: enrollments,
      SuppressionList: suppression
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };
  context.appendObjects_ = (name, objects) => {
    appends[name] = (appends[name] || []).concat(objects.map((item) => ({ ...item })));
  };

  const result = JSON.parse(JSON.stringify(context.assignCampaignToLeads(['lead-1'], campaignId)));
  return { result, writes, appends };
}

function runSaveSettingsWithoutBootstrap() {
  const writes = {};
  const context = loadCode();
  let settings = [{ key: 'unsubscribeBaseUrl', value: '' }];

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => {
    throw new Error('saveSettings should not reload the full dashboard');
  };
  context.readObjects_ = (name) => {
    if (name === 'Settings') return settings.map((item) => ({ ...item }));
    return [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
    if (name === 'Settings') settings = writes[name].map((item) => ({ ...item }));
  };
  context.appendObjects_ = (name, objects) => {
    writes[name] = (writes[name] || []).concat(objects.map((item) => ({ ...item })));
    if (name === 'Settings') settings = writes[name].map((item) => ({ ...item }));
  };

  const result = JSON.parse(JSON.stringify(context.saveSettings({ unsubscribeBaseUrl: 'https://example.com/unsub' })));
  return { result, writes };
}

function renderFooter({ settings = {}, body = 'Body', htmlBody = '<p>Body</p>' } = {}) {
  const context = loadCode({
    ScriptApp: {
      getService: () => ({
        getUrl: () => ''
      })
    }
  });
  context.getGlobalUnsubscribeUrl_ = () => '';

  return context.appendComplianceFooter_(
    { id: 'lead-1', email: 'alex@example.com' },
    body,
    htmlBody,
    settings
  );
}

function runImportLeads({ leads, sequence }) {
  const appends = {};
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.readObjects_ = (name) => {
    const tables = {
      Campaigns: [{ campaignId: 'default', name: 'Default Campaign' }],
      SequenceSteps: sequence,
      SuppressionList: []
    };
    return tables[name] || [];
  };
  context.appendObjects_ = (name, objects) => {
    appends[name] = (appends[name] || []).concat(objects.map((item) => ({ ...item })));
  };

  const result = context.importLeads(leads, 'default');
  return { result, appends };
}

function runSaveCampaignSequence({ leads, sequence, enrollments = [] }) {
  const writes = {};
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.upsertCampaign_ = () => ({ campaignId: 'default', name: 'Default Campaign' });
  context.readObjects_ = (name) => {
    const tables = {
      Campaigns: [{ campaignId: 'default', name: 'Default Campaign' }],
      SequenceSteps: [],
      Leads: leads,
      CampaignEnrollments: enrollments
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };

  const result = context.saveCampaignSequence('default', 'Default Campaign', sequence);
  return { result, writes };
}

function runSaveAutomaticCampaign({ leads = [], sequence = [], existingTriggers = [] } = {}) {
  const writes = {};
  const createdTriggers = [];
  const deletedTriggers = [];
  const context = loadCode({
    ScriptApp: {
      getProjectTriggers: () => existingTriggers,
      deleteTrigger: (trigger) => deletedTriggers.push(trigger),
      newTrigger: (handler) => ({
        timeBased: () => ({
          everyMinutes: (minutes) => ({
            create: () => createdTriggers.push({ handler, minutes })
          })
        })
      })
    }
  });

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.upsertCampaign_ = () => ({
    campaignId: 'default',
    name: 'Default Campaign',
    automationStatus: 'automatic'
  });
  context.readObjects_ = (name) => {
    const tables = {
      Campaigns: [{ campaignId: 'default', name: 'Default Campaign' }],
      Settings: [],
      SequenceSteps: [],
      Leads: leads
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };
  context.appendObjects_ = (name, objects) => {
    writes[name] = (writes[name] || []).concat(objects.map((item) => ({ ...item })));
  };

  context.saveCampaignSequence('default', 'Default Campaign', sequence, 'automatic');
  return { createdTriggers, deletedTriggers, writes };
}

function runCreateCampaign({ existingSteps = [] } = {}) {
  const writes = {};
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.upsertCampaign_ = () => ({ campaignId: 'new-campaign', name: 'New Campaign' });
  context.readObjects_ = (name) => {
    const tables = {
      SequenceSteps: existingSteps
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };

  const result = context.createCampaign('New Campaign');
  return { result, writes };
}

function runDeleteCampaignWithEnrollments({ enrollments }) {
  const writes = {};
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.readObjects_ = (name) => {
    const tables = {
      Campaigns: [
        { campaignId: 'default', name: 'Default Campaign' },
        { campaignId: 'campaign-a', name: 'Campaign A' }
      ],
      SequenceSteps: [
        { campaignId: 'default', step: 1 },
        { campaignId: 'campaign-a', step: 1 }
      ],
      Leads: [{ id: 'lead-1', email: 'alex@example.com' }],
      CampaignEnrollments: enrollments
    };
    return (tables[name] || []).map((row) => ({ ...row }));
  };
  context.writeObjects_ = (name, rows) => {
    writes[name] = rows.map((row) => ({ ...row }));
  };

  context.deleteCampaign('campaign-a');
  return writes;
}

function runSendDueBatch({ campaigns, leads, automatedOnly = false, sendError = null }) {
  const writes = {};
  const appends = {};
  const context = loadCode({
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {},
        releaseLock: () => {}
      })
    },
    ScriptApp: {
      getService: () => ({
        getUrl: () => ''
      })
    }
  });

  context.ensureDatabase_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => {
    const tables = {
      Settings: [{ key: 'dailyCap', value: '25' }],
      Leads: leads,
      Campaigns: campaigns,
      SequenceSteps: campaigns.map((campaign) => ({
        campaignId: campaign.campaignId,
        step: 1,
        delayDays: 0,
        delayUnit: 'days',
        subject: 'Hello {{firstName}}',
        body: 'Hi {{firstName}}',
        threadMode: 'new'
      })),
      SuppressionList: []
    };
    return tables[name] || [];
  };
  context.writeObjects_ = (name, objects) => {
    writes[name] = objects.map((item) => ({ ...item }));
  };
  context.appendObjects_ = (name, objects) => {
    appends[name] = (appends[name] || []).concat(objects.map((item) => ({ ...item })));
  };
  context.sendCampaignMessage_ = () => {
    if (sendError) throw sendError;
    return { getId: () => 'thread-1' };
  };
  context.getBootstrapData = () => ({ ok: true });

  const result = context.sendDueBatch(10, { automatedOnly });
  return { result, writes, appends };
}

function runEnrollmentSendBatch({ enrollments, campaigns }) {
  const writes = {};
  const appends = {};
  let enrollmentRows = enrollments.map((row) => ({ ...row }));
  const leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    firstName: 'Alex',
    company: 'Acme',
    intro: 'Intro'
  }];
  const context = loadCode({
    ScriptApp: {
      getService: () => ({ getUrl: () => '' })
    }
  });

  context.ensureDatabase_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.getBootstrapData = () => ({ ok: true });
  context.readObjects_ = (name) => {
    const tables = {
      Settings: [{ key: 'dailyCap', value: '25' }],
      Leads: leads,
      CampaignEnrollments: enrollmentRows,
      Campaigns: campaigns,
      SequenceSteps: campaigns.map((campaign) => ({
        campaignId: campaign.campaignId,
        step: 1,
        delayDays: 0,
        delayUnit: 'days',
        subject: `Hello from ${campaign.campaignId}`,
        body: 'Hi {{firstName}}',
        threadMode: 'new'
      })),
      SentEmails: [],
      SuppressionList: []
    };
    return (tables[name] || []).map((row) => ({ ...row }));
  };
  context.writeObjects_ = (name, rows) => {
    writes[name] = rows.map((row) => ({ ...row }));
    if (name === 'CampaignEnrollments') enrollmentRows = writes[name].map((row) => ({ ...row }));
  };
  context.appendObjects_ = (name, rows) => {
    appends[name] = (appends[name] || []).concat(rows.map((row) => ({ ...row })));
  };
  context.sendCampaignMessage_ = (deliveryLead) => ({
    getId: () => `thread-${deliveryLead.campaignId}`,
    getFirstMessageSubject: () => `Hello from ${deliveryLead.campaignId}`
  });

  context.sendDueBatch(10);
  return { writes, appends, enrollments: enrollmentRows };
}

function guardedClaimHarness({ leads, campaigns, sequence, enrollments = [] }) {
  let leadRows = leads.map((row) => ({ ...row }));
  let campaignRows = campaigns.map((row) => ({ ...row }));
  let sequenceRows = sequence.map((row) => ({ ...row }));
  let enrollmentRows = enrollments.map((row) => ({ ...row }));
  const context = loadCode({
    ScriptApp: {
      getService: () => ({ getUrl: () => '' })
    }
  });

  context.ensureDatabase_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => {
    const tables = {
      Settings: [{ key: 'includeUnsubscribeFooter', value: 'false' }],
      Leads: leadRows,
      CampaignEnrollments: enrollmentRows,
      Campaigns: campaignRows,
      SequenceSteps: sequenceRows,
      SentEmails: [],
      SuppressionList: []
    };
    return (tables[name] || []).map((row) => ({ ...row }));
  };
  context.writeObjects_ = (name, rows) => {
    const copy = rows.map((row) => ({ ...row }));
    if (name === 'Leads') leadRows = copy;
    if (name === 'CampaignEnrollments') enrollmentRows = copy;
  };

  return {
    context,
    claims: (limit = 10, options) => context.claimDueSends_(limit, options),
    leads: () => leadRows.map((row) => ({ ...row })),
    enrollments: () => enrollmentRows.map((row) => ({ ...row })),
    setLeads: (rows) => { leadRows = rows.map((row) => ({ ...row })); },
    setCampaigns: (rows) => { campaignRows = rows.map((row) => ({ ...row })); },
    setSequence: (rows) => { sequenceRows = rows.map((row) => ({ ...row })); }
  };
}

function runUnsubscribeMutation({ leads, enrollments }) {
  const writes = {};
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.readObjects_ = (name) => {
    const tables = {
      Leads: leads,
      CampaignEnrollments: enrollments
    };
    return (tables[name] || []).map((row) => ({ ...row }));
  };
  context.writeObjects_ = (name, rows) => {
    writes[name] = rows.map((row) => ({ ...row }));
  };
  context.addSuppression_ = () => {};
  const result = context.handleUnsubscribe_('lead-1');
  return { result, writes };
}

test('syncReplies records replies for done leads after the final campaign step', () => {
  const inbound = message({
    body: 'Sure, send details.',
    date: '2026-07-09T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'done',
    lastSentAt: '2026-07-09T10:00:00.000Z',
    completedAt: '2026-07-09T10:00:00.000Z',
    threadId: 'thread-1'
  };

  const { writes, appends } = runSync({
    leads: [lead],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [inbound])]
    }
  });

  assert.equal(writes.Leads[0].status, 'replied');
  assert.match(writes.Leads[0].lastActivity, /Reply detected/);
  assert.equal(appends.Replies.length, 1);
  assert.equal(appends.Replies[0].leadId, 'lead-1');
});

test('syncReplies accepts a send-as alias reply from the exact stored thread', () => {
  const inbound = message({
    from: 'Team Zenithub <team@zenithub.xyz>',
    subject: 'Re: ColdPilot smoke',
    body: 'Interested, please send the details.',
    date: '2026-07-10T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'teamzenithub@gmail.com',
    status: 'done',
    lastSentAt: '2026-07-10T10:00:00.000Z',
    threadId: 'thread-1'
  };

  const { writes, appends } = runSync({
    leads: [lead],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [inbound])]
    }
  });

  assert.equal(writes.Leads[0].status, 'replied');
  assert.equal(appends.Replies.length, 1);
  assert.match(appends.Replies[0].from, /team@zenithub\.xyz/);
});

test('syncReplies never records a mailer-daemon notice as a thread reply', () => {
  const failureNotice = message({
    from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
    subject: 'Delivery Status Notification (Failure)',
    body: 'Address not found.',
    date: '2026-07-10T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'teamzenithub@gmail.com',
    status: 'done',
    lastSentAt: '2026-07-10T10:00:00.000Z',
    threadId: 'thread-1'
  };

  const { writes, appends } = runSync({
    leads: [lead],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [failureNotice])]
    }
  });

  assert.equal(writes.Leads, undefined);
  assert.equal(appends.Replies, undefined);
});

test('normal reply preserves an active sequence when campaign stopOnReply is false', () => {
  const inbound = message({
    body: 'Yes, send the details.',
    date: '2026-07-10T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'alex@example.com',
    campaignId: 'broadcast',
    status: 'waiting',
    currentStep: 3,
    nextSendAt: '2026-07-12T10:00:00.000Z',
    completedAt: '',
    lastSentAt: '2026-07-10T10:00:00.000Z',
    threadId: 'thread-1'
  };

  const { writes, appends } = runSync({
    campaigns: [{ campaignId: 'broadcast', stopOnReply: false }],
    leads: [lead],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [inbound])]
    }
  });

  assert.equal(writes.Leads[0].status, 'waiting');
  assert.equal(writes.Leads[0].currentStep, 3);
  assert.equal(writes.Leads[0].nextSendAt, '2026-07-12T10:00:00.000Z');
  assert.equal(writes.Leads[0].completedAt, '');
  assert.match(writes.Leads[0].lastActivity, /sequence continues/i);
  assert.equal(appends.Replies.length, 1);
});

test('normal reply stops only the matching campaign enrollment', () => {
  const inbound = message({
    subject: 'Re: Campaign A',
    body: 'Yes, tell me more.',
    date: '2026-07-10T10:05:00.000Z'
  });
  const { enrollments, appends } = runSync({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    campaigns: [
      { campaignId: 'a', stopOnReply: true },
      { campaignId: 'b', stopOnReply: true }
    ],
    enrollments: [
      {
        enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a',
        status: 'waiting', currentStep: 2, threadId: 'thread-a',
        lastSentAt: '2026-07-10T10:00:00.000Z', nextSendAt: '2026-07-12T10:00:00.000Z'
      },
      {
        enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b',
        status: 'waiting', currentStep: 3, threadId: 'thread-b',
        lastSentAt: '2026-07-10T09:00:00.000Z', nextSendAt: '2026-07-13T10:00:00.000Z'
      }
    ],
    sentEmails: [
      { leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a', threadId: 'thread-a', subject: 'Campaign A', sentAt: '2026-07-10T10:00:00.000Z' },
      { leadId: 'lead-1', enrollmentId: 'e-b', campaignId: 'b', threadId: 'thread-b', subject: 'Campaign B', sentAt: '2026-07-10T09:00:00.000Z' }
    ],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-a', [inbound])]
    }
  });

  const campaignA = enrollments.find((row) => row.enrollmentId === 'e-a');
  const campaignB = enrollments.find((row) => row.enrollmentId === 'e-b');
  assert.equal(campaignA.status, 'replied');
  assert.equal(campaignA.nextSendAt, '');
  assert.equal(campaignB.status, 'waiting');
  assert.equal(campaignB.currentStep, 3);
  assert.equal(campaignB.nextSendAt, '2026-07-13T10:00:00.000Z');
  assert.equal(appends.Replies[0].enrollmentId, 'e-a');
  assert.equal(appends.Replies[0].campaignId, 'a');
});

test('unsubscribe reply stops every enrollment for the email', () => {
  const inbound = message({
    subject: 'Re: Campaign A',
    body: 'Please unsubscribe me.',
    date: '2026-07-10T10:05:00.000Z'
  });
  const { enrollments } = runSync({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    campaigns: [
      { campaignId: 'a', stopOnReply: false },
      { campaignId: 'b', stopOnReply: false }
    ],
    enrollments: [
      { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'waiting', threadId: 'thread-a', lastSentAt: '2026-07-10T10:00:00.000Z', nextSendAt: '2026-07-12T10:00:00.000Z' },
      { enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b', status: 'waiting', threadId: 'thread-b', lastSentAt: '2026-07-10T09:00:00.000Z', nextSendAt: '2026-07-13T10:00:00.000Z' }
    ],
    sentEmails: [
      { leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a', threadId: 'thread-a', subject: 'Campaign A', sentAt: '2026-07-10T10:00:00.000Z' }
    ],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-a', [inbound])]
    }
  });

  assert.deepEqual(enrollments.map((row) => row.status), ['unsubscribed', 'unsubscribed']);
  assert.deepEqual(enrollments.map((row) => row.nextSendAt), ['', '']);
});

test('unsubscribe after an earlier reply still stops every enrollment', () => {
  const inbound = message({
    subject: 'Re: Campaign A',
    body: 'Actually, unsubscribe me.',
    date: '2026-07-10T10:10:00.000Z'
  });
  const { enrollments } = runSync({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    campaigns: [{ campaignId: 'a', stopOnReply: true }, { campaignId: 'b', stopOnReply: false }],
    enrollments: [
      { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'replied', threadId: 'thread-a', lastSentAt: '2026-07-10T10:00:00.000Z' },
      { enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b', status: 'waiting', threadId: 'thread-b', lastSentAt: '2026-07-10T09:00:00.000Z', nextSendAt: '2026-07-13T10:00:00.000Z' }
    ],
    replies: [{ id: 'reply-a', leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a' }],
    sentEmails: [
      { leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a', threadId: 'thread-a', subject: 'Campaign A', sentAt: '2026-07-10T10:00:00.000Z' }
    ],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-a', [inbound])]
    }
  });

  assert.deepEqual(enrollments.map((row) => row.status), ['unsubscribed', 'unsubscribed']);
});

test('unsubscribe reply always stops matching rows when campaign stopOnReply is false', () => {
  const inbound = message({
    body: 'Please unsubscribe me.',
    date: '2026-07-10T10:05:00.000Z'
  });
  const leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    campaignId: 'broadcast',
    status: 'waiting',
    currentStep: 3,
    nextSendAt: '2026-07-12T10:00:00.000Z',
    lastSentAt: '2026-07-10T10:00:00.000Z',
    threadId: 'thread-1'
  }, {
    id: 'lead-duplicate',
    email: 'alex@example.com',
    campaignId: 'broadcast',
    status: 'ready',
    currentStep: 1,
    nextSendAt: '2026-07-11T10:00:00.000Z'
  }];

  const { writes } = runSync({
    campaigns: [{ campaignId: 'broadcast', stopOnReply: false }],
    leads: leads,
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [inbound])]
    }
  });

  assert.deepEqual(writes.Leads.map((lead) => lead.status), ['unsubscribed', 'unsubscribed']);
  assert.deepEqual(writes.Leads.map((lead) => lead.nextSendAt), ['', '']);
});

test('ColdPilot inbox reply preserves the sequence when campaign stopOnReply is false', () => {
  let leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    campaignId: 'broadcast',
    status: 'waiting',
    currentStep: 4,
    nextSendAt: '2026-07-14T10:00:00.000Z',
    completedAt: ''
  }];
  const sent = [];
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => {
    const tables = {
      Replies: [{ id: 'reply-1', leadId: 'lead-1', subject: 'Re: hello', threadId: 'thread-1' }],
      Leads: leads,
      Campaigns: [{ campaignId: 'broadcast', stopOnReply: false }]
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };
  context.writeObjects_ = (name, objects) => {
    if (name === 'Leads') leads = objects.map((lead) => ({ ...lead }));
  };
  context.appendObjects_ = (name, objects) => {
    if (name === 'SentEmails') sent.push(...objects.map((item) => ({ ...item })));
  };
  context.getReplyThread_ = () => ({ reply: () => {} });

  context.sendInboxReply('reply-1', 'Thanks for the reply.');

  assert.equal(leads[0].status, 'waiting');
  assert.equal(leads[0].currentStep, 4);
  assert.equal(leads[0].nextSendAt, '2026-07-14T10:00:00.000Z');
  assert.match(leads[0].lastActivity, /sequence continues/i);
  assert.equal(sent.length, 1);
});

test('ColdPilot inbox reply updates only its linked campaign enrollment', () => {
  let enrollments = [
    { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'waiting', currentStep: 2, nextSendAt: '2026-07-12T10:00:00.000Z' },
    { enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b', status: 'waiting', currentStep: 3, nextSendAt: '2026-07-13T10:00:00.000Z' }
  ];
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => {
    const tables = {
      Replies: [{ id: 'reply-1', leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a', subject: 'Re: hello', threadId: 'thread-a' }],
      Leads: [{ id: 'lead-1', email: 'alex@example.com' }],
      CampaignEnrollments: enrollments,
      Campaigns: [{ campaignId: 'a', stopOnReply: true }, { campaignId: 'b', stopOnReply: true }]
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };
  context.writeObjects_ = (name, objects) => {
    if (name === 'CampaignEnrollments') enrollments = objects.map((row) => ({ ...row }));
  };
  context.appendObjects_ = () => {};
  context.getReplyThread_ = () => ({ reply: () => {} });

  context.sendInboxReply('reply-1', 'Thanks for the reply.');

  assert.equal(enrollments[0].status, 'replied');
  assert.equal(enrollments[0].nextSendAt, '');
  assert.equal(enrollments[1].status, 'waiting');
  assert.equal(enrollments[1].currentStep, 3);
  assert.equal(enrollments[1].nextSendAt, '2026-07-13T10:00:00.000Z');
});

test('ColdPilot inbox reply does not hold the spreadsheet lock while Gmail sends', () => {
  let lockHeld = false;
  let gmailSawUnlocked = false;
  let leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    campaignId: 'default',
    status: 'waiting'
  }];
  const context = loadCode({
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          lockHeld = true;
          return true;
        },
        waitLock: () => {
          lockHeld = true;
        },
        releaseLock: () => {
          lockHeld = false;
        }
      })
    }
  });
  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => {
    const tables = {
      Replies: [{ id: 'reply-1', leadId: 'lead-1', subject: 'Re: hello', threadId: 'thread-1' }],
      Leads: leads,
      CampaignEnrollments: [],
      Campaigns: [{ campaignId: 'default', stopOnReply: true }]
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };
  context.writeObjects_ = (name, rows) => {
    if (name === 'Leads') leads = rows.map((row) => ({ ...row }));
  };
  context.appendObjects_ = () => {};
  context.getReplyThread_ = () => ({
    reply: () => {
      gmailSawUnlocked = !lockHeld;
    }
  });

  context.sendInboxReply('reply-1', 'Thanks for the reply.');

  assert.equal(gmailSawUnlocked, true);
  assert.equal(leads[0].status, 'replied');
});

test('withScriptLock retries temporary contention before running the write', () => {
  let attempts = 0;
  let releases = 0;
  let callbackRuns = 0;
  const context = loadCode({
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          attempts += 1;
          return attempts === 3;
        },
        releaseLock: () => {
          releases += 1;
        }
      })
    }
  });

  const result = context.withScriptLock_(() => {
    callbackRuns += 1;
    return 'saved';
  });

  assert.equal(result, 'saved');
  assert.equal(attempts, 3);
  assert.equal(callbackRuns, 1);
  assert.equal(releases, 1);
});

test('reply analytics count unique reply records even when sequences continue', () => {
  const context = loadCode();
  context.readObjects_ = (name) => {
    const tables = {
      Leads: [
        { id: 'lead-1', campaignId: 'broadcast', status: 'waiting' },
        { id: 'lead-2', campaignId: 'outreach', status: 'replied' }
      ],
      Replies: [
        { id: 'reply-1', leadId: 'lead-1' },
        { id: 'reply-2', leadId: 'lead-1' },
        { id: 'reply-3', leadId: 'lead-2' },
        { id: 'reply-deleted', leadId: 'deleted-lead' }
      ],
      SentEmails: [
        { leadId: 'lead-1', sentAt: '2026-07-10T10:00:00.000Z' },
        { leadId: 'lead-2', sentAt: '2026-07-10T10:00:00.000Z' }
      ],
      Campaigns: [
        { campaignId: 'broadcast', stopOnReply: false },
        { campaignId: 'outreach', stopOnReply: true }
      ],
      SuppressionList: []
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };

  const stats = JSON.parse(JSON.stringify(context.getStats_()));
  const campaignStats = JSON.parse(JSON.stringify(context.getCampaignStats_()));

  assert.equal(stats.replies, 2);
  assert.equal(campaignStats.find((campaign) => campaign.campaignId === 'broadcast').replies, 1);
  assert.equal(campaignStats.find((campaign) => campaign.campaignId === 'outreach').replies, 1);
});

test('campaign analytics attribute shared contacts through enrollments', () => {
  const context = loadCode();
  context.readObjects_ = (name) => {
    const tables = {
      Leads: [{ id: 'lead-1', email: 'alex@example.com' }],
      CampaignEnrollments: [
        { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'waiting' },
        { enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b', status: 'done' }
      ],
      Replies: [
        { id: 'reply-a', leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a' }
      ],
      SentEmails: [
        { leadId: 'lead-1', enrollmentId: 'e-a', campaignId: 'a', sentAt: '2026-07-10T10:00:00.000Z' },
        { leadId: 'lead-1', enrollmentId: 'e-b', campaignId: 'b', sentAt: '2026-07-10T11:00:00.000Z' }
      ],
      Campaigns: [
        { campaignId: 'a', name: 'Campaign A' },
        { campaignId: 'b', name: 'Campaign B' }
      ],
      SuppressionList: []
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };

  const stats = JSON.parse(JSON.stringify(context.getCampaignStats_()));
  const campaignA = stats.find((campaign) => campaign.campaignId === 'a');
  const campaignB = stats.find((campaign) => campaign.campaignId === 'b');

  assert.equal(campaignA.leads, 1);
  assert.equal(campaignA.waiting, 1);
  assert.equal(campaignA.sentTotal, 1);
  assert.equal(campaignA.replies, 1);
  assert.equal(campaignB.leads, 1);
  assert.equal(campaignB.done, 1);
  assert.equal(campaignB.sentTotal, 1);
  assert.equal(campaignB.replies, 0);
});

test('mutating server actions use a per-customer lock for parallel spreadsheet writes', () => {
  const source = codeSource();
  const actions = [
    'setupDatabase',
    'importLeads',
    'saveCampaignSequence',
    'createCampaign',
    'deleteCampaign',
    'deleteLead',
    'deleteLeads',
    'assignCampaignToLeads',
    'saveSettings',
    'handleUnsubscribe_',
    'installOutreachTrigger',
    'removeOutreachTrigger'
  ];

  assert.match(source, /LockService\.getUserLock/);
  assert.match(source, /function withScriptLock_\([\s\S]*lock\.tryLock\([^)]+\)[\s\S]*finally[\s\S]*lock\.releaseLock\(\)/);
  actions.forEach((action) => {
    assert.match(
      source,
      new RegExp(`function ${action}\\([^)]*\\) \\{\\s*(?:(?:const \\w+ = )?assertCustomerAccess_\\(\\);\\s*)?return withScriptLock_\\(\\(\\) => \\{`),
      `${action} should serialize writes with the customer lock`
    );
  });
  assert.doesNotMatch(
    source,
    /function sendDueBatch\([^)]*\) \{\s*return withScriptLock_\(\(\) => \{[\s\S]*sendCampaignMessage_/
  );
  assert.doesNotMatch(
    source,
    /function syncReplies\([^)]*\) \{\s*return withScriptLock_\(\(\) => \{[\s\S]*GmailApp\./
  );
  assert.doesNotMatch(
    source,
    /function sendInboxReply\([^)]*\) \{\s*return withScriptLock_\(\(\) => \{[\s\S]*GmailApp\./
  );
});

test('syncReplies ignores unsubscribe text that only appears in quoted original email', () => {
  const inbound = message({
    body: [
      'Sounds good, send it over.',
      '',
      'On Thu, Jul 9, 2026 at 10:00 AM You wrote:',
      '> Reply unsubscribe if you do not want more notes.'
    ].join('\n'),
    date: '2026-07-09T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'waiting',
    lastSentAt: '2026-07-09T10:00:00.000Z',
    threadId: 'thread-1'
  };

  const { writes } = runSync({
    leads: [lead],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [inbound])]
    }
  });

  assert.equal(writes.Leads[0].status, 'replied');
});

test('syncReplies catches replies by sent subject when Gmail thread id was not stored', () => {
  const inbound = message({
    subject: 'Re: quick idea',
    body: 'Yep, interested.',
    date: '2026-07-09T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'waiting',
    lastSentAt: '2026-07-09T10:00:00.000Z',
    threadId: ''
  };

  const { writes, appends } = runSync({
    leads: [lead],
    sentEmails: [{
      leadId: 'lead-1',
      subject: 'quick idea',
      sentAt: '2026-07-09T10:00:00.000Z',
      threadId: ''
    }],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('thread-1', [inbound])]
    }
  });

  assert.equal(writes.Leads[0].status, 'replied');
  assert.equal(appends.Replies.length, 1);
});

test('syncReplies does not treat unrelated newer emails as campaign replies', () => {
  const unrelated = message({
    subject: 'Different topic',
    body: 'Can we talk about my invoice?',
    date: '2026-07-09T10:05:00.000Z'
  });
  const lead = {
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'waiting',
    lastSentAt: '2026-07-09T10:00:00.000Z',
    threadId: ''
  };

  const { writes, appends } = runSync({
    leads: [lead],
    sentEmails: [{
      leadId: 'lead-1',
      subject: 'quick idea',
      sentAt: '2026-07-09T10:00:00.000Z',
      threadId: ''
    }],
    searchResults: {
      'in:anywhere newer_than:1d': [thread('unrelated-thread', [unrelated])]
    }
  });

  assert.equal(writes.Leads ? writes.Leads[0].status : lead.status, 'waiting');
  assert.equal(appends.Replies, undefined);
});

test('deleteLeads removes every selected lead in one write', () => {
  const leads = [
    { id: 'lead-1', email: 'one@example.com' },
    { id: 'lead-2', email: 'two@example.com' },
    { id: 'lead-3', email: 'three@example.com' }
  ];

  const { result, writes } = runDeleteLeads({
    leads,
    leadIds: ['lead-1', 'lead-3']
  });

  assert.deepEqual(writes.Leads.map((lead) => lead.id), ['lead-2']);
  assert.deepEqual(result, { ok: true, deletedLeadIds: ['lead-1', 'lead-3'] });
});

test('deleting a lead removes all of its campaign enrollments', () => {
  const { writes } = runDeleteLeads({
    leads: [
      { id: 'lead-1', email: 'one@example.com' },
      { id: 'lead-2', email: 'two@example.com' }
    ],
    enrollments: [
      { enrollmentId: 'e-1a', leadId: 'lead-1', campaignId: 'a' },
      { enrollmentId: 'e-1b', leadId: 'lead-1', campaignId: 'b' },
      { enrollmentId: 'e-2a', leadId: 'lead-2', campaignId: 'a' }
    ],
    leadIds: ['lead-1']
  });

  assert.deepEqual(writes.CampaignEnrollments.map((row) => row.enrollmentId), ['e-2a']);
});

test('deleteLeads returns a lightweight result without reloading dashboard data', () => {
  const { result, writes } = runDeleteLeadsWithoutBootstrap({
    leads: [
      { id: 'lead-1', email: 'one@example.com' },
      { id: 'lead-2', email: 'two@example.com' }
    ],
    leadIds: ['lead-1']
  });

  assert.deepEqual(writes.Leads.map((lead) => lead.id), ['lead-2']);
  assert.deepEqual(result, { ok: true, deletedLeadIds: ['lead-1'] });
});

test('deleteLeads rejects an empty selection', () => {
  assert.throws(
    () => runDeleteLeads({ leads: [{ id: 'lead-1' }], leadIds: [] }),
    /Select at least one lead/
  );
});

test('getNextSendAt uses an exact scheduled time when a follow-up step has one', () => {
  const context = loadCode();
  const sentAt = new Date('2026-07-09T10:00:00.000Z');

  const nextSendAt = context.getNextSendAt_(sentAt, {
    delayDays: 3,
    delayUnit: 'days',
    scheduledAt: '2026-07-15T14:30:00.000Z'
  });

  assert.equal(nextSendAt, '2026-07-15T14:30:00.000Z');
});

test('importLeads gives ready leads step one exact scheduled time', () => {
  const { appends } = runImportLeads({
    leads: [{ email: 'alex@example.com', firstName: 'Alex', company: 'Acme' }],
    sequence: [{
      campaignId: 'default',
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      scheduledAt: '2026-07-20T09:00:00.000Z'
    }]
  });

  assert.equal(appends.Leads[0].nextSendAt, '2026-07-20T09:00:00.000Z');
});

test('getInitialSendAtForCampaign uses step one delay when no exact time is set', () => {
  const context = loadCode();

  const nextSendAt = context.getInitialSendAtForCampaign_(
    'default',
    [{
      campaignId: 'default',
      step: 1,
      delayDays: 2,
      delayUnit: 'days',
      scheduledAt: ''
    }],
    new Date('2026-07-09T10:00:00.000Z')
  );

  assert.equal(nextSendAt, '2026-07-11T10:00:00.000Z');
});

test('saveCampaignSequence reschedules ready step one leads to the step one exact time', () => {
  const { writes } = runSaveCampaignSequence({
    leads: [
      {
        id: 'lead-1',
        email: 'alex@example.com',
        campaignId: 'default',
        status: 'ready',
        currentStep: 1,
        nextSendAt: '2026-07-09T10:00:00.000Z'
      },
      {
        id: 'lead-2',
        email: 'sam@example.com',
        campaignId: 'default',
        status: 'waiting',
        currentStep: 2,
        nextSendAt: '2026-07-12T10:00:00.000Z'
      }
    ],
    sequence: [{
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      subject: 'hi',
      body: 'hello',
      scheduledAt: '2026-07-20T09:00:00.000Z'
    }]
  });

  assert.equal(writes.Leads[0].nextSendAt, '2026-07-20T09:00:00.000Z');
  assert.equal(writes.Leads[1].nextSendAt, '2026-07-12T10:00:00.000Z');
});

test('saveCampaignSequence reschedules ready step one enrollments', () => {
  const { result, writes } = runSaveCampaignSequence({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    enrollments: [
      { enrollmentId: 'e-ready', leadId: 'lead-1', campaignId: 'default', status: 'ready', currentStep: 1, nextSendAt: '2026-07-11T10:00:00.000Z' },
      { enrollmentId: 'e-waiting', leadId: 'lead-1', campaignId: 'default', status: 'waiting', currentStep: 2, nextSendAt: '2026-07-12T10:00:00.000Z' }
    ],
    sequence: [{
      campaignId: 'default',
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      subject: 'hi',
      body: 'hello',
      scheduledAt: '2026-07-20T09:00:00.000Z'
    }]
  });

  assert.equal(writes.CampaignEnrollments[0].nextSendAt, '2026-07-20T09:00:00.000Z');
  assert.equal(writes.CampaignEnrollments[1].nextSendAt, '2026-07-12T10:00:00.000Z');
  assert.equal(result.updatedEnrollments.length, 1);
});

test('five-message campaign persists every ordered step and advances through completion', () => {
  const fiveSteps = Array.from({ length: 5 }, (_, index) => ({
    step: index + 1,
    delayDays: 0,
    delayUnit: 'days',
    subject: `Message ${index + 1}`,
    body: `Body ${index + 1}`,
    scheduledAt: `2026-07-${String(11 + index).padStart(2, '0')}T10:00:00.000Z`,
    threadMode: index === 0 || index === 3 ? 'new' : 'followup'
  }));
  const { writes } = runSaveCampaignSequence({ leads: [], sequence: fiveSteps });

  assert.equal(writes.SequenceSteps.length, 5);
  assert.deepEqual(Array.from(writes.SequenceSteps, (step) => step.step), [1, 2, 3, 4, 5]);
  assert.deepEqual(
    Array.from(writes.SequenceSteps, (step) => step.threadMode),
    ['new', 'followup', 'followup', 'new', 'followup']
  );

  let leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'sending',
    currentStep: 2,
    sendClaimId: 'claim-2',
    threadId: 'thread-1'
  }];
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.readObjects_ = (name) => name === 'Leads'
    ? leads.map((lead) => ({ ...lead }))
    : [];
  context.writeObjects_ = (name, objects) => {
    if (name === 'Leads') leads = objects.map((lead) => ({ ...lead }));
  };
  context.appendObjects_ = () => {};

  [2, 3, 4, 5].forEach((sentStep) => {
    leads[0].status = 'sending';
    leads[0].currentStep = sentStep;
    leads[0].sendClaimId = `claim-${sentStep}`;
    context.finalizeClaimedSend_({
      claimId: `claim-${sentStep}`,
      lead: { id: 'lead-1' },
      campaignSteps: fiveSteps,
      sentStep: sentStep,
      userEmail: 'sender@example.com',
      subject: `Message ${sentStep}`
    }, {
      getId: () => `thread-${sentStep}`,
      getFirstMessageSubject: () => `Message ${sentStep}`
    });

    if (sentStep < 5) {
      assert.equal(leads[0].status, 'waiting');
      assert.equal(leads[0].currentStep, sentStep + 1);
      assert.equal(leads[0].nextSendAt, fiveSteps[sentStep].scheduledAt);
    }
  });

  assert.equal(leads[0].status, 'done');
  assert.equal(leads[0].currentStep, 5);
  assert.equal(leads[0].nextSendAt, '');
});

test('five-message campaign honors step four new-thread and step five follow-up modes', () => {
  const events = [];
  const stepFourThread = {
    getId: () => 'thread-4',
    getFirstMessageSubject: () => 'Message 4',
    getMessages: () => [{
      getTo: () => 'alex@example.com',
      getFrom: () => 'sender@example.com'
    }],
    createDraftReplyAll: (body, options) => {
      events.push({ type: 'followup', body, options });
      return {
        getMessage: () => ({ getThread: () => stepFourThread }),
        send: () => ({ getThread: () => stepFourThread })
      };
    }
  };
  const context = loadCode();
  context.GmailApp = {
    getThreadById: (id) => id === 'thread-4' ? stepFourThread : null,
    createDraft: (recipient, subject, body, options) => {
      events.push({ type: 'new', recipient, subject, body, options });
      return {
        getMessage: () => ({ getThread: () => stepFourThread }),
        send: () => ({ getThread: () => stepFourThread })
      };
    },
    search: () => [stepFourThread]
  };

  const newThread = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 4, threadMode: 'new' },
    'Message 4',
    'Body 4',
    '<p>Body 4</p>',
    [{ leadId: 'lead-1', subject: 'Message 3', threadId: 'thread-1' }]
  );
  const sameThread = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: newThread.getId() },
    { step: 5, threadMode: 'followup' },
    'Message 5',
    'Body 5',
    '<p>Body 5</p>',
    [{ leadId: 'lead-1', subject: 'Message 4', threadId: 'thread-4' }]
  );

  assert.equal(newThread.getId(), 'thread-4');
  assert.equal(sameThread.getId(), 'thread-4');
  assert.deepEqual(events.map((event) => event.type), ['new', 'followup']);
});

test('assignCampaignToLeads returns created enrollments without reloading dashboard data', () => {
  const { result, appends } = runAssignCampaignWithoutBootstrap({
    leads: [{
      id: 'lead-1',
      email: 'alex@example.com',
      campaignId: 'unassigned',
      status: 'ready',
      currentStep: 1
    }],
    sequence: [{
      campaignId: 'default',
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      scheduledAt: '2026-07-20T09:00:00.000Z'
    }]
  });

  assert.equal(result.ok, true);
  assert.equal(result.campaignId, 'default');
  assert.equal(result.createdEnrollments.length, 1);
  assert.equal(result.createdEnrollments[0].campaignId, 'default');
  assert.equal(result.createdEnrollments[0].nextSendAt, '2026-07-20T09:00:00.000Z');
  assert.equal(appends.CampaignEnrollments.length, 1);
});

test('assigning another campaign preserves an existing active enrollment', () => {
  const existing = [{
    enrollmentId: 'e-a',
    leadId: 'lead-1',
    campaignId: 'a',
    status: 'waiting',
    currentStep: 2
  }];
  const { result, appends } = runAssignCampaignWithoutBootstrap({
    leads: [{ id: 'lead-1', email: 'alex@example.com', status: 'done' }],
    enrollments: existing,
    campaigns: [
      { campaignId: 'a', name: 'Campaign A' },
      { campaignId: 'b', name: 'Campaign B' }
    ],
    campaignId: 'b'
  });

  assert.equal(result.createdEnrollments.length, 1);
  assert.equal(appends.CampaignEnrollments[0].campaignId, 'b');
  assert.equal(existing[0].campaignId, 'a');
  assert.equal(existing[0].currentStep, 2);
});

test('assigning a campaign with an active enrollment is a no-op', () => {
  const { result, appends } = runAssignCampaignWithoutBootstrap({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    enrollments: [{
      enrollmentId: 'e-a',
      leadId: 'lead-1',
      campaignId: 'a',
      status: 'waiting'
    }],
    campaigns: [{ campaignId: 'a', name: 'Campaign A' }],
    campaignId: 'a'
  });

  assert.equal(result.createdEnrollments.length, 0);
  assert.deepEqual(result.skippedLeadIds, ['lead-1']);
  assert.equal(appends.CampaignEnrollments, undefined);
});

test('a completed campaign can be enrolled again from step one', () => {
  const { result } = runAssignCampaignWithoutBootstrap({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    enrollments: [{
      enrollmentId: 'e-a-old',
      leadId: 'lead-1',
      campaignId: 'a',
      status: 'done',
      currentStep: 5
    }],
    campaigns: [{ campaignId: 'a', name: 'Campaign A' }],
    campaignId: 'a'
  });

  assert.equal(result.createdEnrollments.length, 1);
  assert.equal(result.createdEnrollments[0].currentStep, 1);
  assert.equal(result.createdEnrollments[0].status, 'ready');
  assert.notEqual(result.createdEnrollments[0].enrollmentId, 'e-a-old');
});

test('saveSettings returns updated settings without reloading dashboard data', () => {
  const { result } = runSaveSettingsWithoutBootstrap();

  assert.deepEqual(result, {
    ok: true,
    settings: {
      unsubscribeBaseUrl: 'https://example.com/unsub'
    }
  });
});

test('saveSettings rejects the private dashboard as an unsubscribe endpoint', () => {
  const context = loadCode();
  context.ensureDatabase_ = () => {};

  assert.throws(
    () => context.saveSettings({
      unsubscribeBaseUrl: 'https://script.google.com/macros/s/AKfycbxFBXOwZmK_v-TMyCHdPtKOLtouoZAMdV22X8FwPX8dbsYVLutWetN_WIUaP1CMijGjag/exec'
    }),
    /public unsubscribe deployment/i
  );
});

test('stored dashboard URL is never used to generate unsubscribe links', () => {
  const properties = new Map([
    ['coldPilotDashboardUrl', 'https://script.google.com/macros/s/dashboard/exec'],
    ['coldPilotUnsubscribeUrl', 'https://script.google.com/macros/s/dashboard/exec']
  ]);
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties)
  });

  const unsubscribeUrl = context.getGlobalUnsubscribeUrl_();

  assert.match(unsubscribeUrl, /AKfycbz6YCs0V4KLNETtRvkx53rAwrtHmAXTQoVljoOQW-zV5eSdZ8_vDKh6OXOPzmm63-qgTg/);
  assert.equal(properties.get('coldPilotUnsubscribeUrl'), unsubscribeUrl);
});

test('appendComplianceFooter adds unsubscribe footer by default', () => {
  const result = renderFooter({
    settings: {
      unsubscribeBaseUrl: 'https://example.com/out',
      physicalAddress: '123 Market St'
    }
  });

  assert.match(result.body, /Unsubscribe: https:\/\/example\.com\/out\?unsubscribe=owner\.lead-1\.[a-f0-9]{64}/);
  assert.match(result.body, /Mailing address: 123 Market St/);
  assert.match(result.htmlBody, /Unsubscribe/);
  assert.match(result.htmlBody, /123 Market St/);
});

test('appendComplianceFooter skips automatic footer when setting is off', () => {
  const result = renderFooter({
    settings: {
      includeUnsubscribeFooter: 'false',
      unsubscribeBaseUrl: 'https://example.com/out',
      physicalAddress: '123 Market St'
    }
  });

  assert.equal(result.body, 'Body');
  assert.equal(result.htmlBody, '<p>Body</p>');
});

test('legacy mailing address prompt is never sent as a real address', () => {
  const result = renderFooter({
    settings: {
      unsubscribeBaseUrl: 'https://example.com/out',
      physicalAddress: 'Add your business mailing address here'
    }
  });

  assert.doesNotMatch(result.body, /Add your business mailing address here/);
  assert.doesNotMatch(result.htmlBody, /Add your business mailing address here/);
});

test('plain text compliance footer sends the same HTML unsubscribe button', () => {
  const result = renderFooter({
    body: 'Plain <message>\n\nReply unsubscribe if you do not want more notes.',
    htmlBody: '',
    settings: {
      unsubscribeBaseUrl: 'https://example.com/out',
      physicalAddress: '123 Market St'
    }
  });

  assert.match(result.body, /Unsubscribe: https:\/\/example\.com\/out\?unsubscribe=owner\.lead-1\.[a-f0-9]{64}/);
  assert.doesNotMatch(result.body, /Reply unsubscribe if you do not want more notes/);
  assert.match(result.htmlBody, /Plain &lt;message&gt;<\/div>/);
  assert.match(result.htmlBody, /display:inline-block/);
  assert.match(result.htmlBody, /background:#eef4ff/);
  assert.match(result.htmlBody, />Unsubscribe<\/a>/);
});

test('saveCampaignSequence prepares hidden automation when campaign is automatic', () => {
  const { createdTriggers, writes } = runSaveAutomaticCampaign({
    sequence: [{
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      subject: 'hi',
      body: 'hello'
    }]
  });

  assert.deepEqual(createdTriggers, [{ handler: 'outreachHeartbeat', minutes: 1 }]);
  assert.equal(writes.Settings.find((setting) => setting.key === 'autoSendEnabled').value, 'true');
  assert.equal(writes.Settings.find((setting) => setting.key === 'triggerInstalledBy').value, 'sender@example.com');
});

test('automatic campaign save preserves one healthy background trigger', () => {
  const existingTrigger = {
    getHandlerFunction: () => 'outreachHeartbeat'
  };
  const { createdTriggers, deletedTriggers } = runSaveAutomaticCampaign({
    existingTriggers: [existingTrigger],
    sequence: [{
      step: 1,
      delayDays: 0,
      delayUnit: 'days',
      subject: 'hi',
      body: 'hello'
    }]
  });

  assert.deepEqual(deletedTriggers, []);
  assert.deepEqual(createdTriggers, []);
});

test('legacy heartbeat bypasses browser auth only for its real installed trigger event', () => {
  const context = loadCode({
    ScriptApp: {
      getProjectTriggers: () => [{
        getHandlerFunction: () => 'outreachHeartbeat',
        getUniqueId: () => 'installed-trigger-1'
      }]
    }
  });

  assert.equal(context.isVerifiedOutreachTriggerEvent_({ triggerUid: 'installed-trigger-1' }, 'outreachHeartbeat'), true);
  assert.equal(context.isVerifiedOutreachTriggerEvent_({ triggerUid: 'forged-trigger' }, 'outreachHeartbeat'), false);
  assert.equal(context.isVerifiedOutreachTriggerEvent_({}, 'outreachHeartbeat'), false);
});

test('automatic heartbeat preserves Gmail send failures for dashboard diagnostics', () => {
  const settings = {};
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.syncReplies_ = () => ({});
  context.readObjects_ = (name) => name === 'Settings'
    ? [{ key: 'autoSendEnabled', value: 'true' }, { key: 'autoSendCap', value: '10' }]
    : [];
  context.objectFromSettings_ = (rows) => Object.fromEntries(rows.map((row) => [row.key, row.value]));
  context.sendDueBatch_ = () => ({
    sendSummary: {
      claimed: 1,
      sent: 0,
      failed: 1,
      paused: 0,
      skipped: 0,
      errors: ['Gmail quota exceeded']
    }
  });
  context.setSetting_ = (key, value) => {
    settings[key] = value;
  };
  context.getBootstrapData = () => ({});

  context.outreachHeartbeat();

  assert.equal(settings.lastHeartbeatError, 'Gmail quota exceeded');
});

test('automatic heartbeat sends even when the legacy global switch is false and reply sync fails', () => {
  const settings = {};
  const calls = [];
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.readObjects_ = (name) => name === 'Settings'
    ? [
        { key: 'autoSendEnabled', value: 'false' },
        { key: 'autoSendCap', value: '10' },
        { key: 'dailyCap', value: '25' }
      ]
    : [];
  context.sendDueBatch_ = (limit, options) => {
    calls.push({ type: 'send', limit, options });
    return { sendSummary: { claimed: 1, sent: 1, failed: 0, paused: 0, skipped: 0, errors: [] } };
  };
  context.syncReplies_ = (options) => {
    calls.push({ type: 'sync', options });
    throw new Error('Gmail search temporarily failed');
  };
  context.setSetting_ = (key, value) => {
    settings[key] = value;
  };

  const result = context.outreachHeartbeat();

  assert.deepEqual(calls.map((call) => call.type), ['send', 'sync']);
  assert.equal(calls[0].limit, null);
  assert.equal(calls[0].options.automatedOnly, true);
  assert.equal(calls[0].options.skipBootstrap, true);
  assert.equal(result.sendSummary.sent, 1);
  assert.equal(settings.lastHeartbeatError, '');
  assert.equal(settings.lastReplySyncError, 'Gmail search temporarily failed');
  assert.ok(settings.lastReplySyncAttemptAt);
});

test('automatic heartbeat checks sends every minute but throttles Gmail reply scans', () => {
  const calls = [];
  const now = Date.now();
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.readObjects_ = (name) => name === 'Settings'
    ? [{ key: 'lastReplySyncAt', value: new Date(now).toISOString() }]
    : [];
  context.sendDueBatch_ = (limit, options) => {
    calls.push({ type: 'send', limit, options });
    return { sendSummary: { claimed: 0, sent: 0, failed: 0, paused: 0, skipped: 0, errors: [] } };
  };
  context.syncReplies_ = () => calls.push({ type: 'sync' });
  context.setSetting_ = () => {};

  context.outreachHeartbeat();

  assert.deepEqual(calls.map((call) => call.type), ['send']);
  assert.equal(calls[0].limit, null);
});

test('reply sync searches only the recent cursor window after the first scan', () => {
  const context = loadCode();
  const query = context.recentGmailSearchQuery_('2026-07-19T10:00:00.000Z');
  const expected = Math.floor((Date.parse('2026-07-19T10:00:00.000Z') - 2 * 60 * 1000) / 1000);

  assert.equal(query, `after:${expected}`);
  assert.equal(context.recentGmailSearchQuery_(''), 'newer_than:1d');
});

test('stale interrupted send claims return to the due queue', () => {
  const context = loadCode();
  const rows = [{
    enrollmentId: 'enrollment-1',
    status: 'sending',
    currentStep: 2,
    lastSentAt: '2026-07-09T10:00:00.000Z',
    sendClaimId: 'abandoned-claim',
    sendClaimedAt: '2026-07-09T10:01:00.000Z'
  }];

  const changed = context.recoverStaleSendClaims_(rows, new Date('2026-07-09T10:20:00.000Z'));

  assert.equal(changed, true);
  assert.equal(rows[0].status, 'waiting');
  assert.equal(rows[0].sendClaimId, '');
  assert.equal(rows[0].sendClaimedAt, '');
  assert.match(rows[0].lastActivity, /Retrying after interrupted/);
});

test('logged delivery reconciles an overwritten sending claim without retrying', () => {
  const context = loadCode();
  const rows = [{
    enrollmentId: 'enrollment-1',
    leadId: 'lead-1',
    campaignId: 'default',
    status: 'sending',
    currentStep: 1,
    nextSendAt: '2026-07-11T10:00:00.000Z',
    sendClaimId: 'claim-1',
    sendClaimedAt: '2026-07-11T10:00:05.000Z'
  }];
  const sentEmails = [{
    leadId: 'lead-1',
    enrollmentId: 'enrollment-1',
    campaignId: 'default',
    step: 1,
    sentAt: '2026-07-11T10:00:20.000Z',
    threadId: 'thread-1'
  }];
  const sequence = [
    { campaignId: 'default', step: 1 },
    { campaignId: 'default', step: 2, delayDays: 5, delayUnit: 'minutes' }
  ];

  const changed = context.reconcileLoggedSendClaims_(rows, sentEmails, sequence);

  assert.equal(changed, true);
  assert.equal(rows[0].status, 'waiting');
  assert.equal(rows[0].currentStep, 2);
  assert.equal(rows[0].lastActivity, 'Sent step 1');
  assert.equal(rows[0].lastSentAt, '2026-07-11T10:00:20.000Z');
  assert.equal(rows[0].nextSendAt, '2026-07-11T10:05:20.000Z');
  assert.equal(rows[0].threadId, 'thread-1');
  assert.equal(rows[0].sendClaimId, '');
  assert.equal(rows[0].sendClaimedAt, '');
});

test('logged delivery advances a waiting row recovered before reconciliation', () => {
  const context = loadCode();
  const rows = [{
    enrollmentId: 'enrollment-1',
    leadId: 'lead-1',
    campaignId: 'default',
    status: 'waiting',
    currentStep: 2,
    lastSentAt: '2026-07-11T10:00:20.000Z',
    nextSendAt: '2026-07-11T10:05:20.000Z'
  }];
  const sentEmails = [{
    enrollmentId: 'enrollment-1',
    step: 2,
    sentAt: '2026-07-11T10:06:00.000Z',
    threadId: 'thread-1'
  }];
  const sequence = [
    { campaignId: 'default', step: 1 },
    { campaignId: 'default', step: 2 },
    { campaignId: 'default', step: 3, delayDays: 5, delayUnit: 'minutes' }
  ];

  const changed = context.reconcileLoggedSendClaims_(rows, sentEmails, sequence);

  assert.equal(changed, true);
  assert.equal(rows[0].status, 'waiting');
  assert.equal(rows[0].currentStep, 3);
  assert.equal(rows[0].lastActivity, 'Sent step 2');
  assert.equal(rows[0].lastSentAt, '2026-07-11T10:06:00.000Z');
  assert.equal(rows[0].nextSendAt, '2026-07-11T10:11:00.000Z');
});

test('automatic engine recreates a missing trigger without customer setup', () => {
  const createdTriggers = [];
  const settingRows = [];
  const context = loadCode({
    ScriptApp: {
      getProjectTriggers: () => [],
      newTrigger: (handler) => ({
        timeBased: () => ({
          everyMinutes: (minutes) => ({
            create: () => createdTriggers.push({ handler, minutes })
          })
        })
      })
    }
  });
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => name === 'Settings' ? settingRows.map((row) => ({ ...row })) : [];
  context.writeObjects_ = (name, rows) => {
    if (name === 'Settings') settingRows.splice(0, settingRows.length, ...rows.map((row) => ({ ...row })));
  };
  context.appendObjects_ = (name, rows) => {
    if (name === 'Settings') settingRows.push(...rows.map((row) => ({ ...row })));
  };

  context.ensureAutomationEngineInstalled_([{ campaignId: 'auto', automationStatus: 'automatic' }]);

  assert.deepEqual(createdTriggers, [{ handler: 'outreachHeartbeat', minutes: 1 }]);
  assert.equal(settingRows.find((row) => row.key === 'autoSendEnabled').value, 'true');
  assert.equal(settingRows.find((row) => row.key === 'outreachTriggerMinutes').value, '1');
});

test('automatic engine replaces a legacy trigger with the one-minute cadence', () => {
  const existingTrigger = { getHandlerFunction: () => 'outreachHeartbeat' };
  const createdTriggers = [];
  const deletedTriggers = [];
  const settingRows = [{ key: 'outreachTriggerMinutes', value: '5' }];
  const context = loadCode({
    ScriptApp: {
      getProjectTriggers: () => [existingTrigger],
      deleteTrigger: (trigger) => deletedTriggers.push(trigger),
      newTrigger: (handler) => ({
        timeBased: () => ({
          everyMinutes: (minutes) => ({
            create: () => createdTriggers.push({ handler, minutes })
          })
        })
      })
    }
  });
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => name === 'Settings' ? settingRows.map((row) => ({ ...row })) : [];
  context.writeObjects_ = (name, rows) => {
    if (name === 'Settings') settingRows.splice(0, settingRows.length, ...rows.map((row) => ({ ...row })));
  };
  context.appendObjects_ = (name, rows) => {
    if (name === 'Settings') settingRows.push(...rows.map((row) => ({ ...row })));
  };

  context.ensureAutomationEngineInstalled_([{ campaignId: 'auto', automationStatus: 'automatic' }]);

  assert.deepEqual(deletedTriggers, [existingTrigger]);
  assert.deepEqual(createdTriggers, [{ handler: 'outreachHeartbeat', minutes: 1 }]);
  assert.equal(settingRows.find((row) => row.key === 'outreachTriggerMinutes').value, '1');
});

test('createCampaign starts with one blank message so users can add the sequence they need', () => {
  const { writes } = runCreateCampaign();

  assert.equal(writes.SequenceSteps.length, 1);
  assert.equal(writes.SequenceSteps[0].campaignId, 'new-campaign');
  assert.equal(writes.SequenceSteps[0].step, 1);
});

test('deleting a campaign pauses only its active enrollments', () => {
  const writes = runDeleteCampaignWithEnrollments({
    enrollments: [
      { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'campaign-a', status: 'waiting', nextSendAt: '2026-07-12T10:00:00.000Z' },
      { enrollmentId: 'e-default', leadId: 'lead-1', campaignId: 'default', status: 'waiting', nextSendAt: '2026-07-13T10:00:00.000Z' }
    ]
  });

  const deletedCampaignEnrollment = writes.CampaignEnrollments.find((row) => row.enrollmentId === 'e-a');
  const otherEnrollment = writes.CampaignEnrollments.find((row) => row.enrollmentId === 'e-default');
  assert.equal(deletedCampaignEnrollment.status, 'paused');
  assert.equal(deletedCampaignEnrollment.nextSendAt, '');
  assert.equal(otherEnrollment.status, 'waiting');
  assert.equal(otherEnrollment.nextSendAt, '2026-07-13T10:00:00.000Z');
});

test('campaign reply policy defaults to stopping and persists an explicit continue mode', () => {
  let campaigns = [{
    campaignId: 'default',
    name: 'Default Campaign',
    status: 'active',
    automationStatus: 'manual',
    stopOnReply: true
  }];
  const context = loadCode();
  context.readObjects_ = (name) => name === 'Campaigns'
    ? campaigns.map((campaign) => ({ ...campaign }))
    : [];
  context.writeObjects_ = (name, objects) => {
    if (name === 'Campaigns') campaigns = objects.map((campaign) => ({ ...campaign }));
  };

  assert.equal(vm.runInContext("TABLES.campaigns.headers.includes('stopOnReply')", context), true);
  assert.equal(context.normalizeStopOnReply_(''), true);
  assert.equal(context.normalizeStopOnReply_('true'), true);
  assert.equal(context.normalizeStopOnReply_('false'), false);

  const campaign = JSON.parse(JSON.stringify(
    context.upsertCampaign_('default', 'Default Campaign', 'manual', false)
  ));

  assert.equal(campaign.stopOnReply, false);
  assert.equal(campaigns[0].stopOnReply, false);
});

test('sendCampaignMessage sends a new campaign email through a verified Gmail draft', () => {
  const drafts = [];
  const sentThread = {
    getId: () => 'fresh-thread',
    getFirstMessageSubject: () => 'Fresh idea'
  };
  const context = loadCode();

  context.GmailApp = {
    createDraft: (recipient, subject, body, options) => {
      drafts.push({ recipient, subject, body, options });
      return {
        getMessage: () => ({ getThread: () => sentThread }),
        send: () => ({ getThread: () => sentThread })
      };
    }
  };

  const thread = context.sendCampaignMessage_(
    { email: 'alex@example.com', status: 'waiting', threadId: 'existing-thread' },
    { step: 2, threadMode: 'new' },
    'Fresh idea',
    'Body',
    '<p>Body</p>'
  );

  assert.equal(thread.getId(), 'fresh-thread');
  assert.equal(thread.getFirstMessageSubject(), 'Fresh idea');
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].subject, 'Fresh idea');
});

test('same-thread follow-up sends through a verified reply draft', () => {
  const events = [];
  const sentThread = {
    getId: () => 'thread-1',
    getFirstMessageSubject: () => 'Original subject'
  };
  const targetThread = {
    getId: () => 'thread-1',
    getFirstMessageSubject: () => 'Original subject',
    getMessages: () => [{
      getTo: () => 'alex@example.com',
      getFrom: () => 'sender@example.com'
    }],
    createDraftReplyAll: (body, options) => {
      events.push({ type: 'draft', body, options });
      return {
        getMessage: () => ({ getThread: () => targetThread }),
        send: () => ({ getThread: () => sentThread })
      };
    }
  };
  const context = loadCode();
  context.GmailApp = {
    getThreadById: () => targetThread
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'followup' },
    'Ignored follow-up subject',
    'Body',
    '<p>Body</p>',
    []
  );

  assert.equal(result.getId(), 'thread-1');
  assert.deepEqual(events.map((event) => event.type), ['draft']);
});

test('same-thread follow-up rejects a reply draft attached to another Gmail thread', () => {
  let deleted = false;
  let sent = false;
  const targetThread = {
    getId: () => 'thread-1',
    getMessages: () => [{
      getTo: () => 'alex@example.com',
      getFrom: () => 'sender@example.com'
    }],
    createDraftReplyAll: () => ({
      getMessage: () => ({ getThread: () => ({ getId: () => 'thread-2' }) }),
      deleteDraft: () => { deleted = true; },
      send: () => {
        sent = true;
        return null;
      }
    })
  };
  const context = loadCode();
  context.GmailApp = { getThreadById: () => targetThread };

  assert.throws(() => context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'followup' },
    'Subject',
    'Body',
    '<p>Body</p>',
    []
  ), /same Gmail thread/i);
  assert.equal(deleted, true);
  assert.equal(sent, false);
});

test('same-thread follow-up refuses a mismatched stored Gmail thread before sending', () => {
  let sent = false;
  const wrongThread = {
    getId: () => 'thread-2',
    replyAll: () => {
      sent = true;
      return wrongThread;
    }
  };
  const context = loadCode();
  context.GmailApp = {
    getThreadById: () => wrongThread,
    search: () => []
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'followup' },
    'Subject',
    'Body',
    '<p>Body</p>',
    []
  );

  assert.equal(result, null);
  assert.equal(sent, false);
});

test('same-thread follow-up refuses a stored thread belonging to another recipient', () => {
  let replied = false;
  const wrongThread = {
    getId: () => 'thread-1',
    getMessages: () => [{
      getTo: () => 'someone-else@example.com',
      getFrom: () => 'sender@example.com'
    }],
    createDraftReplyAll: () => {
      replied = true;
      throw new Error('must not reply to the wrong recipient thread');
    }
  };
  const context = loadCode();
  context.GmailApp = {
    getThreadById: () => wrongThread,
    search: () => []
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'followup' },
    'Follow-up',
    'Body',
    '',
    []
  );

  assert.equal(result, null);
  assert.equal(replied, false);
});

test('inbox reply thread lookup rejects a stored thread for another recipient', () => {
  const wrongThread = {
    getId: () => 'wrong-thread',
    getFirstMessageSubject: () => 'quick idea',
    getMessages: () => [{
      getTo: () => 'someone-else@example.com',
      getFrom: () => 'sender@example.com'
    }]
  };
  const context = loadCode();
  context.GmailApp = {
    getThreadById: () => wrongThread,
    search: () => []
  };

  const result = context.getReplyThread_(
    { threadId: 'wrong-thread', subject: 'Re: quick idea' },
    { email: 'alex@example.com' }
  );

  assert.equal(result, null);
});

test('new-thread step disambiguates a subject already used for that lead', () => {
  const drafts = [];
  const sentThread = {
    getId: () => 'thread-2',
    getFirstMessageSubject: () => 'Quick idea - Message 2'
  };
  const context = loadCode();
  context.GmailApp = {
    createDraft: (recipient, subject, body, options) => {
      drafts.push({ recipient, subject, body, options });
      return {
        getMessage: () => ({ getThread: () => sentThread }),
        send: () => ({ getThread: () => sentThread })
      };
    }
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: 'thread-1' },
    { step: 2, threadMode: 'new' },
    'Quick idea',
    'Body',
    '<p>Body</p>',
    [{ leadId: 'lead-1', subject: 'Quick idea', threadId: 'thread-1' }]
  );

  assert.equal(result.getId(), 'thread-2');
  assert.equal(drafts[0].subject, 'Quick idea - Message 2');
});

test('finalized send stores the actual Gmail conversation subject', () => {
  let leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'sending',
    currentStep: 2,
    sendClaimId: 'claim-1',
    threadId: 'thread-1'
  }];
  const appends = {};
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.readObjects_ = (name) => name === 'Leads' ? leads.map((lead) => ({ ...lead })) : [];
  context.writeObjects_ = (name, objects) => {
    if (name === 'Leads') leads = objects.map((lead) => ({ ...lead }));
  };
  context.appendObjects_ = (name, objects) => {
    appends[name] = objects.map((object) => ({ ...object }));
  };

  context.finalizeClaimedSend_({
    claimId: 'claim-1',
    lead: { id: 'lead-1' },
    campaignSteps: [{ step: 2 }],
    sentStep: 2,
    userEmail: 'sender@example.com',
    subject: 'Ignored follow-up subject'
  }, {
    getId: () => 'thread-1',
    getFirstMessageSubject: () => 'Original subject'
  });

  assert.equal(appends.SentEmails[0].subject, 'Original subject');
});

test('same-thread follow-up without a verified campaign thread does not use email-only fallback', () => {
  const searches = [];
  const sentEmails = [];
  const context = loadCode();

  context.GmailApp = {
    getThreadById: () => null,
    search: (query) => {
      searches.push(query);
      return [];
    },
    sendEmail: (recipient, subject, body, options) => sentEmails.push({ recipient, subject, body, options })
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: '' },
    { step: 2, threadMode: 'followup' },
    'Checking in',
    'Body',
    '<p>Body</p>',
    []
  );

  assert.equal(result, null);
  assert.deepEqual(sentEmails, []);
  assert.ok(searches.every((query) => query.includes('subject:')), searches.join('\n'));
  assert.doesNotMatch(searches.join('\n'), /to:alex@example\.com newer_than:30d/);
});

test('same-thread follow-up can use a prior sent campaign subject when thread id is missing', () => {
  const replies = [];
  const verifiedThread = {
    getId: () => 'verified-thread',
    getFirstMessageSubject: () => 'quick idea',
    getMessages: () => [{
      getTo: () => 'alex@example.com',
      getFrom: () => 'sender@example.com'
    }],
    createDraftReplyAll: (body, options) => {
      replies.push({ body, options });
      return {
        getMessage: () => ({ getThread: () => verifiedThread }),
        send: () => ({ getThread: () => verifiedThread })
      };
    }
  };
  const context = loadCode();

  context.GmailApp = {
    getThreadById: () => null,
    search: (query) => query === 'to:alex@example.com subject:"quick idea" newer_than:30d' ? [verifiedThread] : [],
    createDraft: () => {
      throw new Error('follow-up should reply to verified thread instead of sending a new email');
    }
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: '' },
    { step: 2, threadMode: 'followup' },
    'Checking in',
    'Body',
    '<p>Body</p>',
    [{ leadId: 'lead-1', recipient: 'alex@example.com', subject: 'quick idea', sentAt: '2026-07-09T10:00:00.000Z' }]
  );

  assert.equal(result.getId(), 'verified-thread');
  assert.equal(replies.length, 1);
});

test('same-thread subject fallback rejects Gmail near-matches and wrong recipients', () => {
  const repliedThreadIds = [];
  const candidate = (id, subject, recipient) => {
    const thread = {
      getId: () => id,
      getFirstMessageSubject: () => subject,
      getMessages: () => [{
        getTo: () => recipient,
        getFrom: () => 'sender@example.com'
      }],
      createDraftReplyAll: () => {
        repliedThreadIds.push(id);
        return {
          getMessage: () => ({ getThread: () => thread }),
          send: () => ({ getThread: () => thread })
        };
      }
    };
    return thread;
  };
  const nearMatch = candidate('near-thread', 'quick idea update', 'alex@example.com');
  const wrongRecipient = candidate('wrong-recipient', 'quick idea', 'other@example.com');
  const exactMatch = candidate('exact-thread', 'Re: quick idea', 'alex@example.com');
  const context = loadCode();
  context.GmailApp = {
    getThreadById: () => null,
    search: () => [nearMatch, wrongRecipient, exactMatch]
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'waiting', threadId: '' },
    { step: 2, threadMode: 'followup' },
    'Checking in',
    'Body',
    '<p>Body</p>',
    [{ leadId: 'lead-1', recipient: 'alex@example.com', subject: 'quick idea', sentAt: '2026-07-09T10:00:00.000Z' }]
  );

  assert.equal(result.getId(), 'exact-thread');
  assert.deepEqual(repliedThreadIds, ['exact-thread']);
});

test('new-thread send completes without waiting for Gmail thread indexing', () => {
  const drafts = [];
  const searches = [];
  const sentThread = {
    getId: () => 'thread-1',
    getFirstMessageSubject: () => 'Quick idea'
  };
  const context = loadCode();
  context.GmailApp = {
    createDraft: (recipient, subject, body, options) => {
      drafts.push({ recipient, subject, body, options });
      return {
        getMessage: () => ({ getThread: () => sentThread }),
        send: () => ({ getThread: () => sentThread })
      };
    },
    search: (query) => {
      searches.push(query);
      return [];
    }
  };

  const result = context.sendCampaignMessage_(
    { id: 'lead-1', email: 'alex@example.com', status: 'ready', threadId: '' },
    { step: 1, threadMode: 'new' },
    'Quick idea',
    'Body',
    '<p>Body</p>',
    []
  );

  assert.equal(result.getId(), 'thread-1');
  assert.equal(result.getFirstMessageSubject(), 'Quick idea');
  assert.equal(drafts.length, 1);
  assert.deepEqual(searches, []);
});

test('sendDueBatch pauses ambiguous post-send outcomes instead of retrying them', () => {
  let leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    status: 'sending',
    nextSendAt: '2026-07-10T12:00:00.000Z',
    sendClaimId: 'claim-1',
    sendClaimedAt: '2026-07-10T11:00:00.000Z'
  }];
  const context = loadCode();
  const error = new Error('Gmail returned another thread after sending');
  error.deliveryAmbiguous = true;
  context.ensureDatabase_ = () => {};
  context.claimDueSends_ = () => [{ claimId: 'claim-1', lead: { id: 'lead-1' } }];
  context.claimedSendBlockReason_ = () => '';
  context.sendCampaignMessage_ = () => {
    throw error;
  };
  context.readObjects_ = (name) => name === 'Leads'
    ? leads.map((lead) => ({ ...lead }))
    : [];
  context.writeObjects_ = (name, objects) => {
    if (name === 'Leads') leads = objects.map((lead) => ({ ...lead }));
  };
  context.restoreClaimedSend_ = () => {
    throw new Error('ambiguous delivery must not be restored for automatic retry');
  };
  context.getBootstrapData = () => ({ ok: true });

  context.sendDueBatch(1);

  assert.equal(leads[0].status, 'paused');
  assert.equal(leads[0].nextSendAt, '');
  assert.equal(leads[0].sendClaimId, '');
  assert.equal(leads[0].sendClaimedAt, '');
  assert.match(leads[0].lastActivity, /Gmail returned another thread after sending/);
});

test('sendDueBatch releases the script lock before calling Gmail', () => {
  let lockHeld = false;
  const context = loadCode({
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {
          lockHeld = true;
        },
        releaseLock: () => {
          lockHeld = false;
        }
      })
    },
    ScriptApp: {
      getService: () => ({
        getUrl: () => ''
      })
    }
  });
  const leads = [{
    id: 'lead-1',
    email: 'alex@example.com',
    firstName: 'Alex',
    campaignId: 'default',
    status: 'ready',
    currentStep: 1,
    nextSendAt: '2026-07-09T10:00:00.000Z'
  }];
  let currentLeads = leads.map((lead) => ({ ...lead }));
  let gmailSawUnlocked = false;
  const appended = {};

  context.ensureDatabase_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.getBootstrapData = () => ({ ok: true });
  context.readObjects_ = (name) => {
    const tables = {
      Settings: [{ key: 'dailyCap', value: '25' }],
      Leads: currentLeads,
      Campaigns: [{ campaignId: 'default', name: 'Default Campaign', automationStatus: 'manual' }],
      SequenceSteps: [{
        campaignId: 'default',
        step: 1,
        delayDays: 0,
        delayUnit: 'days',
        subject: 'Hello {{firstName}}',
        body: 'Hi {{firstName}}',
        threadMode: 'new'
      }],
      SuppressionList: [],
      SentEmails: []
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };
  context.writeObjects_ = (name, objects) => {
    if (name === 'Leads') currentLeads = objects.map((item) => ({ ...item }));
  };
  context.appendObjects_ = (name, rows) => {
    appended[name] = (appended[name] || []).concat(rows.map((row) => ({ ...row })));
  };
  context.GmailApp = {
    createDraft: () => {
      gmailSawUnlocked = !lockHeld;
      const thread = {
        getId: () => 'thread-1',
        getFirstMessageSubject: () => 'Hello Alex'
      };
      return {
        getMessage: () => ({ getThread: () => thread }),
        send: () => ({ getThread: () => thread })
      };
    },
    getThreadById: () => null
  };

  context.sendDueBatch(1);

  assert.equal(gmailSawUnlocked, true);
  assert.equal(currentLeads[0].status, 'done');
  assert.equal(currentLeads[0].lastActivity, 'Sent step 1');
  assert.equal(appended.SentEmails.length, 1);
});

test('syncReplies uses bounded Gmail searches instead of one search per lead', () => {
  const searchQueries = [];
  const leads = Array.from({ length: 50 }, (_, index) => ({
    id: `lead-${index}`,
    email: `lead-${index}@example.com`,
    status: 'waiting',
    lastSentAt: '2026-07-09T10:00:00.000Z',
    threadId: ''
  }));
  const sentEmails = leads.map((lead) => ({
    leadId: lead.id,
    recipient: lead.email,
    subject: 'quick idea',
    sentAt: '2026-07-09T10:00:00.000Z',
    threadId: ''
  }));
  const context = loadCode();

  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.syncBounces_ = () => new Set();
  context.readObjects_ = (name) => {
    const tables = {
      Leads: leads,
      Replies: [],
      SentEmails: sentEmails
    };
    return tables[name] || [];
  };
  context.writeObjects_ = () => {};
  context.appendObjects_ = () => {};
  context.GmailApp = {
    getThreadById: () => null,
    search: (query) => {
      searchQueries.push(query);
      return [];
    }
  };

  context.syncReplies();

  assert.ok(searchQueries.length <= 2, searchQueries.join('\n'));
});

test('syncReplies uses the Advanced Gmail API without spending GmailApp search quota', () => {
  const body = Buffer.from('Yes, please send the details.').toString('base64url');
  const writes = {};
  const appends = {};
  const apiCalls = [];
  const context = loadCode({
    Utilities: {
      getUuid: () => 'reply-1',
      base64DecodeWebSafe: (value) => Array.from(Buffer.from(value, 'base64url')),
      newBlob: (bytes) => ({ getDataAsString: () => Buffer.from(bytes).toString('utf8') })
    },
    Gmail: {
      Users: {
        Messages: {
          list: (userId, options) => {
            apiCalls.push({ method: 'list', userId, options });
            return { messages: [{ id: 'message-1', threadId: 'thread-1' }] };
          },
          get: (userId, messageId, options) => {
            apiCalls.push({ method: 'get', userId, messageId, options });
            return {
              id: messageId,
              threadId: 'thread-1',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-07-19T10:05:00.000Z')),
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'Alex <alex@example.com>' },
                  { name: 'Subject', value: 'Re: Quick idea' }
                ],
                body: { data: body }
              }
            };
          }
        }
      }
    },
    GmailApp: {
      search: () => {
        throw new Error('GmailApp search quota must not be used');
      }
    }
  });
  context.ensureDatabase_ = () => {};
  context.getBootstrapData = () => ({ ok: true });
  context.readObjects_ = (name) => {
    const tables = {
      Settings: [{ key: 'lastReplySyncAt', value: '2026-07-19T10:00:00.000Z' }],
      Leads: [{
        id: 'lead-1',
        email: 'alex@example.com',
        status: 'waiting',
        lastSentAt: '2026-07-19T10:00:00.000Z',
        nextSendAt: '2026-07-20T10:00:00.000Z',
        threadId: 'thread-1'
      }],
      Campaigns: [{ campaignId: 'default', stopOnReply: true }],
      Replies: [],
      SentEmails: [{
        leadId: 'lead-1',
        campaignId: 'default',
        subject: 'Quick idea',
        sentAt: '2026-07-19T10:00:00.000Z',
        threadId: 'thread-1'
      }]
    };
    return (tables[name] || []).map((row) => ({ ...row }));
  };
  context.writeObjects_ = (name, rows) => {
    writes[name] = rows.map((row) => ({ ...row }));
  };
  context.appendObjects_ = (name, rows) => {
    appends[name] = (appends[name] || []).concat(rows.map((row) => ({ ...row })));
  };
  context.addSuppression_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';

  context.syncReplies();

  assert.deepEqual(apiCalls.map((call) => call.method), ['list', 'get']);
  assert.match(apiCalls[0].options.q, /after:\d+ -from:me/);
  assert.equal(writes.Leads[0].status, 'replied');
  assert.equal(appends.Replies[0].leadId, 'lead-1');
});

test('Apps Script manifest enables the Advanced Gmail API', () => {
  const manifest = JSON.parse(fs.readFileSync('coldpilot-app/appsscript.json', 'utf8'));
  const gmail = manifest.dependencies.enabledAdvancedServices.find((service) => service.serviceId === 'gmail');

  assert.deepEqual(gmail, { userSymbol: 'Gmail', version: 'v1', serviceId: 'gmail' });
});

test('Apps Script web app runs as each invited Google user', () => {
  const manifest = JSON.parse(fs.readFileSync('coldpilot-app/appsscript.json', 'utf8'));

  assert.equal(manifest.webapp.executeAs, 'USER_ACCESSING');
  assert.equal(manifest.webapp.access, 'ANYONE');
});

test('public deployment base URL cannot load the ColdPilot dashboard', () => {
  const outputs = [];
  const tenant = {
    tenantId: 'tenant-1',
    email: 'customer@example.com',
    status: 'active',
    spreadsheetId: 'sheet-1'
  };
  const properties = new Map([
    ['coldPilotAdminEmail', 'owner@example.com'],
    ['coldPilotTenant:customer@example.com', JSON.stringify(tenant)]
  ]);
  const context = loadCode({
    HtmlService: htmlServiceStub(outputs),
    PropertiesService: scriptPropertiesStub(properties),
    Session: {
      getActiveUser: () => ({ getEmail: () => 'customer@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' })
    }
  }, { publicUnsubscribeOnly: true });

  context.doGet({ parameter: {} });

  assert.match(outputs[0], /Access denied/i);
  assert.doesNotMatch(outputs[0], /Cold outreach control room/i);
  assert.throws(() => context.getBootstrapData(), /unsubscribe requests only/i);
  assert.throws(() => context.sendDueBatch(), /unsubscribe requests only/i);
});

test('public deployment still accepts unsubscribe confirmation requests', () => {
  const context = loadCode({}, { publicUnsubscribeOnly: true });
  context.resolveUnsubscribeTarget_ = () => null;

  const result = JSON.parse(JSON.stringify(context.confirmUnsubscribe('invalid-token')));

  assert.equal(result.ok, false);
  assert.match(result.title, /not found/i);
});

test('dashboard RPCs reject an uninvited account even when called without the UI', () => {
  const context = loadCode({
    Session: {
      getActiveUser: () => ({ getEmail: () => 'visitor@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' })
    }
  });

  assert.throws(() => context.getBootstrapData(), /Access denied/);
  assert.throws(() => context.sendDueBatch(), /Access denied/);
  assert.throws(() => context.deleteLeads(['lead-1']), /Access denied/);
});

test('dashboard RPCs and templates are protected by the customer boundary', () => {
  const source = codeSource();
  const protectedActions = [
    'setupDatabase',
    'getBootstrapData',
    'importLeads',
    'saveSequence',
    'saveCampaignSequence',
    'createCampaign',
    'deleteCampaign',
    'deleteLead',
    'deleteLeads',
    'assignCampaignToLeads',
    'saveSettings',
    'sendDueBatch',
    'syncReplies',
    'installOutreachTrigger',
    'removeOutreachTrigger',
    'sendInboxReply'
  ];

  protectedActions.forEach((action) => {
    assert.match(source, new RegExp(`function ${action}\\([^)]*\\) \\{\\s*(?:const tenant = )?assertCustomerAccess_\\(\\);`));
  });
  assert.match(source, /function outreachHeartbeat\(e\) \{\s*if \(!isVerifiedOutreachTriggerEvent_\(e, 'outreachHeartbeat'\)\) assertCustomerAccess_\(\);/);
  assert.match(source, /function assertCustomerAccess_\(\) \{\s*assertDashboardRuntime_\(\);/);
  ['getCustomerAdminData', 'inviteCustomer', 'updateCustomerAccess'].forEach((action) => {
    assert.match(source, new RegExp(`function ${action}\\([^)]*\\) \\{[\\s\\S]{0,80}assertOwnerAccess_\\(\\)`));
  });
  assert.match(source, /function include_\(filename\)/);
  assert.doesNotMatch(source, /XFrameOptionsMode\.ALLOWALL/);
  assert.match(source, /ScriptApp\.newTrigger\('outreachHeartbeat'\)/);
});

test('an invited customer passes app access but cannot manage other customers', () => {
  const tenant = {
    tenantId: 'tenant-1',
    email: 'customer@example.com',
    status: 'active',
    spreadsheetId: 'sheet-1'
  };
  const properties = new Map([
    ['coldPilotAdminEmail', 'owner@example.com'],
    ['coldPilotTenant:customer@example.com', JSON.stringify(tenant)]
  ]);
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties),
    Session: {
      getActiveUser: () => ({ getEmail: () => 'customer@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => 'customer@example.com' })
    }
  });

  assert.deepEqual(JSON.parse(JSON.stringify(context.assertCustomerAccess_())), tenant);
  assert.throws(() => context.getCustomerAdminData(), /only to the ColdPilot owner/);
});

test('owner invitation provisions and shares an isolated customer workspace', () => {
  const owner = {
    tenantId: 'owner',
    email: 'owner@example.com',
    status: 'active',
    spreadsheetId: 'owner-sheet',
    role: 'owner'
  };
  const properties = new Map([
    ['coldPilotAdminEmail', owner.email],
    ['coldPilotTenant:owner@example.com', JSON.stringify(owner)],
    ['coldPilotDashboardUrl', 'https://script.google.com/macros/s/dashboard/exec'],
    ['coldPilotUnsubscribeUrl', 'https://script.google.com/macros/s/unsubscribe/exec']
  ]);
  const sharedWith = [];
  const initialized = [];
  const customerSpreadsheet = {
    getId: () => 'customer-sheet',
    addEditor: (email) => sharedWith.push(email),
    removeEditor: () => {}
  };
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties),
    Session: {
      getActiveUser: () => ({ getEmail: () => owner.email }),
      getEffectiveUser: () => ({ getEmail: () => owner.email })
    },
    SpreadsheetApp: {
      create: () => customerSpreadsheet,
      openById: (spreadsheetId) => ({
        getId: () => spreadsheetId,
        addEditor: (email) => sharedWith.push(email),
        removeEditor: () => {}
      })
    },
    ScriptApp: {
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/dashboard/exec' })
    }
  });
  context.readObjects_ = () => [];
  context.resetDatabase_ = () => initialized.push(context.getSpreadsheet_().getId());
  context.setSetting_ = () => {};

  const result = JSON.parse(JSON.stringify(context.inviteCustomer('Customer@Example.com')));
  const customer = JSON.parse(properties.get('coldPilotTenant:customer@example.com'));

  assert.equal(result.ok, true);
  assert.equal(customer.email, 'customer@example.com');
  assert.equal(customer.status, 'active');
  assert.equal(customer.spreadsheetId, 'customer-sheet');
  assert.deepEqual(sharedWith, ['customer@example.com']);
  assert.deepEqual(initialized, ['customer-sheet']);
  assert.match(result.customerLink, /^https:\/\/script\.google\.com\/macros\/s\/dashboard\/exec\?customer=/);
  assert.equal(result.admin.customers[0].accessUrl, result.customerLink);
  assert.doesNotMatch(codeSource(), /MailApp\.sendEmail/);
});

test('each customer gets a distinct link that rejects another customer tenant id', () => {
  const context = loadCode();
  const dashboardUrl = 'https://script.google.com/macros/s/dashboard/exec';
  const first = {
    tenantId: 'tenant-one',
    email: 'first@example.com',
    role: 'customer'
  };
  const second = {
    tenantId: 'tenant-two',
    email: 'second@example.com',
    role: 'customer'
  };

  assert.equal(
    context.getCustomerAccessUrl_(first, dashboardUrl),
    `${dashboardUrl}?customer=tenant-one`
  );
  assert.notEqual(
    context.getCustomerAccessUrl_(first, dashboardUrl),
    context.getCustomerAccessUrl_(second, dashboardUrl)
  );
  assert.doesNotThrow(() => context.assertMatchingCustomerLink_({ parameter: { customer: 'tenant-one' } }, first));
  assert.throws(
    () => context.assertMatchingCustomerLink_({ parameter: { customer: 'tenant-two' } }, first),
    /different ColdPilot workspace/
  );
});

test('owner revoke blocks dashboard and background execution for that customer', () => {
  const owner = {
    tenantId: 'owner',
    email: 'owner@example.com',
    status: 'active',
    spreadsheetId: 'owner-sheet',
    role: 'owner'
  };
  const customer = {
    tenantId: 'tenant-1',
    email: 'customer@example.com',
    status: 'active',
    spreadsheetId: 'customer-sheet',
    role: 'customer'
  };
  const properties = new Map([
    ['coldPilotAdminEmail', owner.email],
    ['coldPilotTenant:owner@example.com', JSON.stringify(owner)],
    ['coldPilotTenant:customer@example.com', JSON.stringify(customer)]
  ]);
  const removedEditors = [];
  const ownerContext = loadCode({
    PropertiesService: scriptPropertiesStub(properties),
    Session: {
      getActiveUser: () => ({ getEmail: () => owner.email }),
      getEffectiveUser: () => ({ getEmail: () => owner.email })
    },
    SpreadsheetApp: {
      openById: () => ({
        addEditor: () => {},
        removeEditor: (email) => removedEditors.push(email)
      })
    },
    ScriptApp: {
      getService: () => ({ getUrl: () => '' })
    }
  });

  ownerContext.updateCustomerAccess(customer.email, 'revoked');
  const revoked = JSON.parse(properties.get('coldPilotTenant:customer@example.com'));
  assert.equal(revoked.status, 'revoked');
  assert.deepEqual(removedEditors, [customer.email]);

  const customerContext = loadCode({
    PropertiesService: scriptPropertiesStub(properties),
    Session: {
      getActiveUser: () => ({ getEmail: () => customer.email }),
      getEffectiveUser: () => ({ getEmail: () => customer.email })
    }
  });
  assert.throws(() => customerContext.assertCustomerAccess_(), /Access revoked/);
  assert.deepEqual(JSON.parse(JSON.stringify(customerContext.outreachHeartbeat_())), { ok: false, revoked: true });
});

test('signed unsubscribe tokens resolve only to their customer workspace', () => {
  const owner = {
    tenantId: 'owner',
    email: 'owner@example.com',
    status: 'active',
    spreadsheetId: 'owner-sheet'
  };
  const customer = {
    tenantId: 'tenant-1',
    email: 'customer@example.com',
    status: 'active',
    spreadsheetId: 'customer-sheet'
  };
  const properties = new Map([
    ['coldPilotAdminEmail', owner.email],
    ['coldPilotTenant:owner@example.com', JSON.stringify(owner)],
    ['coldPilotTenant:customer@example.com', JSON.stringify(customer)],
    ['coldPilotUnsubscribeSecret', 'test-secret']
  ]);
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties),
    Session: {
      getActiveUser: () => ({ getEmail: () => customer.email }),
      getEffectiveUser: () => ({ getEmail: () => customer.email })
    }
  });

  context.assertCustomerAccess_();
  const token = context.createUnsubscribeToken_('lead-1');
  const target = JSON.parse(JSON.stringify(context.resolveUnsubscribeTarget_(token)));

  assert.equal(target.tenant.tenantId, customer.tenantId);
  assert.equal(target.leadId, 'lead-1');
  assert.equal(context.resolveUnsubscribeTarget_(token.replace('.lead-1.', '.lead-2.')), null);
});

test('unsubscribe GET renders a confirmation page without mutating lead state', () => {
  const outputs = [];
  const context = loadCode({
    HtmlService: htmlServiceStub(outputs),
    ScriptApp: {
      getService: () => ({
        getUrl: () => 'https://script.google.com/macros/s/test/exec'
      })
    }
  });
  let mutationCalled = false;

  context.handleUnsubscribe_ = () => {
    mutationCalled = true;
    return { ok: true, title: 'mutated', message: 'mutated' };
  };
  context.getGlobalUnsubscribeUrl_ = () => 'https://script.google.com/macros/s/public-unsubscribe/exec';

  context.doGet({ parameter: { unsubscribe: 'lead-1' } });

  assert.equal(mutationCalled, false);
  assert.match(outputs[0], /method="post"/i);
  assert.match(outputs[0], /name="unsubscribe"/i);
  assert.match(outputs[0], /value="lead-1"/i);
  assert.match(outputs[0], /action="https:\/\/script\.google\.com\/macros\/s\/public-unsubscribe\/exec"/i);
  assert.match(outputs[0], /google\.script\.run/i);
  assert.match(outputs[0], /withSuccessHandler/i);
  assert.match(outputs[0], /confirmUnsubscribe/i);
  assert.match(outputs[0], /function showUnsubscribePending/i);
  assert.ok(
    outputs[0].indexOf('showUnsubscribePending();') < outputs[0].indexOf('\n            google.script.run'),
    'the confirmation page should paint success before starting the server call'
  );
});

test('unsubscribe confirmation marks pending before persistence and clears after success', () => {
  const properties = new Map();
  const events = [];
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties, events)
  });

  context.handleUnsubscribe_ = (leadId) => {
    events.push({ type: 'persist', leadId });
    return { ok: true, title: 'You are unsubscribed', message: 'Stopped.' };
  };

  const result = JSON.parse(JSON.stringify(context.confirmUnsubscribe('lead-1')));

  const unsubscribeEvents = events.filter((event) =>
    event.type === 'persist' || String(event.key || '').startsWith('pendingUnsubscribe:')
  );
  assert.deepEqual(unsubscribeEvents.map((event) => event.type), ['set', 'persist', 'delete']);
  assert.equal(properties.has('pendingUnsubscribe:lead-1'), false);
  assert.deepEqual(result, { ok: true, title: 'You are unsubscribed', message: 'Stopped.' });
});

test('unsubscribe confirmation keeps the pending stop when persistence fails', () => {
  const properties = new Map();
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties)
  });
  context.handleUnsubscribe_ = () => {
    throw new Error('Sheet write failed');
  };

  assert.throws(() => context.confirmUnsubscribe('lead-1'), /Sheet write failed/);
  assert.equal(properties.has('pendingUnsubscribe:lead-1'), true);
});

test('pending unsubscribe lead is excluded before send claiming', () => {
  const properties = new Map([['pendingUnsubscribe:lead-1', new Date().toISOString()]]);
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties),
    ScriptApp: {
      getService: () => ({ getUrl: () => '' })
    }
  });
  context.ensureDatabase_ = () => {};
  context.getCurrentUserEmail_ = () => 'sender@example.com';
  context.readObjects_ = (name) => {
    const tables = {
      Settings: [{ key: 'includeUnsubscribeFooter', value: 'false' }],
      Leads: [{
        id: 'lead-1',
        email: 'alex@example.com',
        campaignId: 'default',
        status: 'ready',
        currentStep: 1,
        nextSendAt: '2026-07-09T10:00:00.000Z'
      }, {
        id: 'lead-duplicate',
        email: 'alex@example.com',
        campaignId: 'default',
        status: 'ready',
        currentStep: 1,
        nextSendAt: '2026-07-09T10:00:00.000Z'
      }],
      Campaigns: [{ campaignId: 'default', automationStatus: 'manual' }],
      SequenceSteps: [{ campaignId: 'default', step: 1, subject: 'Hello', body: 'Hi', threadMode: 'new' }],
      SentEmails: [],
      SuppressionList: []
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };
  context.writeObjects_ = () => {
    throw new Error('a pending unsubscribe must not claim or rewrite the lead');
  };

  const claims = context.claimDueSends_(10);

  assert.deepEqual(Array.from(claims), []);
});

test('sendDueBatch rechecks unsubscribe markers created after claiming', () => {
  const properties = new Map();
  const events = [];
  const claim = {
    claimId: 'claim-1',
    lead: { id: 'lead-1', email: 'alex@example.com' },
    previous: { status: 'waiting', currentStep: 2 },
    sentStep: 2,
    wasWaiting: true
  };
  const context = loadCode({
    PropertiesService: scriptPropertiesStub(properties)
  });
  context.ensureDatabase_ = () => {};
  context.claimDueSends_ = () => {
    properties.set('pendingUnsubscribe:lead-1', new Date().toISOString());
    return [claim];
  };
  context.readObjects_ = (name) => {
    const tables = {
      Leads: [{
        id: 'lead-1',
        email: 'alex@example.com',
        status: 'sending',
        sendClaimId: 'claim-1'
      }],
      SuppressionList: []
    };
    return (tables[name] || []).map((item) => ({ ...item }));
  };
  context.sendCampaignMessage_ = () => {
    events.push('sent');
    return { getId: () => 'thread-1' };
  };
  context.finalizeSkippedClaimedSend_ = (receivedClaim, message) => {
    events.push(message);
  };
  context.finalizeClaimedSend_ = () => events.push('finalized');
  context.restoreClaimedSend_ = () => events.push('restored');
  context.getBootstrapData = () => ({ ok: true });

  context.sendDueBatch(1);

  assert.deepEqual(events, ['Skipped: unsubscribe requested']);
});

test('unsubscribe POST performs the existing unsubscribe mutation', () => {
  const outputs = [];
  const context = loadCode({
    HtmlService: htmlServiceStub(outputs)
  });
  const calls = [];

  context.confirmUnsubscribe = (leadId) => {
    calls.push(leadId);
    return { ok: true, title: 'You are unsubscribed', message: 'Stopped.' };
  };

  context.doPost({ parameter: { unsubscribe: 'lead-1' } });

  assert.deepEqual(calls, ['lead-1']);
  assert.match(outputs[0], /You are unsubscribed/);
});

test('unsubscribe confirmation stops every campaign enrollment immediately', () => {
  const { result, writes } = runUnsubscribeMutation({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    enrollments: [
      { enrollmentId: 'e-a', leadId: 'lead-1', campaignId: 'a', status: 'waiting', nextSendAt: '2026-07-12T10:00:00.000Z' },
      { enrollmentId: 'e-b', leadId: 'lead-1', campaignId: 'b', status: 'ready', nextSendAt: '2026-07-13T10:00:00.000Z' }
    ]
  });

  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.deepEqual(writes.CampaignEnrollments.map((row) => row.status), ['unsubscribed', 'unsubscribed']);
  assert.deepEqual(writes.CampaignEnrollments.map((row) => row.nextSendAt), ['', '']);
});

test('automated send only sends due leads from automatic campaigns', () => {
  const campaigns = [
    { campaignId: 'auto', name: 'Auto', automationStatus: 'automatic' },
    { campaignId: 'manual', name: 'Manual', automationStatus: 'manual' },
    { campaignId: 'paused', name: 'Paused', automationStatus: 'paused' }
  ];
  const leads = campaigns.map((campaign) => ({
    id: `lead-${campaign.campaignId}`,
    email: `${campaign.campaignId}@example.com`,
    firstName: campaign.name,
    campaignId: campaign.campaignId,
    status: 'ready',
    currentStep: 1,
    nextSendAt: '2026-07-09T10:00:00.000Z'
  }));

  const { appends } = runSendDueBatch({ campaigns, leads, automatedOnly: true });

  assert.deepEqual(appends.SentEmails.map((email) => email.recipient), ['auto@example.com']);
});

test('send claiming has no ColdPilot batch or daily cap', () => {
  const leads = Array.from({ length: 3 }, (_, index) => ({
    id: `lead-${index}`,
    email: `lead-${index}@example.com`,
    campaignId: 'auto',
    status: 'ready',
    currentStep: 1,
    nextSendAt: '2026-07-09T10:00:00.000Z'
  }));
  const harness = guardedClaimHarness({
    leads,
    campaigns: [{ campaignId: 'auto', automationStatus: 'automatic' }],
    sequence: [{ campaignId: 'auto', step: 1, subject: 'Hello', body: 'Hi', threadMode: 'new' }]
  });

  const claims = harness.claims(1, { automatedOnly: true });

  assert.equal(claims.length, 3);
});

test('one heartbeat claims all ten leads due this minute and leaves later leads queued', () => {
  const dueAt = new Date(Date.now() - 1000).toISOString();
  const laterAt = new Date(Date.now() + 3 * 60 * 1000).toISOString();
  const leads = Array.from({ length: 10 }, (_, index) => ({
    id: `due-${index}`,
    email: `due-${index}@example.com`,
    campaignId: 'auto',
    status: 'ready',
    currentStep: 1,
    nextSendAt: dueAt
  })).concat({
    id: 'later',
    email: 'later@example.com',
    campaignId: 'auto',
    status: 'ready',
    currentStep: 1,
    nextSendAt: laterAt
  });
  const harness = guardedClaimHarness({
    leads,
    campaigns: [{ campaignId: 'auto', automationStatus: 'automatic' }],
    sequence: [{ campaignId: 'auto', step: 1, subject: 'Hello', body: 'Hi', threadMode: 'new' }]
  });

  const claims = harness.claims(null, { automatedOnly: true });

  assert.equal(claims.length, 10);
  assert.deepEqual(Array.from(claims, (claim) => claim.lead.id), leads.slice(0, 10).map((lead) => lead.id));
  assert.equal(harness.leads().find((lead) => lead.id === 'later').status, 'ready');
});

test('manual send includes manual and automatic campaigns but skips paused campaigns', () => {
  const campaigns = [
    { campaignId: 'auto', name: 'Auto', automationStatus: 'automatic' },
    { campaignId: 'manual', name: 'Manual', automationStatus: 'manual' },
    { campaignId: 'paused', name: 'Paused', automationStatus: 'paused' }
  ];
  const leads = campaigns.map((campaign) => ({
    id: `lead-${campaign.campaignId}`,
    email: `${campaign.campaignId}@example.com`,
    firstName: campaign.name,
    campaignId: campaign.campaignId,
    status: 'ready',
    currentStep: 1,
    nextSendAt: '2026-07-09T10:00:00.000Z'
  }));

  const { appends } = runSendDueBatch({ campaigns, leads });

  assert.deepEqual(
    appends.SentEmails.map((email) => email.recipient),
    ['auto@example.com', 'manual@example.com']
  );
});

test('sendDueBatch reports when queued emails are not due yet', () => {
  const { result, appends } = runSendDueBatch({
    campaigns: [{ campaignId: 'manual', automationStatus: 'manual' }],
    leads: [{
      id: 'lead-future',
      email: 'future@example.com',
      firstName: 'Future',
      campaignId: 'manual',
      status: 'ready',
      currentStep: 1,
      nextSendAt: '2999-01-01T09:15:00.000Z'
    }]
  });

  assert.equal(result.sendSummary.claimed, 0);
  assert.equal(result.sendSummary.sent, 0);
  assert.equal(appends.SentEmails, undefined);
});

test('sendDueBatch reports Gmail failures instead of silent success', () => {
  const { result } = runSendDueBatch({
    campaigns: [{ campaignId: 'manual', automationStatus: 'manual' }],
    leads: [{
      id: 'lead-due',
      email: 'due@example.com',
      firstName: 'Due',
      campaignId: 'manual',
      status: 'ready',
      currentStep: 1,
      nextSendAt: '2020-01-01T09:15:00.000Z'
    }],
    sendError: new Error('Gmail quota exceeded')
  });

  assert.equal(result.sendSummary.claimed, 1);
  assert.equal(result.sendSummary.sent, 0);
  assert.equal(result.sendSummary.failed, 1);
  assert.match(result.sendSummary.errors[0], /Gmail quota exceeded/);
});

test('two campaigns due for one contact are both claimed and sent', () => {
  const dueAt = '2020-01-01T09:15:00.000Z';
  const { appends, enrollments } = runEnrollmentSendBatch({
    campaigns: [
      { campaignId: 'a', automationStatus: 'manual' },
      { campaignId: 'b', automationStatus: 'manual' }
    ],
    enrollments: [
      {
        enrollmentId: 'e-a',
        leadId: 'lead-1',
        campaignId: 'a',
        status: 'ready',
        currentStep: 1,
        nextSendAt: dueAt
      },
      {
        enrollmentId: 'e-b',
        leadId: 'lead-1',
        campaignId: 'b',
        status: 'ready',
        currentStep: 1,
        nextSendAt: dueAt
      }
    ]
  });

  assert.deepEqual(
    appends.SentEmails.map((row) => row.enrollmentId).sort(),
    ['e-a', 'e-b']
  );
  assert.deepEqual(
    enrollments.map((row) => row.status),
    ['done', 'done']
  );
  assert.deepEqual(
    enrollments.map((row) => row.threadId),
    ['thread-a', 'thread-b']
  );
});

test('missing or invalid sending times are never treated as due', () => {
  const context = loadCode();
  const now = new Date('2026-07-18T10:00:00.000Z');

  assert.equal(context.isSendDue_('', now), false);
  assert.equal(context.isSendDue_('not-a-date', now), false);
  assert.equal(context.isSendDue_('2026-07-18T09:59:00.000Z', now), true);
  assert.equal(context.sendTimeIssue_(''), 'Not sent: sending time is missing');
  assert.equal(context.sendTimeIssue_('not-a-date'), 'Not sent: sending time is invalid');
});

test('a missing campaign step is not replaced with step one and does not consume batch capacity', () => {
  const dueAt = '2020-01-01T09:15:00.000Z';
  const harness = guardedClaimHarness({
    campaigns: [{ campaignId: 'default', status: 'active', automationStatus: 'manual' }],
    sequence: [{
      campaignId: 'default',
      step: 1,
      subject: 'Correct message',
      body: 'Correct body',
      messageMode: 'plain',
      threadMode: 'new'
    }],
    leads: [{
      id: 'lead-missing-step',
      email: 'missing@example.com',
      campaignId: 'default',
      status: 'waiting',
      currentStep: 2,
      nextSendAt: dueAt
    }, {
      id: 'lead-valid',
      email: 'valid@example.com',
      campaignId: 'default',
      status: 'ready',
      currentStep: 1,
      nextSendAt: dueAt
    }]
  });

  const claims = harness.claims(1);

  assert.equal(claims.length, 1);
  assert.equal(claims[0].lead.id, 'lead-valid');
  assert.match(harness.leads()[0].lastActivity, /message 2 is missing/);
});

test('empty or invalid campaign messages are blocked before Gmail', () => {
  const harness = guardedClaimHarness({
    campaigns: [{ campaignId: 'default', status: 'active', automationStatus: 'automatic' }],
    sequence: [{
      campaignId: 'default',
      step: 1,
      subject: '',
      body: '',
      messageMode: 'plain',
      threadMode: 'new'
    }],
    leads: [{
      id: 'lead-1',
      email: 'alex@example.com',
      campaignId: 'default',
      status: 'ready',
      currentStep: 1,
      nextSendAt: '2020-01-01T09:15:00.000Z'
    }]
  });

  assert.equal(harness.claims(10, { automatedOnly: true }).length, 0);
  assert.match(harness.leads()[0].lastActivity, /subject is empty/);
});

test('pre-send guard blocks campaign content changed after claiming', () => {
  const originalStep = {
    campaignId: 'default',
    step: 1,
    subject: 'Original subject',
    body: 'Original body',
    messageMode: 'plain',
    threadMode: 'new'
  };
  const harness = guardedClaimHarness({
    campaigns: [{ campaignId: 'default', status: 'active', automationStatus: 'automatic' }],
    sequence: [originalStep],
    leads: [{
      id: 'lead-1',
      email: 'alex@example.com',
      campaignId: 'default',
      status: 'ready',
      currentStep: 1,
      nextSendAt: '2020-01-01T09:15:00.000Z'
    }]
  });
  const claim = harness.claims(1, { automatedOnly: true })[0];
  harness.setSequence([{ ...originalStep, body: 'Changed after claim' }]);

  assert.equal(harness.context.claimedSendBlockReason_(claim), 'Skipped: campaign message changed before send');
});

test('pre-send guard blocks recipient and campaign state changed after claiming', () => {
  const campaign = { campaignId: 'default', status: 'active', automationStatus: 'automatic' };
  const step = {
    campaignId: 'default',
    step: 1,
    subject: 'Hello',
    body: 'Body',
    messageMode: 'plain',
    threadMode: 'new'
  };
  const lead = {
    id: 'lead-1',
    email: 'alex@example.com',
    campaignId: 'default',
    status: 'ready',
    currentStep: 1,
    nextSendAt: '2020-01-01T09:15:00.000Z'
  };
  const recipientHarness = guardedClaimHarness({ campaigns: [campaign], sequence: [step], leads: [lead] });
  const recipientClaim = recipientHarness.claims(1, { automatedOnly: true })[0];
  recipientHarness.setLeads(recipientHarness.leads().map((row) => ({ ...row, email: 'other@example.com' })));
  assert.equal(recipientHarness.context.claimedSendBlockReason_(recipientClaim), 'Skipped: recipient changed or is invalid');

  const campaignHarness = guardedClaimHarness({ campaigns: [campaign], sequence: [step], leads: [lead] });
  const campaignClaim = campaignHarness.claims(1, { automatedOnly: true })[0];
  campaignHarness.setCampaigns([{ ...campaign, automationStatus: 'paused' }]);
  assert.equal(campaignHarness.context.claimedSendBlockReason_(campaignClaim), 'Skipped: campaign is no longer enabled for this send');
});

test('assignment rejects a stale campaign id instead of falling back to default', () => {
  assert.throws(() => runAssignCampaignWithoutBootstrap({
    leads: [{ id: 'lead-1', email: 'alex@example.com' }],
    campaigns: [{ campaignId: 'default', name: 'Default Campaign' }],
    campaignId: 'deleted-campaign'
  }), /valid campaign/);
});

test('saving rejects a stale campaign id instead of creating another campaign', () => {
  const context = loadCode();
  context.ensureDatabase_ = () => {};
  context.readObjects_ = (name) => name === 'Campaigns'
    ? [{ campaignId: 'default', name: 'Default Campaign' }]
    : [];

  assert.throws(
    () => context.saveCampaignSequence('deleted-campaign', 'Deleted Campaign', []),
    /no longer exists/
  );
});
