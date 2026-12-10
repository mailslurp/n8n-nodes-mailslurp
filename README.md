# MailSlurp for n8n

Use a MailSlurp API key to send, receive and inspect email and SMS, check inbox placement,
render and audit email, monitor warmup, and return structured message data in n8n.

## Nodes

| Resource | Operations |
| --- | --- |
| Inbox | Create, find by name, get, get or create by name, and list |
| Email | Send, reply, get, list, wait for a matching email, and list or download attachments |
| SMS | List existing phone numbers, send, get, list, and wait for SMS |
| Inbox Placement | Prepare a test, confirm sending, get status, results and analysis |
| Device Render | Reserve an ingest address, get ingest status, render from email or HTML, list targets, and get the run and results |
| Email Audit | Audit stored email or HTML and retrieve a saved audit |
| AI Extraction | Validate an output schema and extract from email, SMS, or an attachment |
| Email Warmup | Create and list programs, read status/readiness/analytics, and explicitly start, pause, resume and stop |
| MailSlurp Trigger | Start a workflow on new email in an inbox or new SMS on a phone number |

Add a **MailSlurp API** credential in n8n. The key is passed as the `x-api-key` header to
`api.mailslurp.com`. See the [MailSlurp API reference](https://www.mailslurp.com/docs/api/).

**Find Inbox by Name** returns `exists: false` for a missing name. **Get or Create Inbox by
Name** creates on that result and returns `created`. Names are matched case-insensitively.
Provision a persistent inbox once, then use its ID in the trigger. Serialize concurrent first use
if you use get-or-create in a workflow. The REST lookup and creation are separate operations.

**Wait for Email** and **Wait for SMS** allow up to 25 seconds. Use **Since** and a matching
subject for a fresh email fixture. Use the Trigger for ongoing inbound automation. Give self-hosted
n8n an externally reachable HTTPS webhook URL. The Trigger registers and removes a MailSlurp
webhook, checks its signature and emits identifiers. Use **Get Email** or **Get SMS** when you
need the message. Design writes around the email/SMS ID because webhook delivery can be retried.
Use the execution error output for timed-out waits and reconcile a failed or ambiguous send
before replaying it.

## Import an example

In the n8n workflow editor, import a JSON file and select your **MailSlurp API** credential
on each MailSlurp node.

- [Send and receive with built-in HTTP Request nodes](examples/http-request-email.json) uses
  Header Auth with `x-api-key` on each request. It can run before installing the community node.
- [Send and wait for a matching email](examples/wait-for-email.json) creates a temporary inbox,
  sends a synthetic message and reads it back by its unique subject. The inbox expires after
  15 minutes.
- [Read a verification code from a test email](examples/otp-email-test.json) sends a synthetic
  code to a temporary inbox, waits for that run's email, then extracts the six-digit code as
  a string. Replace the fixture send with a code request from your own test app to adapt it.
- [Provision the inbound demo inbox](examples/ensure-demo-inbox.json) gives you the ID and
  address for the `n8n invoice demo` inbox. Run it before configuring the trigger.
- [Extract an invoice into an n8n Data Table](examples/inbound-email-extraction.json) takes an
  inbox ID, extracts invoice number, total and currency, then upserts by email ID. Create a Data
  Table with columns `email_id` (string), `invoice_number` (string), `total` (number) and
  `currency` (string). Select that table, set the trigger's inbox ID, and publish the workflow.
  Send synthetic invoice text to its address to try it.
- [Extract a reference from SMS](examples/inbound-sms-extraction.json) watches an existing
  MailSlurp phone number and upserts a Data Table row by SMS ID. Create `sms_id` and
  `reference` as text columns.
- [Test placement through your ESP](examples/esp-inbox-placement.json) sends campaign HTML to
  the seed recipients with the required tracking token in the subject. Set your verified sender
  in **ESP settings**, select your ESP's SMTP credential, and check the test on a manual run
  before adding a Schedule Trigger. The result contains the run state and available observations.
  Wait steps cap polling and preserve partial results when the workflow reaches its limit.
  [Placement guide](https://www.mailslurp.com/docs/inbox-placement-automation/).
- [Render and audit an ESP email](examples/esp-device-render.json) sends the ESP's message to a
  temporary render address, waits for ingest, then gets screenshots and QA when available. Set
  your verified sender and SMTP credential. Choose client target keys from **List Render Targets**.
  The template requests the MailSlurp email audit. Review its findings, provider warnings and
  per-target status alongside the screenshots. [Device preview guide](https://www.mailslurp.com/docs/device-renders/).

- [Monitor warmup readiness](examples/warmup-readiness.json) reads readiness and activity
  for an existing program. The workflow uses read operations and can be scheduled.

The ESP examples use 75-second n8n Wait steps between status requests. Use your ESP's native
node in place of the SMTP step if you send campaigns through its API. Update the acceptance
check to use that node's response before confirming the placement test. Placement and rendering can use your
account allowance. Warmup uses an existing verified sender connection and is controlled by
separate actions.

## Develop and test

```sh
npm ci
npm run lint
npm test
npm run dev
```

`npm test` compiles the package and checks request/response handling, trigger registration and
verification, and example references. To test the packaged connector on n8n 2.50.8 with a local
fixture API, run `bash tests/import-workflows.sh` after building. It exercises actual n8n
workflows for HTTP Request, email waits, a verification-code check, email and SMS webhook
replays, ESP placement,
device rendering and warmup. The fixture uses a local API and SMTP server. Docker and OpenSSL are required.

For a live test, configure the inbound extraction workflow on an externally reachable n8n test
instance with the permanent MailSlurp smoke-test account. Save successful workflow executions,
then set `MAILSLURP_SMOKE_API_KEY`, `N8N_URL`, `N8N_API_KEY` and `N8N_WORKFLOW_ID` in a shell and
run `npm run test:live`. The script sends a synthetic invoice, verifies the persisted row in n8n
and cleans up its temporary sender inbox. The demo inbox and records are kept for inspection.
The same check can run via the manual **Live email smoke test** GitHub workflow.

## Release

The release workflow runs against a version tag such as `v0.1.0`. Match the tag to the version
in `package.json`. The [release plan](RELEASE.md) documents the one-time npm setup scoped to
`n8n-nodes-mailslurp` and `.github/workflows/publish.yml`. Once npm trusts the workflow, push
the release tag. To retry, dispatch **Publish connector to npm** on that tag.
For provenance and n8n Cloud verification, use a public GitHub repo and npm package.
Submit the published package in the n8n Creator Portal.

- [n8n publishing and verification](https://docs.n8n.io/connect/create-nodes/deploy-your-node/submit-community-nodes/)
- [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
