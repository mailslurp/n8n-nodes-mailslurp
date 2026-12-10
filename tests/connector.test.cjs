const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MailSlurp } = require('../dist/nodes/MailSlurp/MailSlurp.node');
const { MailSlurpTrigger } = require('../dist/nodes/MailSlurp/MailSlurpTrigger.node');
const { MailSlurpApi } = require('../dist/credentials/MailSlurpApi.credentials');

const endpoint = 'https://api.mailslurp.com';
const defaults = new Map();
const description = new MailSlurp().description;
for (const field of description.properties) {
	const operation = field.displayOptions?.show?.operation?.[0];
	if (operation) defaults.set(`${operation}.${field.name}`, field.default);
}

function mock(parameters, responses, custom = {}) {
	const calls = [];
	const staticData = {};
	const ctx = {
		getInputData: () => [{ json: {} }],
		getNode: () => ({ name: 'MailSlurp' }),
		continueOnFail: () => false,
		getNodeParameter: (name) => {
			const value = parameters[name] ?? defaults.get(`${parameters.operation}.${name}`);
			assert.notEqual(value, undefined, `Missing parameter ${name}`);
			return value;
		},
		getNodeWebhookUrl: () => 'https://example.test/webhook/test',
		getWorkflowStaticData: () => staticData,
		helpers: {
			httpRequestWithAuthentication: async (credential, request) => {
				assert.equal(credential, 'mailSlurpApi');
				assert.ok(request.url.startsWith(endpoint + '/'));
				calls.push({ ...request, url: request.url.slice(endpoint.length) });
				assert.ok(responses.length, 'Unexpected extra MailSlurp request');
				const response = responses.shift();
				if (response instanceof Error) throw response;
				return response;
			},
			returnJsonArray: (json) => [{ json }],
		},
		...custom,
	};
	return { ctx, calls, staticData };
}

async function action(operation, params, responses) {
	const fixture = mock({ operation, ...params }, responses);
	const result = await new MailSlurp().execute.call(fixture.ctx);
	return { items: result[0].map((item) => item.json), ...fixture };
}

test('uses a fixed API host and injects the API key through n8n credentials', () => {
	const credential = new MailSlurpApi();
	assert.equal(credential.authenticate.properties.headers['x-api-key'], '={{$credentials.apiKey}}');
	assert.deepEqual(credential.test.request, { baseURL: endpoint, url: '/user/info' });
});

test('reuses a named inbox and creates only when MailSlurp returns exists false', async () => {
	const existing = await action('ensureInbox', { inboxName: 'invoice ingest' }, [
		{ exists: true, inboxId: 'existing' }, { id: 'existing', emailAddress: 'first@example.test' },
	]);
	assert.equal(existing.items[0].created, false);
	assert.deepEqual(existing.calls.map(({ method, url }) => [method, url]), [
		['GET', '/inboxes/byName'], ['GET', '/inboxes/existing'],
	]);
	const absent = await action('ensureInbox', { inboxName: 'invoice ingest', expiresInMinutes: 10 }, [
		{ exists: false }, { id: 'new', emailAddress: 'new@example.test' },
	]);
	assert.equal(absent.items[0].created, true);
	assert.deepEqual(absent.calls[1].body, { name: 'invoice ingest', expiresIn: 600_000 });
	const lookup = await action('findInbox', { inboxName: 'unknown' }, [{ exists: false }]);
	assert.deepEqual(lookup.items, [{ exists: false, name: 'unknown' }]);
});

test('does not create an inbox after an authentication or transport error', async () => {
	const { ctx, calls } = mock({ operation: 'ensureInbox', inboxName: 'invoice' }, [new Error('credential rejected')]);
	await assert.rejects(new MailSlurp().execute.call(ctx), /credential rejected/);
	assert.equal(calls.length, 1);
});

test('lists across pages and truncates to limit', async () => {
	const items = Array.from({ length: 80 }, (_, index) => ({ id: index }));
	const actual = await action('listEmails', { inboxId: 'box', limit: 55 }, [
		{ content: items.slice(0, 50), last: false }, { content: items.slice(50), last: true },
	]);
	assert.deepEqual(actual.items, items.slice(0, 55));
	assert.deepEqual(actual.calls.map(({ qs }) => [qs.page, qs.size]), [[0, 50], [1, 50]]);
});

