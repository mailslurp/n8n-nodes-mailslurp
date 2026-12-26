const { createServer } = require('node:https');
const { readFileSync, writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { createServer: smtpServer } = require('node:net');

const inbox = {
	id: 'test-inbox',
	emailAddress: 'demo@example.test',
	createdAt: '2026-12-10T00:00:00Z',
};
let sent;
let received;
const webhooks = {};
const emailEvent = {
	messageId: 'fixture-event', eventName: 'NEW_EMAIL', webhookId: 'registered-webhook',
	inboxId: 'test-inbox', emailId: 'fixture-email',
};
const smsEvent = {
	messageId: 'fixture-sms-event', eventName: 'NEW_SMS', webhookId: 'registered-sms-webhook',
	smsId: 'fixture-sms',
};
const campaignEvent = {
	messageId: 'fixture-campaign-event', eventName: 'NEW_EMAIL', webhookId: 'campaign-webhook',
	inboxId: 'campaign-inbox', emailId: 'campaign-email',
};
const campaign = { resumeUrl: null, renderPolls: 0, shared: false, resumeDeleted: false, finished: false };
const submissions = [];
const placementRecipients = ['seed-1@fixture.test', 'seed-2@fixture.test'];
const renderRecipient = 'render@fixture.test';
let placementConfirmed = false;
let placementPolls = 0;
let ingestPolls = 0;
let renderPolls = 0;
let placementResults = false;
let renderResults = false;
let warmupAnalytics = false;

function smtpSession(socket) {
	socket.setEncoding('utf8');
	socket.write('220 fixture.test MailSlurp fixture\r\n');
	let buffer = '';
	let recipients = [];
	let message;
	socket.on('data', (chunk) => {
		buffer += chunk;
		let delimiter;
		while ((delimiter = buffer.indexOf('\r\n')) >= 0) {
			const line = buffer.slice(0, delimiter);
			buffer = buffer.slice(delimiter + 2);
			if (message !== undefined) {
				if (line === '.') {
					submissions.push({ recipients, message });
					message = undefined;
					recipients = [];
					socket.write('250 queued\r\n');
				} else {
					message += line + '\r\n';
				}
			} else if (/^(EHLO|HELO|MAIL FROM)/i.test(line)) {
				socket.write('250 fixture.test\r\n');
			} else if (/^RCPT TO:/i.test(line)) {
				const recipient = line.match(/<([^>]+)>/)?.[1];
				if (![...placementRecipients, renderRecipient].includes(recipient)) {
					socket.write('550 unknown fixture recipient\r\n');
				} else {
					recipients.push(recipient);
					socket.write('250 accepted\r\n');
				}
			} else if (line === 'DATA') {
				message = '';
				socket.write('354 end with a dot\r\n');
			} else if (line === 'QUIT') {
				socket.end('221 goodbye\r\n');
			} else {
				socket.write('500 unsupported SMTP command\r\n');
			}
		}
	});
}

smtpServer(smtpSession).listen(2525, '127.0.0.1');

const server = createServer({
	cert: readFileSync('/fixture/cert.pem'),
	key: readFileSync('/fixture/key.pem'),
}, async (request, response) => {
	const url = new URL(request.url, 'https://api.mailslurp.com');
	const packets = [];
	for await (const packet of request) packets.push(packet);
	const body = packets.length ? JSON.parse(Buffer.concat(packets).toString()) : {};
	try {
		assert.equal(request.headers['x-api-key'], 'fixture-key');
		let result;
		switch (`${request.method} ${url.pathname}`) {
			case 'POST /inboxes/withOptions':
				assert.equal(body.expiresIn, 900_000);
				result = inbox;
				break;
			case 'POST /inboxes/test-inbox/confirm':
				assert.deepEqual(body.to, [inbox.emailAddress]);
				assert.match(body.subject, /^n8n (MailSlurp demo|HTTP example|verification code demo) /);
				sent = body;
				result = { id: 'sent-email' };
				break;
			case 'GET /inboxes/10000000-0000-4000-8000-000000000002/sent/wait-for-captured':
				if (url.searchParams.get('to') === 'absent@example.test') {
					response.writeHead(408, { 'Content-Type': 'application/json' }).end('{}');
					return;
				}
				assert.equal(url.searchParams.get('to'), 'qa@example.test');
				assert.equal(url.searchParams.get('timeout'), '25000');
				assert.ok(Math.abs(Date.now() - Date.parse(url.searchParams.get('since'))) < 60000);
				result = {
					id: '10000000-0000-4000-8000-000000000001',
					inboxId: '10000000-0000-4000-8000-000000000002',
					virtualSend: true, transport: 'PUBLIC_EMAIL', to: ['qa@example.test'],
					createdAt: new Date().toISOString(), subject: 'Reset password',
				};
				break;
			case 'POST /waitForMatchingEmails':
				assert.equal(url.searchParams.get('inboxId'), inbox.id);
				assert.equal(url.searchParams.get('since'), inbox.createdAt);
				assert.equal(url.searchParams.get('timeout'), '25000');
				assert.equal(body.matches[0].value, sent.subject);
				result = [{ id: 'received-email' }];
				break;
			case 'GET /emails/received-email':
				result = { id: 'received-email', inboxId: inbox.id, subject: sent.subject, body: sent.body };
				received = result;
				break;
			case 'POST /inbox-placement-tests/prepare':
				assert.equal(body.fromEmail, 'sender@fixture.test');
				result = { id: 'placement-test', status: 'STAGED', trackingToken: 'fixture-tracking-token', seedAddresses: placementRecipients };
				break;
			case 'POST /inbox-placement-tests/placement-test/confirm-sent': {
				const send = submissions.find(({ message }) => message.includes('fixture-tracking-token'));
				assert.deepEqual(send?.recipients, placementRecipients, 'Confirm only after every seed has been sent');
				assert.equal(placementConfirmed, false, 'Confirm a placement test only once');
				placementConfirmed = true;
				result = { id: 'placement-test', status: 'MATCHING' };
				break;
			}
			case 'GET /inbox-placement-tests/placement-test':
				assert.ok(placementConfirmed);
				result = { id: 'placement-test', status: ++placementPolls === 1 ? 'MATCHING' : 'COMPLETE' };
				break;
			case 'GET /inbox-placement-tests/placement-test/results':
				assert.equal(placementPolls, 2);
				placementResults = true;
				result = { run: { id: 'placement-test', status: 'COMPLETE' }, results: { inbox: 2 }, spamScores: [] };
				break;
			case 'POST /emails/device-previews/import-addresses':
				assert.deepEqual(body.options, { targets: ['apple_mail_macos'], qa: { emailAudit: true } });
				result = { sessionId: 'ingest-session', emailAddress: renderRecipient, status: 'WAITING_FOR_EMAIL' };
				break;
			case 'GET /emails/device-previews/import-addresses/ingest-session':
				assert.ok(submissions.some(({ recipients }) => recipients.length === 1 && recipients[0] === renderRecipient));
				result = ++ingestPolls === 1 ? { status: 'WAITING_FOR_EMAIL' } : { status: 'RUN_CREATED', runId: 'render-run' };
				break;
			case 'GET /emails/device-previews/render-run':
				result = { runId: 'render-run', status: ++renderPolls === 1 ? 'CAPTURING' : 'COMPLETE' };
				break;
			case 'GET /emails/device-previews/render-run/results':
				assert.equal(renderPolls, 2);
				renderResults = true;
				result = { run: { runId: 'render-run', status: 'COMPLETE' }, targets: [], screenshots: [] };
				break;
			case 'GET /email-warmup/programs/test-warmup/readiness':
				result = { status: 'READY' };
				break;
			case 'GET /email-warmup/programs/test-warmup/analytics':
				assert.equal(url.searchParams.get('days'), '14');
				warmupAnalytics = true;
				result = { totalAcceptedSends: 2 };
				break;
			case 'GET /webhooks/paginated':
				result = { content: [], last: true };
				break;
			case 'POST /inboxes/campaign-inbox/webhooks':
				assert.equal(body.eventName, 'NEW_EMAIL');
				webhooks.CAMPAIGN_EMAIL = body.url;
				result = { id: campaignEvent.webhookId };
				break;
			case 'POST /emails/campaign-email/audit':
				result = { id: 'campaign-audit', analysis: { healthScore: 92, status: 'HEALTHY' } };
				break;
			case 'POST /emails/campaign-email/device-previews':
				result = { run: { runId: 'campaign-run', status: 'QUEUED' } };
				break;
			case 'POST /webhooks':
				assert.equal(body.eventName, 'DEVICE_PREVIEW_COMPLETED');
				assert.equal(body.entityId, 'campaign-run');
				assert.match(body.name, /^n8n resume: /);
				assert.match(body.url, /^http:\/\/localhost:5678\/webhook-waiting\//);
				campaign.resumeUrl = body.url;
				result = { id: 'campaign-resume-webhook' };
				break;
			case 'GET /emails/device-previews/campaign-run':
				campaign.renderPolls++;
				result = { runId: 'campaign-run', status: 'CAPTURING' };
				break;
			case 'GET /emails/device-previews/campaign-run/results':
				assert.ok(campaign.resumed, 'Read results only after the resume event');
				result = { run: { runId: 'campaign-run', status: 'COMPLETE' }, targets: [], screenshots: [] };
				break;
			case 'POST /emails/device-previews/campaign-run/share-links':
				campaign.shared = true;
				result = { shareUrl: 'https://app.mailslurp.com/device-previews/shared?token=fixture' };
				break;
			case 'DELETE /webhooks/campaign-resume-webhook':
				campaign.resumeDeleted = true;
				result = {};
				break;
			case 'POST /_test/resume-campaign': {
				assert.ok(campaign.resumeUrl, 'The workflow must register a resume webhook first');
				campaign.resumed = true;
				const resume = await fetch(campaign.resumeUrl, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'x-message-id': 'resume-event' },
					body: JSON.stringify({ messageId: 'resume-event', eventName: 'DEVICE_PREVIEW_COMPLETED', runId: 'campaign-run', status: 'COMPLETE' }),
				});
				assert.equal(resume.status, 200, `Resume returned ${resume.status}`);
				result = { resumed: true };
				break;
			}
			case 'POST /inboxes/test-inbox/webhooks':
				assert.equal(body.eventName, 'NEW_EMAIL');
				webhooks.NEW_EMAIL = body.url;
				result = { id: 'registered-webhook' };
				break;
			case 'POST /phone/numbers/test-phone/webhooks':
				assert.equal(body.eventName, smsEvent.eventName);
				webhooks.NEW_SMS = body.url;
				result = { id: smsEvent.webhookId };
				break;
			case 'POST /webhooks/verify':
				result = {
					isValid: [emailEvent.messageId, smsEvent.messageId, campaignEvent.messageId].includes(body.messageId) &&
						body.signature === 'fixture-signature',
				};
				break;
			case 'POST /ai/structured-content/email':
				assert.equal(body.emailId, 'fixture-email');
				assert.deepEqual(body.outputSchema.required, ['invoiceNumber', 'total', 'currency']);
				result = { result: { invoiceNumber: 'INV-TEST', total: 123.45, currency: 'USD' } };
				break;
			case 'POST /ai/structured-content/sms':
				assert.equal(body.smsId, smsEvent.smsId);
				assert.deepEqual(body.outputSchema.required, ['reference']);
				result = { result: { reference: 'ORDER-42' } };
				break;
			case 'POST /_test/deliver':
			case 'POST /_test/deliver-campaign':
			case 'POST /_test/deliver-sms': {
				const event = { '/_test/deliver': emailEvent, '/_test/deliver-campaign': campaignEvent }[url.pathname] ?? smsEvent;
				const validSignature = url.searchParams.get('signature') !== 'invalid';
				const target = new URL(webhooks[event === campaignEvent ? 'CAMPAIGN_EMAIL' : event.eventName]);
				assert.ok(['localhost', '127.0.0.1'].includes(target.hostname));
				const delivery = await fetch(target, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'x-message-id': event.messageId,
						'x-signature': validSignature ? 'fixture-signature' : 'invalid-signature',
					},
					body: JSON.stringify(event),
				});
				assert.equal(delivery.status, validSignature ? 200 : 401);
				result = { delivered: true };
				break;
			}
			case 'GET /_test/status':
				result = { emailId: received?.id ?? null, subject: received?.subject, webhooks, placementResults, renderResults, warmupAnalytics, campaign };
				break;
			default:
				throw new Error(`Unexpected fixture request ${request.method} ${url.pathname}`);
		}
		response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
	} catch (error) {
		console.error(error.message);
		response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: error.message }));
	}
});
server.listen(443, '127.0.0.1', () => writeFileSync('/tmp/mailslurp-mock-ready', 'ready'));
