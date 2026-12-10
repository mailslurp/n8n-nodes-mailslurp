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
					isValid: [emailEvent.messageId, smsEvent.messageId].includes(body.messageId) &&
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
			case 'POST /_test/deliver-sms': {
				const event = url.pathname === '/_test/deliver' ? emailEvent : smsEvent;
				const validSignature = url.searchParams.get('signature') !== 'invalid';
				const target = new URL(webhooks[event.eventName]);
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
				result = { emailId: received?.id ?? null, subject: received?.subject, webhooks, placementResults, renderResults, warmupAnalytics };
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