test('waits by exact inbox, start time, and matching subject with bounded time', async () => {
	const result = await action('waitEmail', {
		inboxId: 'box', since: '2026-12-10T00:00:00.000Z', subject: 'fixture', timeoutSeconds: 25,
	}, [[{ id: 'email' }], { id: 'email', body: 'body' }]);
	assert.equal(result.items[0].body, 'body');
	assert.equal(result.calls[0].url, '/waitForMatchingEmails');
	assert.equal(result.calls[0].qs.timeout, 25_000);
	assert.equal(result.calls[0].timeout, 30_000);
	assert.deepEqual(result.calls[0].body.matches, [{ field: 'SUBJECT', should: 'CONTAIN', value: 'fixture' }]);
	assert.equal(result.calls[1].url, '/emails/email');

	const invalid = mock({ operation: 'waitEmail', inboxId: 'box', timeoutSeconds: 90 }, []);
	await assert.rejects(new MailSlurp().execute.call(invalid.ctx), /between 1 and 25/);
	assert.equal(invalid.calls.length, 0);
});

test('propagates MailSlurp send failure without replaying the write', async () => {
	const { ctx, calls } = mock({
		operation: 'sendEmail', inboxId: 'sender', to: 'first@example.test, second@example.test',
		subject: 'fixture', body: 'content',
	}, [new Error('uncertain SMTP response')]);
	await assert.rejects(new MailSlurp().execute.call(ctx), /uncertain SMTP response/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, '/inboxes/sender/confirm');
	assert.deepEqual(calls[0].body.to, ['first@example.test', 'second@example.test']);
});

test('returns an email attachment as n8n binary data with its filename and MIME type', async () => {
	const { ctx, calls } = mock({ operation: 'downloadAttachment', emailId: 'email', attachmentId: 'file' }, [
		{ name: 'invoice.txt', contentType: 'text/plain' },
		{ base64FileContents: Buffer.from('invoice fixture').toString('base64'), sizeBytes: 15 },
	]);
	ctx.helpers.prepareBinaryData = async (data, fileName, mimeType) => {
		assert.equal(data.toString(), 'invoice fixture');
		return { fileName, mimeType };
	};
	const [[result]] = await new MailSlurp().execute.call(ctx);
	assert.equal(result.binary.data.fileName, 'invoice.txt');
	assert.equal(result.binary.data.mimeType, 'text/plain');
	assert.equal(result.json.attachmentId, 'file');
	assert.deepEqual(calls.map(({ url }) => url), [
		'/emails/email/attachments/file/metadata', '/emails/email/attachments/file/base64',
	]);
});

test('sends and waits for SMS with the existing phone resource ID', async () => {
	const send = await action('sendSms', {
		phoneId: 'phone', to: '+15550100000', body: 'fixture',
	}, [{ id: 'sent' }]);
	assert.deepEqual(send.calls[0].qs, { fromPhoneId: 'phone' });
	const wait = await action('waitSms', { phoneId: 'phone', timeoutSeconds: 10 }, [{ id: 'sms' }]);
	assert.equal(wait.calls[0].url, '/waitForLatestSms');
	assert.equal(wait.calls[0].body.phoneNumberId, 'phone');
	assert.equal(wait.calls[0].body.timeout, 10_000);
});

test('keeps the placement test staged until a separate confirmation', async () => {
	const preparation = await action('preparePlacement', { senderDomain: 'example.test' }, [
		{ id: 'test', trackingToken: 'token', seedAddresses: ['seed@example.test'] },
	]);
	assert.equal(preparation.calls[0].url, '/inbox-placement-tests/prepare');
	assert.equal(preparation.items[0].trackingToken, 'token');
	const confirmation = await action('confirmPlacement', { testId: 'test' }, [{ id: 'test' }]);
	assert.equal(confirmation.calls[0].url, '/inbox-placement-tests/test/confirm-sent');
});

test('returns render and audit data and sends structured extraction settings', async () => {
	const render = await action('createRenderAddress', { targetKeys: 'apple_mail_macos', qa: true }, [
		{ sessionId: 'session', emailAddress: 'render@example.test' },
	]);
	assert.deepEqual(render.calls[0].body, { options: { targets: ['apple_mail_macos'], qa: { emailAudit: true } } });
	const extraction = await action('extractEmail', {
		emailId: 'email', outputSchema: '{"type":"object"}', instructions: 'Extract invoice details',
	}, [{ result: { invoiceNumber: '123' } }]);
	assert.deepEqual(extraction.calls[0].body.outputSchema, { type: 'object' });
	assert.deepEqual(extraction.items, [{ result: { invoiceNumber: '123' } }]);
	const audit = await action('auditEmail', { emailId: 'email' }, [{ id: 'audit', analysis: { healthScore: 80 } }]);
	assert.equal(audit.calls[0].url, '/emails/email/audit');
	assert.equal(audit.items[0].analysis.healthScore, 80);
});

