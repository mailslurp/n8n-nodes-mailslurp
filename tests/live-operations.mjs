// Runs the MailSlurp node's operations against the real MailSlurp API without an n8n server:
//   MAILSLURP_SMOKE_API_KEY=... npm run test:live:operations
// Creates two short-lived inboxes, sends synthetic email between them and deletes them afterwards.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { MailSlurp } = require('../dist/nodes/MailSlurp/MailSlurp.node.js');
const key = process.env.MAILSLURP_SMOKE_API_KEY;
if (!key) throw new Error('Set MAILSLURP_SMOKE_API_KEY to run the live operation check.');
const api = 'https://api.mailslurp.com';

const defaults = new Map();
for (const field of new MailSlurp().description.properties) {
	const operation = field.displayOptions?.show?.operation?.[0];
	if (operation) defaults.set(`${operation}.${field.name}`, field.default);
}

async function http(request) {
	const url = new URL(request.url);
	for (const [name, value] of Object.entries(request.qs ?? {})) {
		if (value !== undefined) url.searchParams.set(name, String(value));
	}
	const response = await fetch(url, {
		method: request.method,
		headers: { 'x-api-key': key, 'content-type': 'application/json' },
		body: request.body === undefined ? undefined : JSON.stringify(request.body),
		signal: AbortSignal.timeout(request.timeout ?? 30_000),
	});
	const text = await response.text();
	if (!response.ok) {
		throw Object.assign(new Error(`${request.method} ${url.pathname} returned ${response.status}: ${text.slice(0, 200)}`), {
			statusCode: response.status,
		});
	}
	return text ? JSON.parse(text) : {};
}

async function run(operation, parameters) {
	const ctx = {
		getInputData: () => [{ json: {} }],
		getNode: () => ({ name: 'MailSlurp', type: 'n8n-nodes-mailslurp.mailSlurp', typeVersion: 1 }),
		continueOnFail: () => false,
		getNodeParameter: (name) => {
			const value = name === 'operation' ? operation : parameters[name] ?? defaults.get(`${operation}.${name}`);
			assert.notEqual(value, undefined, `${operation}: missing ${name}`);
			return typeof value === 'string' && value.startsWith('=') ? '' : value;
		},
		helpers: { httpRequestWithAuthentication: async (_credential, request) => http(request) },
	};
	const [items] = await new MailSlurp().execute.call(ctx);
	return items.map(({ json }) => json);
}
const one = async (operation, parameters) => (await run(operation, parameters))[0];

const inboxes = [];
const webhooks = [];
try {
	const sender = await one('createInbox', { inboxName: `n8n live sender ${Date.now()}`, expiresInMinutes: 30 });
	const receiver = await one('createInbox', { inboxName: `n8n live receiver ${Date.now()}`, expiresInMinutes: 30 });
	inboxes.push(sender.id, receiver.id);
	const since = new Date().toISOString();
	const html = '<html><body><h1>Invoice 1042</h1><p>Your verification code is 048271.</p><a href="https://www.mailslurp.com/">View invoice</a></body></html>';
	await one('sendEmail', { inboxId: sender.id, to: receiver.emailAddress, subject: 'n8n live 1042', body: html, isHtml: true });
	const email = await one('waitEmail', { inboxId: receiver.id, subject: 'n8n live 1042', since, timeoutSeconds: 25 });
	assert.ok(email.id);

	const code = await one('extractEmailCode', { emailId: email.id });
	assert.equal(code.code, '048271', JSON.stringify(code));
	console.log('extract verification code: ok');

	const checked = await one('checkMessage', { messageType: 'EMAIL', messageId: email.id, checks: 'Mentions invoice 1042\nIncludes a verification code' });
	assert.equal(checked.checks.length, 2);
	assert.equal(typeof checked.passed, 'boolean');
	console.log('check message with AI: ok', checked.status);

	const forwarded = await one('forwardEmail', { emailId: email.id, to: sender.emailAddress, subject: 'Fwd: n8n live 1042' });
	assert.ok(forwarded.id);
	console.log('forward email: ok');

	const tracked = await one('trackEmail', { html, recipient: receiver.emailAddress, subject: 'Tracked 1042', campaign: 'n8n live' });
	assert.ok(tracked.trackedEmailId);
	assert.notEqual(tracked.html, html);
	const activity = await one('getTrackedEmail', { trackedEmailId: tracked.trackedEmailId });
	assert.equal(activity.id ?? activity.trackedEmailId, tracked.trackedEmailId);
	console.log('track email and read activity: ok');

	const domain = await one('checkDomain', { domain: 'mailslurp.com' });
	assert.equal(typeof domain.healthScore, 'number');
	const addresses = await one('validateAddresses', { emailAddresses: `${receiver.emailAddress}, not-an-address` });
	assert.ok(addresses.invalid.includes('not-an-address'));
	try {
		const blacklist = await one('checkBlacklist', { domain: 'mailslurp.com' });
		assert.equal(typeof blacklist.listed, 'boolean');
	} catch (error) {
		assert.match(String(error.message), /Too many repeated blacklist checks/);
	}
	console.log('domain, blacklist and address checks: ok');

	const schedules = await run('listPlacementSchedules', {});
	assert.ok(Array.isArray(schedules));
	console.log('list placement schedules: ok', schedules.length);

	const [target] = await run('listRenderTargets', {});
	const render = await one('renderHtml', { html, subject: 'n8n live render', targetKeys: target.key ?? target.id ?? '' });
	const runId = render.runId ?? render.run?.runId ?? render.id;
	assert.ok(runId, JSON.stringify(render).slice(0, 300));
	const share = await one('createShareLink', { renderId: runId, label: 'n8n live' });
	assert.match(String(share.shareUrl), /^https:\/\//);
	const resume = await one('resumeOnEvent', { event: 'DEVICE_PREVIEW_COMPLETED', entityId: runId, resumeUrl: 'https://example.com/n8n-live-resume' });
	webhooks.push(resume.webhookId);
	assert.equal(resume.entityId, runId);
	const hook = await http({ method: 'GET', url: `${api}/webhooks/${resume.webhookId}` });
	assert.equal(hook.eventName, 'DEVICE_PREVIEW_COMPLETED');
	assert.equal(hook.entityId, runId);
	const deadline = Date.now() + 540_000;
	let delivered;
	while (!delivered && Date.now() < deadline) {
		const results = await http({ method: 'GET', url: `${api}/webhooks/${resume.webhookId}/results`, qs: { size: 20 } });
		delivered = (results.content ?? []).find((result) => result.webhookEvent === 'DEVICE_PREVIEW_COMPLETED');
		if (!delivered) await delay(5000);
	}
	assert.ok(delivered, 'DEVICE_PREVIEW_COMPLETED was not delivered to the resume URL');
	console.log('resume on device preview finished: delivered');
	await one('reviewRender', { renderId: runId, decision: 'APPROVED', comment: 'n8n live test' });
	const review = await one('getReview', { renderId: runId });
	assert.equal(review.latest?.decision ?? review.status, 'APPROVED');
	console.log('share, review and read review: ok');
	const removed = await one('deleteWebhook', { webhookId: resume.webhookId });
	assert.equal(removed.deleted, true);
	webhooks.pop();
} finally {
	for (const id of webhooks) await http({ method: 'DELETE', url: `${api}/webhooks/${id}` }).catch(() => {});
	for (const id of inboxes) await http({ method: 'DELETE', url: `${api}/inboxes/${id}` }).catch(() => {});
}
console.log('All live operation checks passed.');
