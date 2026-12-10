import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export class MailSlurpApi implements ICredentialType {
	name = 'mailSlurpApi';
	displayName = 'MailSlurp API';
	icon: Icon = {
		light: 'file:../nodes/MailSlurp/mailslurp.svg',
		dark: 'file:../nodes/MailSlurp/mailslurp.svg',
	};
	documentationUrl = 'https://www.mailslurp.com/docs/authentication/';
	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
		},
	];
	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: { 'x-api-key': '={{$credentials.apiKey}}' },
		},
	};
	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://api.mailslurp.com',
			url: '/user/info',
		},
	};
}
