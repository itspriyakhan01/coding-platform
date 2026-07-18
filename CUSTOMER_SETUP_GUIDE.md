# ColdPilot Customer Setup Guide

ColdPilot is a private cold outreach dashboard that runs inside your own Google account. It uses your Google Sheet for data and your Gmail/Google Workspace account for sending and reply tracking.

## What You Need

- A Google or Google Workspace account
- Access to Google Sheets
- Access to Google Apps Script at https://script.google.com
- The ColdPilot app files from the `coldpilot-app/` folder:
  - `coldpilot-app/Code.gs`
  - `coldpilot-app/Index.html`
  - `coldpilot-app/Client.html`
  - `coldpilot-app/Styles.html`
  - optional `demo-leads.csv`

## Important Sending Note

ColdPilot does not bypass Google sending limits. Your monthly and daily email volume depends on your Google account or Google Workspace limits, sender reputation, and safe sending practices.

ColdPilot supports two unsubscribe modes:

```text
Reply unsubscribe = easiest private setup
Clickable unsubscribe = one-click unsubscribe link in each email
```

For one-click unsubscribe, you will paste your public web app URL into the `Public unsubscribe URL` field in ColdPilot Settings. Only use the clickable setup if your ColdPilot copy includes dashboard access protection, so the public URL can unsubscribe recipients without exposing the dashboard.

## Step 1: Create Your Data Sheet

1. Go to https://sheets.new
2. Rename the spreadsheet to:

```text
ColdPilot Data
```

3. Copy the spreadsheet ID from the browser URL.

Example URL:

```text
https://docs.google.com/spreadsheets/d/1ABCxyz1234567890/edit
```

The spreadsheet ID is:

```text
1ABCxyz1234567890
```

Keep this ID ready.

## Step 2: Create The Apps Script Project

1. Go to https://script.google.com
2. Click `New project`
3. Rename the project to:

```text
ColdPilot
```

4. Open the default `Code.gs` file.
5. Delete everything inside it.
6. Paste the full contents of `coldpilot-app/Code.gs`.

Google's official Apps Script docs also show that a standalone script can be created from https://script.google.com by clicking `New project`.

## Step 3: Add The HTML Files

In the Apps Script editor:

1. Click the plus button next to `Files`.
2. Choose `HTML`.
3. Create a file named:

```text
Index
```

4. Paste the full contents of `coldpilot-app/Index.html`.
5. Repeat with the matching files from `coldpilot-app/` for:

```text
Client
Styles
```

Make sure the Apps Script file names are exactly:

```text
Code.gs
Index.html
Client.html
Styles.html
```

Apps Script may show the HTML files as `Index`, `Client`, and `Styles` in the file list. That is normal.

## Step 4: Connect Your Google Sheet

At the top of `coldpilot-app/Code.gs`, find:

```js
const SPREADSHEET_ID = '...';
```

Replace whatever is between the quotes with your spreadsheet ID.

Example:

```js
const SPREADSHEET_ID = '1ABCxyz1234567890';
```

Click `Save`.

## Step 5: Initialize The Database

1. In the Apps Script toolbar, open the function dropdown.
2. Select:

```text
setupDatabase
```

3. Click `Run`.
4. Google will ask for authorization.
5. Choose your Google account.
6. Review the permissions.
7. Click `Allow`.

Apps Script asks for authorization when a script uses private Google services like Sheets or Gmail.

After the function runs, go back to your `ColdPilot Data` spreadsheet. You should see tabs like:

```text
Leads
Campaigns
SequenceSteps
Replies
SentEmails
Settings
SuppressionList
```

## Step 6: Update Your Settings

Open the `Settings` tab in your `ColdPilot Data` spreadsheet.

Update these rows:

```text
dailyCap
physicalAddress
includeUnsubscribeFooter
unsubscribeBaseUrl
```

Recommended values:

```text
dailyCap = 25
physicalAddress = your business mailing address
includeUnsubscribeFooter = true
unsubscribeBaseUrl = leave blank for now
```

You will add `unsubscribeBaseUrl` later from the dashboard Settings screen if you choose clickable one-click unsubscribe.

