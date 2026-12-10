import { NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { getPages, type Page, request } from './transport';

type Result = IDataObject | IDataObject[];

export async function executeOperation(
	context: IExecuteFunctions,
	operation: string,
	item: number,
): Promise<Result> {
	const string = (name: string) => (context.getNodeParameter(name, item) as string).trim();
	const text = (name: string) => context.getNodeParameter(name, item) as string;
	const bool = (name: string) => context.getNodeParameter(name, item) as boolean;
	const number = (name: string, min: number, max: number) => {
		const value = Number(context.getNodeParameter(name, item));
		if (!Number.isInteger(value) || value < min || value > max) {
			throw new NodeOperationError(
				context.getNode(),
				`${name} must be an integer between ${min} and ${max}.`,
			);
		}
		return value;
	};
	const id = (name: string) => encodeURIComponent(string(name));
	const csv = (name: string) =>
		string(name)
			.split(',')
			.map((part) => part.trim())
			.filter(Boolean);
	const object = (name: string): IDataObject => {
		const value = context.getNodeParameter(name, item);
		let parsed: unknown = value;
		if (typeof value === 'string') {
			try {
				parsed = JSON.parse(value);
			} catch {
				throw new NodeOperationError(context.getNode(), `${name} must be a valid JSON object.`);
			}
		}
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new NodeOperationError(context.getNode(), `${name} must be a JSON object.`);
		}
		return parsed as IDataObject;
	};

	const get = (path: string, query?: IDataObject) =>
		request<IDataObject>(context, 'GET', path, { query });
	const post = (path: string, body?: IDataObject) =>
		request<IDataObject>(context, 'POST', path, { body });
	const list = (path: string, filters: IDataObject = {}) =>
		getPages(
			(page, size) =>
				request<Page<IDataObject>>(context, 'GET', path, {
					query: { ...filters, page, size },
				}),
			number('limit', 1, 250),
		);

	const createInbox = () => {
		const minutes = number('expiresInMinutes', 0, 1440);
		return post('/inboxes/withOptions', {
			name: string('inboxName') || undefined,
			expiresIn: minutes > 0 ? minutes * 60_000 : undefined,
		});
	};
	const renderOptions = (): IDataObject => {
		const targets = csv('targetKeys');
		return {
			targets: targets.length ? targets : undefined,
			qa: bool('qa') ? { emailAudit: true } : undefined,
		};
	};
	const extract = (source: string, field: string) => {
		const outputSchema = object('outputSchema');
		const transformId = string('transformId');
		if (!transformId && Object.keys(outputSchema).length === 0) {
			throw new NodeOperationError(
				context.getNode(),
				'Enter an output schema or a saved transformer ID.',
			);
		}
		return post(`/ai/structured-content/${source}`, {
			[field]: string(field),
			outputSchema: Object.keys(outputSchema).length ? outputSchema : undefined,
			transformId: transformId || undefined,
			instructions: string('instructions') || undefined,
			contentSelector: source === 'email' ? string('contentSelector') : undefined,
		});
	};
	const setWarmupState = async (command: string) => {
		const path = `/email-warmup/programs/${id('programId')}`;
		const program = await get(path);
		if (!Number.isInteger(program.version))
			throw new NodeOperationError(
				context.getNode(),
				'MailSlurp did not return a warmup program version.',
			);
		return post(`${path}/${command}`, { expectedVersion: program.version });
	};

	switch (operation) {
		case 'createInbox':
			return createInbox();
		case 'getInbox':
			return get(`/inboxes/${id('inboxId')}`);
		case 'findInbox':
		case 'ensureInbox': {
			const name = string('inboxName');
			if (!name) throw new NodeOperationError(context.getNode(), 'Inbox name is required.');
			const match = await get('/inboxes/byName', { name });
			if (match.exists === true && typeof match.inboxId === 'string') {
				return {
					...(await get(`/inboxes/${encodeURIComponent(match.inboxId)}`)),
					exists: true,
					created: false,
				};
			}
			if (match.exists !== false)
				throw new NodeOperationError(
					context.getNode(),
					'MailSlurp returned an invalid inbox lookup result.',
				);
			if (operation === 'findInbox') return { exists: false, name };
			return { ...(await createInbox()), exists: true, created: true };
		}
		case 'listInboxes':
			return getPages(
				(pageIndex, pageSize) =>
					request<Page<IDataObject>>(context, 'POST', '/inboxes/search', {
						body: { pageIndex, pageSize, sortDirection: 'DESC' },
					}),
				number('limit', 1, 250),
			);
		case 'listEmails':
			return list(`/inboxes/${id('inboxId')}/emails/paginated`, {
				since: string('since') || undefined,
				sort: 'DESC',
			});
		case 'listAttachments':
			return request<IDataObject[]>(context, 'GET', `/emails/${id('emailId')}/attachments`);
		case 'getEmail':
			return get(`/emails/${id('emailId')}`);
		case 'sendEmail': {
			const to = csv('to');
			if (!to.length)
				throw new NodeOperationError(context.getNode(), 'Enter at least one recipient.');
			return post(`/inboxes/${id('inboxId')}/confirm`, {
				to,
				subject: string('subject'),
				body: text('body'),
				isHTML: bool('isHtml'),
			});
		}
		case 'replyEmail':
			return request<IDataObject>(context, 'PUT', `/emails/${id('emailId')}`, {
				body: { body: text('body'), isHTML: bool('isHtml') },
			});
		case 'waitEmail': {
			const timeout = number('timeoutSeconds', 1, 25) * 1000;
			const query = {
				inboxId: string('inboxId'),
				timeout,
				unreadOnly: bool('unreadOnly'),
				since: string('since') || undefined,
				sort: 'DESC',
			};
			const subject = string('subject');
			if (!subject) {
				return request<IDataObject>(context, 'GET', '/waitForLatestEmail', {
					query,
					timeout: timeout + 5_000,
				});
			}
			const matches = await request<IDataObject[]>(context, 'POST', '/waitForMatchingEmails', {
				query: { ...query, count: 1 },
				body: { matches: [{ field: 'SUBJECT', should: 'CONTAIN', value: subject }] },
				timeout: timeout + 5_000,
			});
			const match = matches[0];
			if (typeof match?.id !== 'string')
				throw new NodeOperationError(
					context.getNode(),
					'No matching email arrived within the wait.',
				);
			return get(`/emails/${encodeURIComponent(match.id)}`);
		}
		case 'listPhones':
			return list('/phone/numbers');
		case 'listSms':
			return list('/sms', {
				phoneNumber: string('phoneId'),
				since: string('since') || undefined,
				sort: 'DESC',
			});
		case 'getSms':
			return get(`/sms/${id('smsId')}`);
		case 'sendSms':
			return request<IDataObject>(context, 'POST', '/sms/send', {
				query: { fromPhoneId: string('phoneId') },
				body: { to: string('to'), body: text('body') },
			});
		case 'waitSms': {
			const timeout = number('timeoutSeconds', 1, 25) * 1000;
			return request<IDataObject>(context, 'POST', '/waitForLatestSms', {
				body: {
					phoneNumberId: string('phoneId'),
					timeout,
					sortDirection: 'DESC',
					unreadOnly: bool('unreadOnly'),
					since: string('since') || undefined,
				},
				timeout: timeout + 5_000,
			});
		}
		case 'validateSchema':
			return post('/ai/structured-content/validate', object('outputSchema'));
		case 'extractEmail':
			return extract('email', 'emailId');
		case 'extractSms':
			return extract('sms', 'smsId');
		case 'extractAttachment':
			return extract('attachment', 'attachmentId');
		case 'preparePlacement':
			return post('/inbox-placement-tests/prepare', {
				requestedSegment: string('segment'),
				senderDomain: string('senderDomain') || undefined,
				fromEmail: string('fromEmail') || undefined,
				publicShareRequested: false,
				addressFormat: 'COMMA',
			});
		case 'confirmPlacement':
			return post(`/inbox-placement-tests/${id('testId')}/confirm-sent`);
		case 'getPlacement':
			return get(`/inbox-placement-tests/${id('testId')}`);
		case 'getPlacementResults':
			return get(`/inbox-placement-tests/${id('testId')}/results`);
		case 'getPlacementAnalysis':
			return get(`/inbox-placement-tests/${id('testId')}/analysis`);
		case 'createRenderAddress':
			return post('/emails/device-previews/import-addresses', { options: renderOptions() });
		case 'getRenderAddress':
			return get(`/emails/device-previews/import-addresses/${id('sessionId')}`);
		case 'renderEmail':
			return post(`/emails/${id('emailId')}/device-previews`, renderOptions());
		case 'renderHtml':
			return post('/emails/device-previews/import/html', {
				html: text('html'),
				subject: string('subject') || undefined,
				options: renderOptions(),
			});
		case 'getRender':
			return get(`/emails/device-previews/${id('renderId')}`);
		case 'getRenderResults':
			return get(`/emails/device-previews/${id('renderId')}/results`);
		case 'listRenderTargets': {
			const result = await get('/device-preview-targets');
			return result.targets as IDataObject[];
		}
		case 'auditEmail':
			return post(`/emails/${id('emailId')}/audit`);
		case 'auditHtml':
			return post('/email-audits', {
				htmlBody: text('html'),
				subject: string('subject') || undefined,
				fromAddress: string('fromEmail') || undefined,
			});
		case 'getAudit':
			return get(`/email-audits/${id('auditId')}`);
		case 'createWarmup':
			return post('/email-warmup/programs', object('program'));
		case 'getWarmup':
			return get(`/email-warmup/programs/${id('programId')}`);
		case 'listWarmup':
			return list('/email-warmup/programs');
		case 'getWarmupReadiness':
			return get(`/email-warmup/programs/${id('programId')}/readiness`);
		case 'getWarmupAnalytics':
			return get(`/email-warmup/programs/${id('programId')}/analytics`, {
				days: number('days', 1, 30),
			});
		case 'startWarmup':
			return setWarmupState('start');
		case 'pauseWarmup':
			return setWarmupState('pause');
		case 'resumeWarmup':
			return setWarmupState('resume');
		case 'stopWarmup':
			return setWarmupState('stop');
		default:
			throw new NodeOperationError(
				context.getNode(),
				`Unsupported MailSlurp operation: ${operation}.`,
			);
	}
}

export async function downloadAttachment(
	context: IExecuteFunctions,
	item: number,
): Promise<INodeExecutionData> {
	const emailId = context.getNodeParameter('emailId', item) as string;
	const attachmentId = context.getNodeParameter('attachmentId', item) as string;
	const path = `/emails/${encodeURIComponent(emailId.trim())}/attachments/${encodeURIComponent(attachmentId.trim())}`;
	const metadata = await request<{ name?: string; contentType?: string }>(
		context,
		'GET',
		`${path}/metadata`,
	);
	const file = await request<{
		base64FileContents: string;
		contentType?: string;
		sizeBytes?: number;
	}>(context, 'GET', `${path}/base64`);
	const binary = await context.helpers.prepareBinaryData(
		Buffer.from(file.base64FileContents, 'base64'),
		metadata.name || attachmentId,
		file.contentType || metadata.contentType,
	);
	return {
		json: {
			emailId,
			attachmentId,
			fileName: binary.fileName,
			mimeType: binary.mimeType,
			sizeBytes: file.sizeBytes,
		},
		binary: { data: binary },
		pairedItem: { item },
	};
}
