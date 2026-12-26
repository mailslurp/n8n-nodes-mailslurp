import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	JsonObject,
} from 'n8n-workflow';
import { getPages, type Page, request, responseStatus } from './transport';

type Result = IDataObject | IDataObject[];

const CODE_OPTIONS = {
	method: 'AUTO',
	allowFallback: true,
	minLength: 4,
	maxLength: 10,
	maxCandidates: 5,
};
const AI_OPTIONS = { model: 'BALANCED_V1', maxTokens: 4000, maxCandidates: 5, maxOutputTokens: 2000 };
/** Name prefix for webhooks that resume a waiting workflow. Used to clean up abandoned ones. */
export const RESUME_PREFIX = 'n8n resume';
const RENDER_FINISHED = new Set(['COMPLETE', 'PARTIAL_COMPLETE', 'FAILED']);
const PLACEMENT_FINISHED = new Set([
	'COMPLETE',
	'COMPLETED',
	'TIMED_OUT',
	'CANCELLED',
	'FAILED',
	'PARTIAL',
	'EXPIRED',
]);

function codeResult(result: IDataObject): IDataObject {
	const candidates = Array.isArray(result.candidates) ? result.candidates : [];
	return {
		found: result.found === true,
		code: typeof result.code === 'string' ? result.code : '',
		method: result.methodUsed ?? '',
		candidates: candidates.map((candidate) =>
			typeof candidate === 'string' ? candidate : String((candidate as IDataObject)?.code ?? ''),
		),
	};
}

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

	const deleteWebhook = async (webhook: string) => {
		try {
			await request(context, 'DELETE', `/webhooks/${encodeURIComponent(webhook)}`);
			return true;
		} catch (error) {
			if (responseStatus(error) === 404) return false;
			throw new NodeApiError(context.getNode(), error as JsonObject);
		}
	};
	// A workflow stopped while waiting never resumes, so its webhook would keep posting to a dead
	// URL. Remove resume webhooks older than seven days. Best effort: never fails the step.
	const removeAbandonedResumeWebhooks = async () => {
		try {
			const page = await request<Page<IDataObject>>(context, 'GET', '/webhooks/paginated', {
				query: {
					searchFilter: RESUME_PREFIX,
					size: 20,
					sort: 'ASC',
					before: new Date(Date.now() - 7 * 86_400_000).toISOString(),
				},
			});
			for (const hook of page.content ?? []) {
				if (typeof hook.name === 'string' && hook.name.startsWith(RESUME_PREFIX)) {
					await deleteWebhook(String(hook.id));
				}
			}
		} catch {
			// Cleanup is optional.
		}
	};

	switch (operation) {
		case 'checkMessage': {
			const prompts = text('checks')
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean);
			if (!prompts.length)
				throw new NodeOperationError(context.getNode(), 'Enter at least one check.');
			const result = await request<IDataObject>(context, 'POST', '/ai/messages/assert', {
				body: {
					message: { type: string('messageType'), id: string('messageId') },
					assertions: prompts.map((prompt, index) => ({ id: `check_${index + 1}`, prompt })),
					timeout: 25_000,
					aiOptions: AI_OPTIONS,
				},
				timeout: 40_000,
			});
			const assertions = (Array.isArray(result.assertions) ? result.assertions : []) as IDataObject[];
			const failed = Array.isArray(result.failedAssertionIds) ? result.failedAssertionIds : [];
			return {
				passed: result.successful === true,
				status: result.status,
				failedCount: failed.length,
				summary: result.summary,
				checks: assertions.map((assertion, index) => ({
					check: prompts[index] ?? assertion.id,
					status: assertion.status,
					reason: assertion.reason,
				})),
			};
		}
		case 'extractEmailCode':
			return codeResult(await post(`/emails/${id('emailId')}/codes`, CODE_OPTIONS));
		case 'extractSmsCode':
			return codeResult(await post(`/sms/${id('smsId')}/codes`, CODE_OPTIONS));
		case 'forwardEmail': {
			const to = csv('to');
			if (!to.length)
				throw new NodeOperationError(context.getNode(), 'Enter at least one recipient.');
			return post(`/emails/${id('emailId')}/forward`, {
				to,
				subject: string('subject') || undefined,
			});
		}
		case 'attachmentText':
			return post(`/attachments/${id('attachmentId')}/text`, {
				method: string('method'),
				allowFallback: true,
			});
		case 'createShareLink':
			return post(`/emails/device-previews/${id('renderId')}/share-links`, {
				label: string('label') || undefined,
			});
		case 'getReview':
			return get(`/emails/device-previews/${id('renderId')}/review`);
		case 'reviewRender':
			return post(`/emails/device-previews/${id('renderId')}/review`, {
				decision: string('decision'),
				comment: string('comment') || undefined,
			});
		case 'trackEmail': {
			const result = await post('/email-tracking/emails', {
				html: text('html'),
				subject: string('subject') || undefined,
				campaign: string('campaign') || undefined,
				recipients: [{ email: string('recipient') }],
				trackOpens: true,
				trackClicks: true,
				output: 'PER_RECIPIENT',
			});
			const tracked = ((result.emails as IDataObject[] | undefined) ?? [])[0] ?? {};
			return {
				trackedEmailId: tracked.id,
				recipient: tracked.recipient,
				html: tracked.html ?? '',
				batchId: result.batchId,
			};
		}
		case 'getTrackedEmail':
			return get(`/email-tracking/emails/${id('trackedEmailId')}`);
		case 'listPlacementSchedules':
			return request<IDataObject[]>(context, 'GET', '/inbox-placement-tests/automations/schedules');
		case 'runPlacementSchedule': {
			const execution = await post(
				`/inbox-placement-tests/automations/schedules/${id('scheduleId')}/run`,
			);
			return { ...execution, testId: execution.inboxPlacementRunId ?? '' };
		}
		case 'checkDomain':
			return post('/tools/check-email-auth-stack', {
				domain: string('domain'),
				dkimSelector: string('dkimSelector') || undefined,
			});
		case 'checkBlacklist': {
			const domain = string('domain');
			const ipAddress = string('ipAddress');
			if (!domain && !ipAddress)
				throw new NodeOperationError(context.getNode(), 'Enter a domain or an IP address.');
			return post('/tools/check-email-blacklists', {
				domain: domain || undefined,
				ipAddress: ipAddress || undefined,
			});
		}
		case 'validateAddresses': {
			const result = await post('/email-verification/email-address-list', {
				emailAddressList: csv('emailAddresses'),
			});
			const invalid = (result.invalidEmailAddresses as string[] | undefined) ?? [];
			return {
				valid: result.validEmailAddresses ?? [],
				invalid,
				allValid: invalid.length === 0,
			};
		}
		case 'resumeOnEvent': {
			const eventName = string('event');
			const entityId = string('entityId');
			const url = string('resumeUrl');
			if (!entityId)
				throw new NodeOperationError(context.getNode(), 'Enter the run, test or tracked email ID.');
			if (!/^https?:\/\//.test(url))
				throw new NodeOperationError(
					context.getNode(),
					'Resume URL must be the URL of a Wait node, for example {{ $execution.resumeUrl }}.',
				);
			await removeAbandonedResumeWebhooks();
			const hook = await post('/webhooks', {
				url,
				eventName,
				entityId,
				name: `${RESUME_PREFIX}: ${eventName} ${entityId}`,
				tags: ['n8n'],
			});
			let status = '';
			let alreadyFinished = false;
			if (eventName === 'DEVICE_PREVIEW_COMPLETED') {
				const run = await get(`/emails/device-previews/${encodeURIComponent(entityId)}`);
				status = String(run.status ?? '');
				alreadyFinished = RENDER_FINISHED.has(status);
			} else if (eventName === 'INBOX_PLACEMENT_COMPLETED') {
				const test = await get(`/inbox-placement-tests/${encodeURIComponent(entityId)}`);
				status = String(test.status ?? '');
				alreadyFinished = PLACEMENT_FINISHED.has(status) || Boolean(test.completedAt);
			}
			return { webhookId: hook.id, event: eventName, entityId, status, alreadyFinished };
		}
		case 'deleteWebhook': {
			const webhook = string('webhookId');
			if (!webhook) return { deleted: false };
			return { webhookId: webhook, deleted: await deleteWebhook(webhook) };
		}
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
		case 'waitCapturedEmail': {
			const inboxId = string('inboxId').toLowerCase();
			const to = string('to');
			const start = string('since');
			const subject = string('subject');
			const timeout = number('timeoutSeconds', 1, 25) * 1000;
			const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
			if (
				!uuid.test(inboxId) ||
				!/^[^,\s@]+@[^,\s@]+$/.test(to) ||
				!/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/i.test(start) ||
				!Number.isFinite(Date.parse(start))
			) {
				throw new NodeOperationError(
					context.getNode(),
					'Provide a sandbox inbox UUID, one recipient and an ISO 8601 start time with timezone.',
				);
			}
			const since = new Date(start).toISOString();
			const query = { to, since, timeout, subjectContains: subject || undefined };
			let sent: IDataObject;
			try {
				sent = await request<IDataObject>(
					context,
					'GET',
					`/inboxes/${inboxId}/sent/wait-for-captured`,
					{
						query,
						timeout: timeout + 5_000,
					},
				);
			} catch (error) {
				if (responseStatus(error) === 408) return { found: false, inboxId, recipient: to };
				throw new NodeApiError(context.getNode(), error as JsonObject);
			}
			if (
				!sent ||
				typeof sent.id !== 'string' ||
				!uuid.test(sent.id) ||
				sent.inboxId !== inboxId ||
				sent.virtualSend !== true ||
				sent.transport !== 'PUBLIC_EMAIL' ||
				!Array.isArray(sent.to) ||
				!sent.to.some(
					(address) => typeof address === 'string' && address.toLowerCase() === to.toLowerCase(),
				) ||
				typeof sent.createdAt !== 'string' ||
				!(Date.parse(sent.createdAt) >= Date.parse(since)) ||
				(subject &&
					!String(sent.subject ?? '')
						.toLowerCase()
						.includes(subject.toLowerCase()))
			) {
				throw new NodeOperationError(
					context.getNode(),
					'Unexpected sandbox capture. Check the inbox and test filters.',
				);
			}
			const receipt = {
				id: sent.id,
				inboxId,
				recipient: to,
				createdAt: sent.createdAt,
				subject: String(sent.subject ?? ''),
				url: 'https://app.mailslurp.com/emails/sent/' + sent.id,
			};
			if (!bool('includeBody')) return { found: true, ...receipt };
			const raw = await request<IDataObject>(context, 'GET', `/sent/${sent.id}/raw/json`);
			if (typeof raw?.content !== 'string')
				throw new NodeOperationError(context.getNode(), 'Missing captured email body.');
			return { found: true, ...receipt, body: raw.content };
		}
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
