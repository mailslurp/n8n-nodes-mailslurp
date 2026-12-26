const { readFileSync, writeFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

const fixtureDirectory = '/tmp/examples';
const invoiceTable = 'MailSlurp invoice fixture';
const smsTable = 'MailSlurp SMS fixture';
const api = 'https://api.mailslurp.com';
const invoiceColumns = [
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
	patchExample('http-sandbox-capture', (workflow) => { workflow.id = 'msHttpCaptureDemo'; });
	patchExample('sandbox-capture', (workflow) => { workflow.id = 'mailslurpCaptureDemo'; });
	for (const name of ['http-sandbox-capture', 'sandbox-capture']) {
		const original = readFileSync(`${fixtureDirectory}/${name}.json`, 'utf8');
		const miss = JSON.parse(original.replaceAll('qa@example.test', 'absent@example.test'));
		miss.id += 'Miss';
		miss.name += ' timeout';
		writeFileSync(`${fixtureDirectory}/${name}-miss.json`, JSON.stringify(miss));
	}
	patchExample('wait-for-email', (workflow) => { workflow.id = 'mailslurpWaitDemo'; });
	patchExample('otp-email-test', (workflow) => { workflow.id = 'mailslurpOtpDemo'; });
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
			__rl: true, value: invoiceTable, mode: 'name',
		};
	});
	patchExample('campaign-preview-to-slack', (workflow) => {
		workflow.id = 'mailslurpPreviewDemo';
		workflow.nodes.find(({ name }) => name === 'New campaign email').parameters.inboxId = 'campaign-inbox';
		const post = workflow.nodes.find(({ name }) => name === 'Post to Slack');
		post.type = 'n8n-nodes-base.noOp';
		post.typeVersion = 1;
		post.parameters = {};
	});
	patchExample('inbound-sms-extraction', (workflow) => {
		workflow.id = 'mailslurpSmsDemo';
		workflow.nodes.find(({ name }) => name === 'New SMS').parameters.phoneId = 'test-phone';
		workflow.nodes.find(({ name }) => name === 'Upsert by SMS ID').parameters.dataTableId = {
			__rl: true, value: smsTable, mode: 'name',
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

async function createFixtureTables() {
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
	const tables = {};
	const smsColumns = ['sms_id', 'reference'].map((name) => ({ name, type: 'string' }));
	for (const [name, columns] of [[invoiceTable, invoiceColumns], [smsTable, smsColumns]]) {
		const table = await fetch(`${base}/projects/${data.id}/data-tables`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', cookie },
			body: JSON.stringify({ name, columns }),
		});
		const body = await table.json();
		assert.ok(table.ok, `Fixture n8n table creation: ${table.status} ${body.message ?? ''}`);
		assert.match(body.data.id, /^[a-zA-Z0-9]+$/);
		tables[name] = 'data_table_user_' + body.data.id;
	}
	return tables;
}

async function checkTriggers() {
	const { DatabaseSync } = require('node:sqlite');
	const tables = await createFixtureTables();
	await eventually(async () => {
		const { webhooks } = await status('/_test/status');
		return webhooks.NEW_EMAIL && webhooks.NEW_SMS && webhooks.CAMPAIGN_EMAIL;
	});
	const db = new DatabaseSync('/home/node/.n8n/database.sqlite', { readOnly: true });
	try {
		const count = db.prepare("SELECT count(*) AS completed FROM execution_entity WHERE workflowId = ? AND status = 'success'");
		await status('/_test/deliver-sms?signature=invalid', 'POST');
		assert.equal(count.get('mailslurpSmsDemo').completed, 0);
		for (const [path, workflowId] of [
			['/_test/deliver', 'mailslurpTriggerDemo'],
			['/_test/deliver-sms', 'mailslurpSmsDemo'],
		]) {
			await status(path, 'POST');
			await eventually(() => count.get(workflowId).completed === 1);
			await status(path, 'POST');
			await eventually(() => count.get(workflowId).completed === 2);
		}

		const executions = db.prepare('SELECT status FROM execution_entity WHERE workflowId = ? ORDER BY id');
		await status('/_test/deliver-campaign', 'POST');
		await eventually(() => executions.all('mailslurpPreviewDemo').some(({ status }) => status === 'waiting'));
		const paused = (await status('/_test/status')).campaign;
		assert.equal(paused.renderPolls, 1, 'Check the run once before pausing');
		assert.equal(paused.shared, false, 'Pause before reading screenshots');
		await status('/_test/resume-campaign', 'POST');
		await eventually(() => executions.all('mailslurpPreviewDemo').at(-1)?.status === 'success');
		const finished = (await status('/_test/status')).campaign;
		assert.ok(finished.shared && finished.resumeDeleted, 'Share the preview and remove the resume webhook after resuming');
		console.log('Verified the preview workflow pauses at the Wait node and resumes on the MailSlurp event.');

		const invoice = db.prepare(`SELECT email_id, invoice_number, total, currency FROM "${tables[invoiceTable]}"`);
		assert.deepEqual(invoice.all().map((row) => ({ ...row })), [
			{ email_id: 'fixture-email', invoice_number: 'INV-TEST', total: 123.45, currency: 'USD' },
		]);
		const sms = db.prepare(`SELECT sms_id, reference FROM "${tables[smsTable]}"`);
		assert.deepEqual(sms.all().map((row) => ({ ...row })), [
			{ sms_id: 'fixture-sms', reference: 'ORDER-42' },
		]);
		console.log('Verified email and SMS webhook registration, invalid signature rejection, and one row per message after replay.');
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
		case 'otp': {
			const execution = readFileSync('/tmp/otp-execution.log', 'utf8');
			assert.match(execution, /"verificationCode":\s*"048271"/);
			console.log('Verified the OTP workflow preserves the leading zero in the extracted code.');
			break;
		}
		case 'capture': {
			const execution = readFileSync('/tmp/execution.log', 'utf8');
			if (process.argv[3].endsWith('Miss')) {
				assert.match(execution, /"found":\s*false/);
				assert.match(execution, /"recipient":\s*"absent@example.test"/);
			} else {
				assert.match(execution, /"found":\s*true/);
				assert.match(execution, /"recipient":\s*"qa@example.test"/);
			}
			break;
		}
		case 'examples': {
			const fixture = await status('/_test/status');
			assert.match(fixture.subject, /^n8n HTTP example /);
			assert.ok(fixture.placementResults, 'The ESP test must return completed placement results.');
			assert.ok(fixture.renderResults, 'The ESP render must return completed render results.');
			assert.ok(fixture.warmupAnalytics, 'The warmup workflow must fetch delivery analytics.');
			console.log('Verified native and HTTP sandbox capture, HTTP Request, ESP placement, ESP device render, and warmup workflows in n8n.');
			break;
		}
		case 'trigger':
			await checkTriggers();
			break;
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