## Step 7: Deploy The Dashboard

1. In Apps Script, click `Deploy`.
2. Click `New deployment`.
3. Next to `Select type`, click the gear/settings icon.
4. Choose `Web app`.
5. Description:

```text
ColdPilot Dashboard
```

6. For the private reply-based setup, set:

```text
Execute as: Me
Who has access: Only myself
```

7. If your ColdPilot copy includes dashboard access protection and you want one-click unsubscribe links, use:

```text
Execute as: Me
Who has access: Anyone
```

This lets recipients open only the unsubscribe page. Do not use `Anyone` on an unprotected dashboard.

8. Click `Deploy`.
9. Copy the web app URL.

Google's official Apps Script docs describe deploying a script as a web app from `Deploy > New deployment > Web app`.

## Step 8: Open ColdPilot

1. Paste the web app URL in your browser.
2. The ColdPilot dashboard should open.
3. You should see:

```text
Dashboard
Leads
Campaign
Queue
Settings
```

If you see a loading or permission error, make sure:

- `SPREADSHEET_ID` is correct
- `setupDatabase` already ran
- you are logged into the same Google account that created the Apps Script project

## Step 9: Import Leads

1. Open the dashboard.
2. Click `Import CSV`.
3. Choose your CSV file.

Supported columns:

```csv
email,firstName,company,intro,campaign
```

You can test with the included `demo-leads.csv`.

## Step 10: Edit Your Campaign

1. Open the `Campaign` tab.
2. Edit the subject and body for each message.
3. Choose `Automation`:

```text
Manual = sends only when you click Send batch
Automatic = built-in background checks can send due leads for this campaign
Paused = no sends for this campaign
```

4. Set `Sending time` with the calendar and clock field.
5. Choose `Thread behavior`:

```text
Start new thread = send this message as a fresh email conversation
Follow up in same thread = reply inside the existing Gmail thread
```

Message 1 always starts a new thread. Follow-up messages usually use `Follow up in same thread`.

6. Click `Add message` if the campaign needs another follow-up.
7. Click `Remove` on any extra message you do not want.
8. Use these merge fields:

```text
{{firstName}}
{{company}}
{{intro}}
```

9. Click `Save campaign`.

ColdPilot sends each message when its `Sending time` becomes due. Message 1 controls when new ready leads start the campaign. Later messages control when follow-ups become due.

## Step 11: Configure Unsubscribe Handling

ColdPilot can add unsubscribe handling automatically. You do not need to manually add unsubscribe text or buttons to every campaign message.

In the dashboard `Settings` tab, keep `Add unsubscribe footer to every email` checked if you want ColdPilot to append the unsubscribe footer to every campaign message and every follow-up step. Uncheck it only if you are adding your own compliant unsubscribe text inside every email template.

### Option A: Reply-Based Unsubscribe

```text
unsubscribeBaseUrl = leave blank
```

When `unsubscribeBaseUrl` is blank and `Add unsubscribe footer to every email` is checked, ColdPilot automatically adds this style of footer to every outgoing campaign email:

```text
--
Reply unsubscribe if you do not want more notes.
Mailing address: your business mailing address
```

If someone replies with any of these phrases, ColdPilot marks them as unsubscribed and adds them to the suppression list:

```text
unsubscribe
remove me
opt out
stop emailing
do not email
```

This is the simplest private setup.

### Option B: One-Click Unsubscribe Link

Use this if you want a clickable unsubscribe button/link in every outgoing email.

Important: your ColdPilot copy must include dashboard access protection before you make the web app public. The unsubscribe page must be public, but the dashboard should not be public.

In the ColdPilot dashboard:

1. Open `Settings`.
2. Find `Unsubscribe links`.
3. Paste your public web app URL into:

```text
Public unsubscribe URL
```

4. Click `Save settings`.

The URL usually looks like:

```text
https://script.google.com/macros/s/AKfy.../exec
```

You can paste the full URL or just the `AKfy...` deployment ID.

