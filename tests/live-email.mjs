import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const { MAILSLURP_SMOKE_API_KEY, N8N_API_KEY, N8N_URL, N8N_WORKFLOW_ID } = process.env;
for (const name of ['MAILSLURP_SMOKE_API_KEY', 'N8N_API_KEY', 'N8N_URL', 'N8N_WORKFLOW_ID']) {
	if (!process.env[name]) throw new Error(`Set ${name} to run the live test.`);
}

const n8nBase = new URL(N8N_URL);
assert(
	n8nBase.protocol === 'https:' ||
		(n8nBase.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(n8nBase.hostname)),
	'Use HTTPS for a remote n8n instance.',
);
const n8nApi = n8nBase.href.replace(/\/$/, '') + '/api/v1';
const workflowId = encodeURIComponent(N8N_WORKFLOW_ID);

async function api(base, headers, path, method = 'GET', body) {
	const response = await fetch(base + path, {
		method,
		headers: { ...headers, 'content-type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined,
		redirect: 'error',
		signal: AbortSignal.timeout(20_000),
	});
	if (!response.ok) throw new Error(`${method} ${path.split('?')[0]} returned HTTP ${response.status}.`);
	if (response.status === 204) return;
	const responseBody = await response.text();
	return responseBody ? JSON.parse(responseBody) : undefined;
}

const mail = (path, method, body) =>
	api('https://api.mailslurp.com', { 'x-api-key': MAILSLURP_SMOKE_API_KEY }, path, method, body);
const n8n = (path) => api(n8nApi, { 'x-n8n-api-key': N8N_API_KEY }, path);

const workflow = await n8n(`/workflows/${workflowId}`);
assert(workflow.active, 'Publish the inbound email extraction workflow before running this check.');
const trigger = workflow.nodes.find((node) => node.type === 'n8n-nodes-mailslurp.mailSlurpTrigger');
assert(trigger?.parameters.event === 'NEW_EMAIL', 'The smoke workflow must have the MailSlurp New Email trigger.');
const match = await mail('/inboxes/byName?name=n8n%20invoice%20demo');
assert(match.exists, 'Run the named inbox provisioning example with the smoke account first.');
assert(trigger.parameters.inboxId === match.inboxId, 'The active trigger must point at the smoke account demo inbox.');

const inbox = await mail(`/inboxes/${encodeURIComponent(match.inboxId)}`);
const invoiceNumber = `INV-${randomUUID().slice(0, 12)}`;
const started = Date.now();
const sender = await mail('/inboxes/withOptions', 'POST', { name: `n8n smoke ${invoiceNumber}`, expiresIn: 900_000 });

async function findPersistedInvoice() {
	const query = new URLSearchParams({ workflowId: N8N_WORKFLOW_ID, includeData: 'true', limit: '10' });
	const results = await n8n(`/executions?${query}`);
	for (const execution of results.data) {
		if (execution.status !== 'success' || Date.parse(execution.startedAt) < started) continue;
		const runData = execution.data?.resultData?.runData;
		const rows = runData?.['Upsert by email ID']?.at(-1)?.data?.main?.[0] ?? [];
		const result = rows.map(({ json }) => json).find((row) => row.invoice_number === invoiceNumber);
		if (result) return { result, executionId: execution.id };
	}
}

try {
	await mail(`/inboxes/${encodeURIComponent(sender.id)}/confirm`, 'POST', {
		to: [inbox.emailAddress],
		subject: `Synthetic n8n smoke invoice ${invoiceNumber}`,
		body: `Synthetic test invoice\nInvoice number: ${invoiceNumber}\nTotal amount: 123.45 USD`,
	});
	const deadline = Date.now() + 120_000;
	let persisted;
	while (!persisted && Date.now() < deadline) {
		persisted = await findPersistedInvoice();
		if (!persisted) await delay(5000);
	}
	assert(persisted, 'No successful workflow execution returned the persisted fixture row within two minutes.');
	assert.equal(persisted.result.total, 123.45);
	assert.equal(persisted.result.currency, 'USD');
	assert.ok(persisted.result.email_id);
	console.log(`Verified receipt, extraction and persistence in n8n execution ${persisted.executionId}.`);
} finally {
	await mail(`/inboxes/${encodeURIComponent(sender.id)}`, 'DELETE');
}
