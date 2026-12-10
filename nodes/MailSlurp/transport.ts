import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHookFunctions,
	IWebhookFunctions,
} from 'n8n-workflow';

type RequestContext = IExecuteFunctions | IHookFunctions | IWebhookFunctions;

export const API_URL = 'https://api.mailslurp.com';

export async function request<T>(
	context: RequestContext,
	method: IHttpRequestMethods,
	path: string,
	options: { query?: IDataObject; body?: IDataObject; timeout?: number } = {},
): Promise<T> {
	return await context.helpers.httpRequestWithAuthentication.call(context, 'mailSlurpApi', {
		method,
		url: API_URL + path,
		qs: options.query,
		body: options.body,
		timeout: options.timeout ?? 30_000,
		json: true,
	});
}

export interface Page<T> {
	content: T[];
	last?: boolean;
	totalPages?: number;
}

export async function getPages<T>(
	load: (page: number, size: number) => Promise<Page<T>>,
	limit: number,
): Promise<T[]> {
	const results: T[] = [];
	const size = Math.min(limit, 50);
	for (let page = 0; results.length < limit; page++) {
		const response = await load(page, size);
		results.push(...response.content);
		if (
			response.last ||
			response.content.length < size ||
			(response.totalPages !== undefined && page + 1 >= response.totalPages)
		)
			break;
	}
	return results.slice(0, limit);
}

export function responseStatus(error: unknown): number | undefined {
	if (!error || typeof error !== 'object') return;
	const result = error as {
		httpCode?: string;
		statusCode?: number;
		response?: { status?: number; statusCode?: number };
	};
	return (
		Number(
			result.httpCode ??
				result.statusCode ??
				result.response?.status ??
				result.response?.statusCode,
		) || undefined
	);
}
