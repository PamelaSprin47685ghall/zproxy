#!/bin/bash
set -euo pipefail
LEGO="${LEGO_BIN:-$(command -v lego || true)}"
if [ -z "$LEGO" ]; then
  echo "lego binary not found" >&2
  exit 1
fi
export CF_DNS_API_TOKEN="$(cat /etc/letsencrypt/cf/token)"
"$LEGO" run --accept-tos --email kunweiz92@gmail.com --dns cloudflare --dns.resolvers 1.1.1.1:53 \
  --domains ai.kw92.edu.kg --domains browser.ai.kw92.edu.kg \
  --path /etc/letsencrypt/lego
install -d -m 750 -o root -g caddy /etc/caddy/certs
install -m 644 -o root -g root /etc/letsencrypt/lego/certificates/ai.kw92.edu.kg.crt /etc/caddy/certs/ai.kw92.edu.kg.crt
install -m 640 -o root -g caddy /etc/letsencrypt/lego/certificates/ai.kw92.edu.kg.key /etc/caddy/certs/ai.kw92.edu.kg.key
systemctl reload-or-restart caddy
