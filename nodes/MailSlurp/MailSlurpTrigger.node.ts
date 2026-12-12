import {
	NodeConnectionTypes,
	NodeOperationError,
	NodeApiError,
	type IDataObject,
	type IHookFunctions,
	type INodeType,
	type INodeTypeDescription,
	type IWebhookFunctions,
	type IWebhookResponseData,
	type JsonObject,
} from 'n8n-workflow';
import { request, responseStatus, type Page } from './transport';
import codex from './MailSlurpTrigger.node.json';

interface RegisteredWebhook {
	id: string;
	url: string;
	eventName: string;
	name?: string;
	enabled?: boolean;
}

const EVENTS = [
	{
		name: 'Bounce',
		value: 'BOUNCE',
		description: 'Triggers when an email sent from MailSlurp bounces',
	},
	{
		name: 'Device Preview Finished',
		value: 'DEVICE_PREVIEW_COMPLETED',
		description: 'Triggers when a device preview finishes rendering, wherever it was started',
	},
	{
		name: 'Device Preview Reviewed',
		value: 'DEVICE_PREVIEW_REVIEWED',
		description: 'Triggers when someone approves or requests changes to a device preview',
	},
	{
		name: 'Inbox Placement Test Finished',
		value: 'INBOX_PLACEMENT_COMPLETED',
		description: 'Triggers when an inbox placement test finishes, including scheduled tests',
	},
	{
		name: 'New Email',
		value: 'NEW_EMAIL',
		description: 'Triggers when the selected inbox receives an email',
	},
	{
		name: 'New SMS',
		value: 'NEW_SMS',
		description: 'Triggers when the selected number receives an SMS',
	},
	{
		name: 'Tracked Email Opened',
		value: 'TRACKED_EMAIL_OPENED',
		description: 'Triggers when a recipient opens an email you track with MailSlurp',
	},
	{
		name: 'Tracked Email Replied',
		value: 'TRACKED_EMAIL_REPLIED',
		description: 'Triggers when a recipient replies to an email you track with MailSlurp',
	},
	{
		name: 'Tracked Link Clicked',
		value: 'TRACKED_LINK_CLICKED',
		description: 'Triggers when a recipient clicks a link in an email you track with MailSlurp',
	},
];
const ACCOUNT_EVENTS = EVENTS.map(({ value }) => value).filter(
	(value) => value !== 'NEW_EMAIL' && value !== 'NEW_SMS',
);

function registration(context: IHookFunctions) {
	const url = context.getNodeWebhookUrl('default');
	if (!url) throw new NodeOperationError(context.getNode(), 'n8n did not provide a webhook URL.');
	const eventName = context.getNodeParameter('event') as string;
	if (ACCOUNT_EVENTS.includes(eventName)) {
		return {
			url,
			eventName,
			name: 'n8n MailSlurp Trigger',
			path: '/webhooks',
			filter: {},
		};
	}
	const email = eventName === 'NEW_EMAIL';
	const resourceId = (context.getNodeParameter(email ? 'inboxId' : 'phoneId') as string).trim();
	if (!resourceId)
		throw new NodeOperationError(
			context.getNode(),
			email ? 'Inbox ID is required.' : 'Phone number ID is required.',
		);
	return {
		url,
		eventName,
		name: 'n8n MailSlurp Trigger',
		path: `/${email ? 'inboxes' : 'phone/numbers'}/${encodeURIComponent(resourceId)}/webhooks`,
		filter: email ? { inboxId: resourceId } : { phoneId: resourceId },
	};
}

