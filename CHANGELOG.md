# Changelog

## Unreleased

- Add Wait for Captured Email with a timeout branch, optional body retrieval and native and HTTP workflow examples.

## 0.2.0

- Trigger events: Device Preview Finished, Device Preview Reviewed, Inbox Placement Test Finished,
  Tracked Email Opened, Tracked Email Replied, Tracked Link Clicked and Bounce.
- Webhook resource: Resume Workflow on Event pauses a workflow at a Wait node until one render
  run, placement test or tracked email changes, and Delete Webhook removes it afterwards.
- Email: Forward Email, Extract Verification Code and Read Attachment Text.
- SMS: Extract Verification Code.
- AI Extraction: Check Message asks yes-or-no questions about an email or SMS.
- Device Render: Create Share Link, Review Render and Get Review.
- Email Tracking: Track Email and Get Tracked Email.
- Inbox Placement: List Schedules and Run Schedule Now.
- Deliverability Check: Check Domain Authentication, Check Blacklists and Validate Email Addresses.
- Examples: preview each campaign and post it to Slack, hold a campaign until it is approved,
  and a weekly placement alert.

## 0.1.0

- First release: inboxes, email, SMS, inbox placement, device rendering, email audits, AI
  extraction, warmup, and New Email and New SMS triggers.
