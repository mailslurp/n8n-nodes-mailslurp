import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { downloadAttachment, executeOperation } from './actions';
import { properties } from './operations';
import codex from './MailSlurp.node.json';

export class MailSlurp implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'MailSlurp',
		name: 'mailSlurp',
		icon: { light: 'file:mailslurp.svg', dark: 'file:mailslurp.svg' },
		group: ['transform'],
		version: 1,
		codex,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Automate email and SMS, test deliverability, render and audit emails, and extract message data',
		defaults: { name: 'MailSlurp' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [{ name: 'mailSlurpApi', required: true }],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const output: INodeExecutionData[] = [];
		for (let item = 0; item < items.length; item++) {
			try {
				const operation = this.getNodeParameter('operation', item) as string;
				if (operation === 'downloadAttachment') {
					output.push(await downloadAttachment(this, item));
					continue;
				}
				const result = await executeOperation(this, operation, item);
				for (const json of Array.isArray(result) ? result : [result]) {
					output.push({ json, pairedItem: { item } });
				}
			} catch (error) {
				if (!this.continueOnFail()) {
					throw new NodeOperationError(
						this.getNode(),
						error instanceof Error ? error : String(error),
						{ itemIndex: item },
					);
				}
				output.push({
					json: { error: error instanceof Error ? error.message : String(error) },
					pairedItem: { item },
				});
			}
		}
		return [output];
	}
}