test('reads the current version before starting a warmup program', async () => {
	const start = await action('startWarmup', { programId: 'program' }, [{ version: 3 }, { id: 'program' }]);
	assert.deepEqual(start.calls.map(({ method }) => method), ['GET', 'POST']);
	assert.deepEqual(start.calls[1].body, { expectedVersion: 3 });
});

test('reconciles a matching trigger subscription and deletes only its registered webhook', async () => {
	const { default: setup } = new MailSlurpTrigger().webhookMethods;
	const { ctx, calls, staticData } = mock({ event: 'NEW_EMAIL', inboxId: 'box' }, [
		{ content: [
			{ id: 'other', eventName: 'NEW_EMAIL', url: 'https://example.test/webhook/test' },
			{ id: 'ours', eventName: 'NEW_EMAIL', url: 'https://example.test/webhook/test', name: 'n8n MailSlurp Trigger' },
		], last: true },
		Object.assign(new Error('already removed'), { statusCode: 404 }),
	]);
	assert.equal(await setup.checkExists.call(ctx), true);
	assert.equal(staticData.webhookId, 'ours');
	assert.equal(await setup.delete.call(ctx), true);
	assert.equal(calls[1].url, '/webhooks/ours');
	assert.equal(staticData.webhookId, undefined);
});

test('registers and verifies a phone webhook without emitting untrusted message content', async () => {
	const trigger = new MailSlurpTrigger();
	let status;
	const { ctx, calls } = mock({ event: 'NEW_SMS', phoneId: 'phone' }, [{ id: 'webhook' }, { isValid: true }], {
		getHeaderData: () => ({ 'x-message-id': 'event', 'x-signature': 'signature' }),
		getBodyData: () => ({ messageId: 'event', webhookId: 'webhook', eventName: 'NEW_SMS', smsId: 'sms', body: 'untrusted' }),
		getResponseObject: () => ({ status: (code) => { status = code; return { json() {} }; } }),
	});
	assert.equal(await trigger.webhookMethods.default.create.call(ctx), true);
	assert.equal(calls[0].url, '/phone/numbers/phone/webhooks');
	const verified = await trigger.webhook.call(ctx);
	assert.deepEqual(verified.workflowData[0][0].json, {
		eventName: 'NEW_SMS', messageId: 'event', webhookId: 'webhook', smsId: 'sms', phoneId: 'phone',
	});
	assert.deepEqual(calls[1].body, { messageId: 'event', signature: 'signature' });
	ctx.getHeaderData = () => ({ 'x-message-id': 'other', 'x-signature': 'signature' });
	assert.deepEqual(await trigger.webhook.call(ctx), { noWebhookResponse: true });
	assert.equal(status, 401);
	assert.equal(calls.length, 2);
});

test('example workflows refer to registered operations, parameters and real connections', () => {
	const trigger = new MailSlurpTrigger();
	const types = {
		'n8n-nodes-mailslurp.mailSlurp': description.properties,
		'n8n-nodes-mailslurp.mailSlurpTrigger': trigger.description.properties,
	};
	const examples = path.join(__dirname, '../examples');
	for (const file of fs.readdirSync(examples).filter((name) => name.endsWith('.json'))) {
		const workflow = JSON.parse(fs.readFileSync(path.join(examples, file)));
		const names = new Set(workflow.nodes.map((node) => node.name));
		for (const [origin, { main }] of Object.entries(workflow.connections)) {
			assert.ok(names.has(origin), `${file}: unknown connection origin`);
			for (const { node } of main.flat()) assert.ok(names.has(node), `${file}: unknown connection target`);
		}
		for (const node of workflow.nodes) {
			const fields = types[node.type];
			if (!fields) continue;
			const allowed = new Set(fields.filter(({ displayOptions }) =>
				Object.entries(displayOptions?.show ?? {}).every(([key, values]) => values.includes(node.parameters[key])),
			).map(({ name }) => name));
			for (const name of Object.keys(node.parameters)) {
				assert.ok(allowed.has(name), `${file}: invalid ${node.name} parameter ${name}`);
			}
			if (node.parameters.operation) {
				const selector = fields.find(({ name, displayOptions }) => name === 'operation' &&
					displayOptions.show.resource.includes(node.parameters.resource));
				assert.ok(selector?.options.some(({ value }) => value === node.parameters.operation));
			}
		}
	}
});
