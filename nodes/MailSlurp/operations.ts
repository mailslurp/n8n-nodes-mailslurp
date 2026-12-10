import type { INodeProperties } from 'n8n-workflow';

type Field = Omit<INodeProperties, 'displayOptions'>;
type Operation = { name: string; value: string; fields: Field[] };

const string = (
	name: string,
	displayName: string,
	description: string,
	required = true,
): Field => ({
	displayName,
	name,
	description,
	required,
	type: 'string',
	default: '',
});
const text = (name: string, displayName: string, description: string, required = true): Field => ({
	...string(name, displayName, description, required),
	typeOptions: { rows: 4 },
});
const number = (
	name: string,
	displayName: string,
	description: string,
	value: number,
	min: number,
	max: number,
): Field => ({
	displayName,
	name,
	description,
	type: 'number',
	default: value,
	typeOptions: { minValue: min, maxValue: max, numberPrecision: 0 },
});
const boolean = (name: string, displayName: string, description: string): Field => ({
	displayName,
	name,
	description,
	type: 'boolean',
	default: false,
});
const json = (name: string, displayName: string, description: string, required = false): Field => ({
	displayName,
	name,
	description,
	required,
	type: 'json',
	default: '{}',
});
export const options = (
	name: string,
	displayName: string,
	description: string,
	values: { name: string; value: string }[],
	value = values[0].value,
): Field => ({
	displayName,
	name,
	description,
	type: 'options',
	options: values,
	default: value,
});

const inboxId = string('inboxId', 'Inbox ID', 'MailSlurp inbox ID');
const inboxName = string('inboxName', 'Inbox Name', 'Exact name of the inbox');
const phoneId = string('phoneId', 'Phone Number ID', 'ID of an existing MailSlurp phone number');
const emailId = string('emailId', 'Email ID', 'ID of the received MailSlurp email');
const smsId = string('smsId', 'SMS ID', 'ID of the received SMS message');
const attachmentId = string('attachmentId', 'Attachment ID', 'ID of the MailSlurp attachment');
const testId = string(
	'testId',
	'Placement Test ID',
	'ID returned when preparing the placement test',
);
const renderId = string(
	'renderId',
	'Render Run ID',
	'ID returned when starting or locating a render',
);
const sessionId = string(
	'sessionId',
	'Ingest Session ID',
	'Session ID returned when creating the render address',
);
const programId = string('programId', 'Program ID', 'MailSlurp warmup program ID');
const since = string(
	'since',
	'Since',
	'Only include messages received since this ISO 8601 timestamp',
	false,
);
const limit = number('limit', 'Limit', 'Max number of results to return', 50, 1, 250);
const timeout = number(
	'timeoutSeconds',
	'Timeout (Seconds)',
	'Maximum time this step waits. Use a trigger or an n8n Wait node for longer workflows.',
	10,
	1,
	25,
);
const schema = json(
	'outputSchema',
	'Output Schema',
	'MailSlurp structured output schema describing the fields to extract',
);
const transformId = string(
	'transformId',
	'Transformer ID',
	'Optional saved MailSlurp transformer ID',
	false,
);
const instructions = text(
	'instructions',
	'Instructions',
	'Optional extraction instructions',
	false,
);
const body = text('body', 'Body', 'Message content');
const html = boolean('isHtml', 'HTML', 'Whether the message body contains HTML');
const targetKeys = string(
	'targetKeys',
	'Target Keys',
	'Comma-separated target keys from List Render Targets. Leave blank to use MailSlurp defaults.',
	false,
);
const filterSubject = string(
	'subject',
	'Subject Contains',
	'Only match messages whose subject contains this text',
	false,
);
const subject = string('subject', 'Subject', 'Subject of the email');
const contents = [schema, transformId, instructions];
const renderFields = [
	targetKeys,
	boolean('qa', 'Run Quality Checks', 'Whether to request MailSlurp quality checks for the render'),
];
const placementFields = [
	string('senderDomain', 'Sender Domain', 'Domain of the sender the test will use', false),
	string(
		'fromEmail',
		'From Email',
		'Sender address that your email service provider will use',
		false,
	),
	options('segment', 'Seed List', 'Seed inboxes to include in the test', [
		{ name: 'All Inboxes', value: 'ALL_INBOXES' },
		{ name: 'Personal Inboxes', value: 'PERSONAL_INBOXES' },
		{ name: 'Professional Inboxes', value: 'PROFESSIONAL_INBOXES' },
	]),
];
const operation = (name: string, value: string, ...fields: Field[]): Operation => ({
	name,
	value,
	fields,
});