export class MailSlurpTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'MailSlurp Trigger',
		name: 'mailSlurpTrigger',
		icon: { light: 'file:mailslurp.svg', dark: 'file:mailslurp.svg' },
		group: ['trigger'],
		subtitle: `={{ (${JSON.stringify(Object.fromEntries(EVENTS.map(({ name, value }) => [value, name])))})[$parameter["event"]] }}`,
		version: 1,
		codex,
		description:
			'Start a workflow when MailSlurp receives a message or a preview, placement test or tracked email changes',
		defaults: { name: 'MailSlurp Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'mailSlurpApi', required: true }],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				default: 'NEW_EMAIL',
				options: EVENTS,
			},
			{
				displayName: 'Inbox ID',
				name: 'inboxId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: { show: { event: ['NEW_EMAIL'] } },
				description: 'ID of the inbox to watch',
			},
			{
				displayName: 'Phone Number ID',
				name: 'phoneId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: { show: { event: ['NEW_SMS'] } },
				description: 'ID of the phone number to watch',
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const { url, eventName, filter, name } = registration(this);
				const staticData = this.getWorkflowStaticData('node');
				for (let page = 0; ; page++) {
					const result = await request<Page<RegisteredWebhook>>(
						this,
						'GET',
						'/webhooks/paginated',
						{
							query: { ...filter, url, eventType: eventName, page, size: 50 },
						},
					);
					const match = result.content.find(
						(hook) =>
							hook.url === url &&
							hook.eventName === eventName &&
							hook.name === name &&
							hook.enabled !== false,
					);
					if (match) {
						staticData.webhookId = match.id;
						return true;
					}
					if (
						result.last ||
						result.content.length < 50 ||
						(result.totalPages !== undefined && page + 1 >= result.totalPages)
					)
						return false;
				}
			},
			async create(this: IHookFunctions): Promise<boolean> {
				const { url, eventName, path, name } = registration(this);
				const hook = await request<RegisteredWebhook>(this, 'POST', path, {
					body: { url, eventName, name },
				});
				this.getWorkflowStaticData('node').webhookId = hook.id;
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				const staticData = this.getWorkflowStaticData('node');
				if (typeof staticData.webhookId !== 'string') return true;
				try {
					await request(this, 'DELETE', `/webhooks/${encodeURIComponent(staticData.webhookId)}`);
				} catch (error) {
					if (responseStatus(error) !== 404) {
						throw new NodeApiError(this.getNode(), error as JsonObject);
					}
				}
				delete staticData.webhookId;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const headers = this.getHeaderData();
		const body = this.getBodyData();
		const eventName = this.getNodeParameter('event') as string;
		const signature = headers['x-signature'];
		const messageId = headers['x-message-id'];
		const webhookId = this.getWorkflowStaticData('node').webhookId;
		const reject = (): IWebhookResponseData => {
			this.getResponseObject().status(401).json({ message: 'Invalid MailSlurp webhook' });
			return { noWebhookResponse: true };
		};

		if (
			typeof signature !== 'string' ||
			typeof messageId !== 'string' ||
			body.messageId !== messageId ||
			body.eventName !== eventName ||
			typeof webhookId !== 'string' ||
			body.webhookId !== webhookId
		)
			return reject();

		if (
			eventName === 'NEW_EMAIL' &&
			(typeof body.emailId !== 'string' || body.inboxId !== this.getNodeParameter('inboxId'))
		)
			return reject();
		if (eventName === 'NEW_SMS' && typeof body.smsId !== 'string') return reject();

		const verified = await request<{ isValid: boolean }>(this, 'POST', '/webhooks/verify', {
			body: { signature, messageId },
		});
		if (!verified.isValid) return reject();
		if (ACCOUNT_EVENTS.includes(eventName)) {
			const event: IDataObject = { ...body };
			delete event.webhookName;
			return { workflowData: [this.helpers.returnJsonArray(event)] };
		}
		const event: IDataObject = { messageId, webhookId, eventName };
		if (eventName === 'NEW_EMAIL') {
			event.inboxId = body.inboxId;
			event.emailId = body.emailId;
		} else {
			event.smsId = body.smsId;
			event.phoneId = this.getNodeParameter('phoneId');
		}
		return { workflowData: [this.helpers.returnJsonArray(event)] };
	}
}
