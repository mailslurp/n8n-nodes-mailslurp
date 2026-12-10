# MailSlurp n8n release plan

## Prepare the first release

1. Run `npm ci`, `npm run lint`, `npm test`, and `bash tests/import-workflows.sh`.
   Verify the npm tarball contains the action and trigger nodes, credential, icons, and examples.
2. Scan the staged source and Git history for secrets. The test workflows use synthetic fixtures.
   GitHub Actions holds any live smoke-test credentials separately from the package.
3. Build the Landing guide at `/docs/n8n/` with matching downloads under
   `/examples/n8n/<version>/`. Verify the guide, Markdown companion, and JSON downloads. The
   built-in HTTP Request workflow makes the guide usable before the verified listing is available.
4. Push the checked package source and workflow files to the public MailSlurp repository.
   Check the GitHub Actions CI run before tagging a release.

## Publish to npm

Set up npm trusted publishing for this package alone. If the package name is new, sign in
with `npm login` and stage a temporary, metadata-only `0.0.0-bootstrap` package using
`npm stage publish --tag bootstrap --access public`. npm creates a public `0.0.0-stage`
placeholder for the name. Leave the bootstrap version unapproved and reject its staged
entry after the real release succeeds.

Configure npm to trust the public MailSlurp repository and this workflow:

```sh
npm trust github n8n-nodes-mailslurp --repo mailslurp/n8n-nodes-mailslurp --file publish.yml --allow-publish
```

The binding applies to `n8n-nodes-mailslurp` and `publish.yml`. GitHub Actions uses OIDC
for short-lived publish credentials. Push the matching release tag, such as `v0.1.0`,
within two days of configuring trust. The workflow runs the runtime fixtures and publishes
with npm provenance. Retry a failed release by dispatching the workflow on the same tag.

Verify the version, repository and attestation in the npm registry. Install that npm version on
a fresh self-hosted n8n instance and run the send-and-wait example with the MailSlurp credential.
The source repo and package must be public for provenance.
[n8n publishing](https://docs.n8n.io/connect/create-nodes/deploy-your-node/submit-community-nodes/)
· [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

## Submit and verify discovery

1. Sign in to the [n8n Creator Portal](https://creators.n8n.io/nodes) as a MailSlurp maintainer.
2. Submit the public npm package. Include the Landing guide and describe the connection,
   registration and removal of inbound webhooks, bounded waits, and the sample workflows.
3. After approval, install from the n8n Cloud node picker and confirm the action, trigger, and
   API credential appear. Run a test inbox workflow on Cloud.
4. Add the verified listing link to the Landing guide once it is visible.

## Test with live services

The isolated runtime fixture executes the package in n8n with a local MailSlurp-compatible API
and SMTP server. It covers a webhook replay, persistence, send and wait, placement through SMTP,
device render and audit options, and read-only warmup monitoring. A live MailSlurp smoke run has
covered email receipt and structured invoice extraction. The manually dispatched live workflow
checks invoice persistence on an authorized n8n instance. Verify live SMS, placement, rendering,
and warmup with the corresponding provisioned fixtures and usage allowances.