const resources = [
	{
		name: 'AI Extraction',
		value: 'extraction',
		operations: [
			operation('Extract From Attachment', 'extractAttachment', attachmentId, ...contents),
			operation(
				'Extract From Email',
				'extractEmail',
				emailId,
				options(
					'contentSelector',
					'Email Content',
					'Parts of the email available to the extractor',
					[
						{ name: 'Body', value: 'BODY' },
						{ name: 'Body and Attachments', value: 'BODY_ATTACHMENTS' },
						{ name: 'Raw Email', value: 'RAW' },
					],
				),
				...contents,
			),
			operation('Extract From SMS', 'extractSms', smsId, ...contents),
			operation('Validate Output Schema', 'validateSchema', schema),
		],
	},
	{
		name: 'Device Render',
		value: 'render',
		operations: [
			operation('Create Render Address', 'createRenderAddress', ...renderFields),
			operation('Get Render', 'getRender', renderId),
			operation('Get Render Address Status', 'getRenderAddress', sessionId),
			operation('Get Render Results', 'getRenderResults', renderId),
			operation('List Render Targets', 'listRenderTargets'),
			operation('Render Email', 'renderEmail', emailId, ...renderFields),
			operation(
				'Render HTML',
				'renderHtml',
				text('html', 'HTML', 'HTML content to render'),
				string('subject', 'Subject', 'Optional preview subject', false),
				...renderFields,
			),
		],
	},
	{
		name: 'Email',
		value: 'email',
		operations: [
			operation('Download Attachment', 'downloadAttachment', emailId, attachmentId),
			operation('Get Email', 'getEmail', emailId),
			operation('List Attachments', 'listAttachments', emailId),
			operation('List Emails', 'listEmails', inboxId, limit, since),
			operation('Reply to Email', 'replyEmail', emailId, body, html),
			operation(
				'Send Email',
				'sendEmail',
				inboxId,
				string('to', 'To', 'Comma-separated recipient addresses'),
				subject,
				body,
				html,
			),
			operation(
				'Wait for Email',
				'waitEmail',
				inboxId,
				filterSubject,
				since,
				timeout,
				boolean('unreadOnly', 'Unread Only', 'Whether to exclude messages already marked as read'),
			),
		],
	},
	{
		name: 'Email Audit',
		value: 'audit',
		operations: [
			operation('Audit Email', 'auditEmail', emailId),
			operation(
				'Audit HTML',
				'auditHtml',
				text('html', 'HTML', 'HTML content to audit'),
				string('subject', 'Subject', 'Optional subject for the audit', false),
				string('fromEmail', 'From Email', 'Optional sender address for the audit', false),
			),
			operation(
				'Get Audit',
				'getAudit',
				string('auditId', 'Audit ID', 'ID of a saved email audit'),
			),
		],
	},
	{
		name: 'Email Warmup',
		value: 'warmup',
		operations: [
			operation(
				'Create Program',
				'createWarmup',
				json(
					'program',
					'Program Options',
					'Warmup program settings for a verified sender, including goal, pacing, time zone, and attestations',
					true,
				),
			),
			operation(
				'Get Analytics',
				'getWarmupAnalytics',
				programId,
				number('days', 'Days', 'Number of days to include in the analytics', 14, 1, 30),
			),
			operation('Get Program', 'getWarmup', programId),
			operation('Get Readiness', 'getWarmupReadiness', programId),
			operation('List Programs', 'listWarmup', limit),
			operation('Pause Program', 'pauseWarmup', programId),
			operation('Resume Program', 'resumeWarmup', programId),
			operation('Start Program', 'startWarmup', programId),
			operation('Stop Program', 'stopWarmup', programId),
		],
	},
	{
		name: 'Inbox',
		value: 'inbox',
		operations: [
			operation(
				'Create Inbox',
				'createInbox',
				string('inboxName', 'Inbox Name', 'Optional display name for the new inbox', false),
				number(
					'expiresInMinutes',
					'Expiration (Minutes)',
					'Minutes until the inbox expires. Use 0 for no automatic expiration.',
					0,
					0,
					1440,
				),
			),
			operation('Find Inbox by Name', 'findInbox', inboxName),
			operation('Get Inbox', 'getInbox', inboxId),
			operation(
				'Get or Create Inbox by Name',
				'ensureInbox',
				inboxName,
				number(
					'expiresInMinutes',
					'Expiration (Minutes)',
					'Minutes until a newly created inbox expires. Use 0 for no automatic expiration.',
					0,
					0,
					1440,
				),
			),
			operation('List Inboxes', 'listInboxes', limit),
		],
	},
	{
		name: 'Inbox Placement',
		value: 'placement',
		operations: [
			operation('Confirm Placement Send', 'confirmPlacement', testId),
			operation('Get Placement Analysis', 'getPlacementAnalysis', testId),
			operation('Get Placement Results', 'getPlacementResults', testId),
			operation('Get Placement Test', 'getPlacement', testId),
			operation('Prepare Placement Test', 'preparePlacement', ...placementFields),
		],
	},
	{
		name: 'SMS',
		value: 'sms',
		operations: [
			operation('Get SMS', 'getSms', smsId),
			operation('List Phone Numbers', 'listPhones', limit),
			operation('List SMS', 'listSms', phoneId, limit, since),
			operation(
				'Send SMS',
				'sendSms',
				phoneId,
				string('to', 'To', 'Destination phone number in E.164 format'),
				body,
			),
			operation(
				'Wait for SMS',
				'waitSms',
				phoneId,
				since,
				timeout,
				boolean('unreadOnly', 'Unread Only', 'Whether to exclude messages already marked as read'),
			),
		],
	},
];

export const properties: INodeProperties[] = [
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		noDataExpression: true,
		options: resources.map(({ name, value }) => ({ name, value })),
		default: 'inbox',
	},
	...resources.flatMap(({ value: resource, operations }) => [
		{
			displayName: 'Operation',
			name: 'operation',
			type: 'options' as const,
			noDataExpression: true,
			displayOptions: { show: { resource: [resource] } },
			options: operations.map(({ name, value }) => ({ name, value, action: name })),
			default: operations[0].value,
		},
		...operations.flatMap(({ value, fields }) =>
			fields.map((field) => ({
				...field,
				displayOptions: { show: { resource: [resource], operation: [value] } },
			})),
		),
	]),
];
