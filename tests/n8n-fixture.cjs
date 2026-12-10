const { readFileSync, writeFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

const fixtureDirectory = '/tmp/examples';
const tableName = 'MailSlurp invoice fixture';
const api = 'https://api.mailslurp.com';
const columns = [
	{ name: 'email_id', type: 'string' },
	{ name: 'invoice_number', type: 'string' },
	{ name: 'total', type: 'number' },
	{ name: 'currency', type: 'string' },
];

function patchExample(name, update) {
	const path = `${fixtureDirectory}/${name}.json`;
	const workflow = JSON.parse(readFileSync(path, 'utf8'));
	update(workflow);
	writeFileSync(path, JSON.stringify(workflow));
}

function prepare() {
	patchExample('wait-for-email', (workflow) => { workflow.id = 'mailslurpWaitDemo'; });
	patchExample('http-request-email', (workflow) => { workflow.id = 'mailslurpHttpDemo'; });
	patchExample('warmup-readiness', (workflow) => {
		workflow.id = 'mailslurpWarmupDemo';
		workflow.nodes.find(({ name }) => name === 'Get warmup readiness').parameters.programId = 'test-warmup';
	});
	const configureEsp = (workflow, id) => {
		workflow.id = id;
		for (const node of workflow.nodes) {
			if (node.type === 'n8n-nodes-base.wait') node.parameters.amount = 1;
			if (node.name === 'ESP settings') {
				node.parameters.jsCode = node.parameters.jsCode.replace('REPLACE_WITH_YOUR_VERIFIED_SENDER', 'sender@fixture.test');
			}
		}
	};
	patchExample('esp-inbox-placement', (workflow) => configureEsp(workflow, 'mailslurpPlacementDemo'));
	patchExample('esp-device-render', (workflow) => configureEsp(workflow, 'mailslurpRenderDemo'));

	patchExample('inbound-email-extraction', (workflow) => {
		workflow.id = 'mailslurpTriggerDemo';
		workflow.nodes.find(({ name }) => name === 'New invoice email').parameters.inboxId = 'test-inbox';
		workflow.nodes.find(({ name }) => name === 'Upsert by email ID').parameters.dataTableId = {
			__rl: true, value: tableName, mode: 'name',
		};
	});
}

async function status(path, method = 'GET') {
	const result = await fetch(api + path, { method, headers: { 'x-api-key': 'fixture-key' } });
	assert.equal(result.status, 200, `Fixture API ${path}`);
	return result.json();
}

async function eventually(check) {
	for (let n = 0; n < 30; n++) {
		const result = await check();
		if (result) return result;
		await delay(1000);
	}
	throw new Error('Timed out waiting for the n8n fixture.');
}

async function createFixtureTable() {
	const base = 'http://localhost:5678/rest';
	await eventually(async () => {
		try {
			return (await fetch('http://localhost:5678/healthz/readiness')).ok;
		} catch {
			return false;
		}
	});
	const owner = await fetch(base + '/owner/setup', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			firstName: 'MailSlurp', lastName: 'Fixture', email: 'owner@example.test',
			password: 'FixturePassword123',
		}),
	});
	assert.equal(owner.status, 200, `Fixture n8n owner setup: ${await owner.text()}`);
	const cookie = owner.headers.get('set-cookie').split(';')[0];
	const project = await fetch(base + '/projects/personal', { headers: { cookie } });
	assert.equal(project.status, 200, 'Fixture n8n personal project');
	const { data } = await project.json();
	const table = await fetch(`${base}/projects/${data.id}/data-tables`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', cookie },
		body: JSON.stringify({ name: tableName, columns }),
	});
	const body = await table.json();
	assert.ok(table.ok, `Fixture n8n table creation: ${table.status} ${body.message ?? ''}`);
	return body.data.id;
}

async function checkTrigger() {
	const { DatabaseSync } = require('node:sqlite');
	const tableId = await createFixtureTable();
	await eventually(async () => (await status('/_test/status')).webhook);
	const db = new DatabaseSync('/home/node/.n8n/database.sqlite', { readOnly: true });
	try {
		assert.match(tableId, /^[a-zA-Z0-9]+$/);
		const table = 'data_table_user_' + tableId;
		const query = db.prepare(`SELECT email_id, invoice_number, total, currency FROM "${table}"`);
		const count = db.prepare("SELECT count(*) AS completed FROM execution_entity WHERE workflowId = 'mailslurpTriggerDemo' AND status = 'success'");
		await status('/_test/deliver', 'POST');
		await eventually(() => count.get().completed === 1);
		await status('/_test/deliver', 'POST');
		await eventually(() => count.get().completed === 2);
		const rows = query.all().map((row) => ({ ...row }));
		assert.deepEqual(rows, [{ email_id: 'fixture-email', invoice_number: 'INV-TEST', total: 123.45, currency: 'USD' }]);
		console.log('Verified the registered webhook, two deliveries, extraction, and one persisted invoice row in n8n.');
	} finally {
		db.close();
	}
}

async function main() {
	switch (process.argv[2]) {
		case 'prepare':
			prepare();
			break;
		case 'wait': {
			const fixture = await status('/_test/status');
			assert.equal(fixture.emailId, 'received-email');
			console.log('Verified the send and wait template in n8n.');
			break;
		}
		case 'examples': {
			const fixture = await status('/_test/status');
			assert.match(fixture.subject, /^n8n HTTP example /);
			assert.ok(fixture.placementResults, 'The ESP test must return completed placement results.');
			assert.ok(fixture.renderResults, 'The ESP render must return completed render results.');
			assert.ok(fixture.warmupAnalytics, 'The warmup workflow must fetch delivery analytics.');
			console.log('Verified the HTTP Request, ESP placement, ESP device render, and warmup workflows in n8n.');
			break;
		}
		case 'trigger':
			await checkTrigger();
			break;
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
