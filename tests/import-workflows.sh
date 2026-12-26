#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture_dir="$(mktemp -d)"
trap 'rm -rf "$fixture_dir"' EXIT

chmod 755 "$fixture_dir"
openssl req -x509 -newkey rsa:2048 -nodes -days 1   -subj /CN=api.mailslurp.com -addext subjectAltName=DNS:api.mailslurp.com   -keyout "$fixture_dir/key.pem" -out "$fixture_dir/cert.pem" >/dev/null 2>&1
chmod 644 "$fixture_dir/key.pem"
cd "$repo_dir"
npm pack --silent --pack-destination "$fixture_dir" >/dev/null

docker run --rm --network none --add-host api.mailslurp.com:127.0.0.1   --mount "type=bind,source=$repo_dir/tests,target=/test-scripts,readonly"   --mount "type=bind,source=$fixture_dir,target=/fixture,readonly"   --env NODE_EXTRA_CA_CERTS=/fixture/cert.pem   --env N8N_SECURE_COOKIE=false --env N8N_DIAGNOSTICS_ENABLED=false --env N8N_VERSION_NOTIFICATIONS_ENABLED=false   --entrypoint sh n8nio/n8n:2.50.8 -euc '
    community=/home/node/.n8n/nodes
    package="$community/node_modules/n8n-nodes-mailslurp"
    mkdir -p "$package"
    tar -xzf /fixture/n8n-nodes-mailslurp-*.tgz -C "$package" --strip-components=1
    ln -s /usr/local/lib/node_modules/n8n/node_modules/n8n-workflow "$community/node_modules/n8n-workflow"
    printf "%s\n" "{\"dependencies\":{\"n8n-nodes-mailslurp\":\"*\"}}" > "$community/package.json"
    cat > /tmp/credentials.json <<EOF_CREDENTIALS
[{"id":"MAILSLURP_CREDENTIAL","name":"MailSlurp API","type":"mailSlurpApi","data":{"apiKey":"fixture-key"}},{"id":"MAILSLURP_HEADER_AUTH","name":"MailSlurp Header Auth","type":"httpHeaderAuth","data":{"name":"x-api-key","value":"fixture-key"}},{"id":"ESP_SMTP_CREDENTIAL","name":"Your ESP SMTP","type":"smtp","data":{"host":"127.0.0.1","port":2525,"secure":false}}]
EOF_CREDENTIALS
    n8n import:credentials --input=/tmp/credentials.json > /tmp/n8n-setup.log 2>&1 || { tail -40 /tmp/n8n-setup.log; exit 1; }
    cp -r "$package/examples" /tmp/examples
    node /test-scripts/n8n-fixture.cjs prepare
    n8n import:workflow --separate --input=/tmp/examples
    node /test-scripts/mock-api.cjs &
    for attempt in 1 2 3 4 5; do
      test ! -f /tmp/mailslurp-mock-ready || break
      sleep 1
    done
    test -f /tmp/mailslurp-mock-ready
    n8n execute --id=mailslurpWaitDemo > /tmp/execution.log || { cat /tmp/execution.log; exit 1; }
    node /test-scripts/n8n-fixture.cjs wait
    n8n execute --id=mailslurpOtpDemo > /tmp/otp-execution.log 2>&1 || { tail -95 /tmp/otp-execution.log; exit 1; }
    node /test-scripts/n8n-fixture.cjs otp
    for id in msHttpCaptureDemo mailslurpCaptureDemo msHttpCaptureDemoMiss mailslurpCaptureDemoMiss; do
      n8n execute --id="$id" > /tmp/execution.log 2>&1 || { tail -95 /tmp/execution.log; exit 1; }
      node /test-scripts/n8n-fixture.cjs capture "$id"
    done
    for id in mailslurpHttpDemo mailslurpPlacementDemo mailslurpRenderDemo mailslurpWarmupDemo; do
      n8n execute --id="$id" > /tmp/execution.log 2>&1 || { tail -95 /tmp/execution.log; exit 1; }
    done
    node /test-scripts/n8n-fixture.cjs examples
    for id in mailslurpTriggerDemo mailslurpSmsDemo mailslurpPreviewDemo; do
      n8n publish:workflow --id="$id" > /tmp/publish.log || { cat /tmp/publish.log; exit 1; }
    done
    n8n start > /tmp/server.log 2>&1 &
    node /test-scripts/n8n-fixture.cjs trigger || { tail -65 /tmp/server.log; exit 1; }
  '
