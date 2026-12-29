#!/usr/bin/env bash
# Stage a separate DNS change only after the private edge passes preflight.
set -euo pipefail
set +x
umask 077

root=$(cd "$(dirname "$0")/.." && pwd)
labs="$root/projects/labs"
adguard="$root/infrastructure/networking/adguard"
secret="$adguard/adguard-config.sops.yaml"
deployment="$adguard/deployment.yaml"
field='["stringData"]["AdGuardHome.yaml"]'

checksum() { shasum -a 256 "$secret" | cut -d' ' -f1; }
before=$(checksum)
if ! grep -Eq "^[[:space:]]*adguard-config-sha256: ${before}$" "$deployment"; then
  echo 'AdGuard checksum missing or stale. Review the existing configuration first.' >&2
  exit 1
fi

ip=$(yq -er 'select(.kind == "Service") | .metadata.annotations."metallb.io/loadBalancerIPs"' "$labs/network.yaml")
rules=$(yq -eo=json -I=0 'select(.kind == "Certificate") | .spec.dnsNames' "$labs/credentials.yaml" |
  jq -ce --arg ip "$ip" 'map({domain: ., answer: $ip, enabled: true})')

# Neither decrypted YAML nor the SOPS value goes into argv, logs or a file.
config=$(sops decrypt --extract "$field" "$secret")
action=$(printf '%s\n' "$config" | yq -o=json '.' - | jq -er --argjson rules "$rules" '
  if .filtering.rewrites_enabled != true then error("AdGuard rewrites disabled") end |
  [.filtering.rewrites[] | select((.domain | ascii_downcase | rtrimstr(".")) as $name | any($rules[]; .domain == $name))] |
  if . == [] then "add"
  elif sort_by(.domain) == ($rules | sort_by(.domain)) then "keep"
  else error("Conflicting Labs DNS rewrites; review before changing them") end')

if [[ $action == add ]]; then
  updated=$(printf '%s\n' "$config" | RULES="$rules" yq -e '.filtering.rewrites = (env(RULES) + .filtering.rewrites)' - | jq -Rs .)
  printf '%s\n' "$updated" | sops set --value-stdin "$secret" "$field"
  after=$(checksum)
  CHECKSUM="$after" perl -pi -e 's/^(\s*adguard-config-sha256: )[a-f0-9]{64}$/$1$ENV{CHECKSUM}/' "$deployment"
fi

echo "Private Labs rewrites point at $ip. Review the local AdGuard diff; nothing was applied."
