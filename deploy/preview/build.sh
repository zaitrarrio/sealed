#!/usr/bin/env bash
# Build the connected preview only. Do not use this output for a managed installation.
set -euo pipefail
cd "$(dirname "$0")/../.."
unset VITE_SEALED_MANAGED VITE_SEALED_ALLOW_EXPORT VITE_SEALED_REQUIRE_HARDWARE
export VITE_GIT_SHA="$(git rev-parse HEAD)"
export VITE_BUILD_DATE="$(git show -s --format=%cs HEAD)"
export VITE_SEALED_BUILD="$VITE_GIT_SHA"
export VITE_RELAY_URL=https://sealed-relay-preview.gialabs.sh
export VITE_PUBLIC_ORIGIN=https://sealed-preview.gialabs.sh
export VITE_ACCEPTED_CODE_ORIGINS="$VITE_PUBLIC_ORIGIN"
export VITE_SEALED_SSO=1 VITE_SEALED_CARD_EXCHANGE=1
bash tools/build-facet-wasm.sh
pnpm --filter @sealed/web build
test -s apps/web/dist/assets/sealed_facet-*.wasm
# Never publish the Android development placeholder as a verified app link.
links=apps/web/dist/.well-known/assetlinks.json
if grep -q 'REPLACE:WITH:' "$links"; then
  printf '%s\n' '[]' > "$links"
fi
# Cloudflare serves the extensionless Apple association file as JSON.
printf '\n/.well-known/apple-app-site-association\n  Content-Type: application/json\n' >> apps/web/dist/_headers