After this is saved, ColdPilot automatically adds a clickable unsubscribe link to every outgoing campaign email while `Add unsubscribe footer to every email` is checked.

Plain-text emails get:

```text
--
Unsubscribe: https://script.google.com/macros/s/AKfy.../exec?unsubscribe=lead_id
Mailing address: your business mailing address
```

HTML emails get an `Unsubscribe` button in the footer.

When a recipient clicks the link:

1. ColdPilot opens the unsubscribe page.
2. The lead status changes to:

```text
unsubscribed
```

3. Their email is added to the `SuppressionList` tab.
4. Future sends skip that email address.
5. The recipient sees a confirmation page.

### Update Your Mailing Address

1. Open the `Settings` tab in your `ColdPilot Data` spreadsheet.
2. Find: 

```text
physicalAddress
```

3. Replace the placeholder with your business mailing address.

This address is included in the email footer.

### Dashboard Safety Note

Do not make an unprotected dashboard public just for clickable unsubscribe.

If your deployment is private, use reply-based unsubscribe. If your deployment is public for one-click unsubscribe, make sure the dashboard itself requires the owner account and only the unsubscribe URL is open to recipients.

### What Happens When Someone Unsubscribes

When a recipient replies `unsubscribe` or clicks the one-click unsubscribe link:

1. The lead status changes to:

```text
unsubscribed
```

2. Their email is added to the `SuppressionList` tab.
3. Future sends skip that email address.
4. If you import the same email again later, ColdPilot keeps it suppressed.

## Step 12: Send A Test First

Before sending to real leads:

1. Add your own email address as a test lead.
2. Open the `Queue` tab.
3. Send a small batch of 1 email.
4. Confirm the email arrives.
5. Reply to it from the recipient inbox.
6. Click `Sync replies`.
7. Confirm the lead status changes to `replied`.
8. Test reply unsubscribe by replying:

```text
unsubscribe
```

The lead should change to `unsubscribed`.

Also check the `SuppressionList` tab. Your test email should be listed there after the unsubscribe reply is synced.
 
## Step 13: Automatic Sending

Nothing extra needs to be installed from `Settings`.

When a campaign is set to `Automatic` and saved, ColdPilot prepares its recurring Apps Script check in the background. Google may ask for authorization the first time this happens.

Automatic sending only sends due leads from campaigns set to `Automatic`. Campaigns set to `Manual` still require the `Send batch` button, and campaigns set to `Paused` do not send.

Exact campaign times are checked automatically about every minute. A message scheduled for 10:00 may send on the next check after 10:00, not exactly at the second.

The `Queue` tab only shows leads scheduled to send within the next 24 hours.

## Daily Use

1. Import leads.
2. Check the `Campaign` tab.
3. Review the next 24 hours in the `Queue`.
4. Send a small batch.
5. Sync replies.
6. Watch statuses in the `Leads`, `Replies`, and `SentEmails` sheets.

Start conservatively. Do not upload thousands of leads and send all at once.

## Common Fixes

### The dashboard says it cannot find a sheet

Check the `SPREADSHEET_ID` at the top of `coldpilot-app/Code.gs`.

### Emails are not sending

Check that you authorized the script with the correct Google account and that your Gmail account can send normally.

### Replies are not syncing

Click `Sync replies` manually first. Also make sure you replied to the same thread that ColdPilot sent.

### Leads are imported as unassigned

Use `Default Campaign` in the `campaign` column, or assign the leads from the `Leads` tab.

### The email footer shows the wrong address

Open the `Settings` tab in your data spreadsheet and update `physicalAddress`.

## Safety Notes

- Use accurate sender identity.
- Include a real business mailing address if required by your local rules.
- Respect opt-outs and bounced emails.
- Keep volume conservative.
- Your Google account controls actual send limits.

## Official References

- Create a standalone Apps Script project: https://developers.google.com/apps-script/guides/standalone
- Deploy Apps Script as a web app: https://developers.google.com/apps-script/guides/web
- Apps Script authorization: https://developers.google.com/apps-script/guides/services/authorization
- Apps Script installable triggers: https://developers.google.com/apps-script/guides/triggers/installable
