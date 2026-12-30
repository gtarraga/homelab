#!/usr/bin/env bash
# Run from a private client. Never send the operator token or follow redirects.
set -eu
domain=labs.stoneforge.dev
failed=0

case ${1:-} in
  lan) gateway=192.168.1.50 ;;
  tailnet) gateway=100.116.188.19 ;;
  *) echo 'Usage: bash scripts/check-labs.sh lan|tailnet' >&2; exit 2 ;;
esac

for host in "$domain" "probe.$domain"; do
  for type in A AAAA CNAME; do
    answer=$(dig +time=3 +tries=1 +noall +comments +answer @1.1.1.1 "$host" "$type")
    if ! grep -Eq 'status: (NOERROR|NXDOMAIN),' <<<"$answer" || ! grep -q 'ANSWER: 0,' <<<"$answer"; then
      echo "FAIL public DNS: $host $type not confirmed absent" >&2
      failed=1
    fi
  done
done
if (( failed )); then exit 1; fi
echo 'PASS public resolver: no address or alias for base or probe'

for path in "$domain/healthz" "$domain/mcp" "$domain/api/files" "probe.$domain/"; do
  expected=401
  if [[ $path == */healthz ]]; then expected=200; fi
  if [[ $path == */mcp ]]; then expected=403; fi
  # Use the client's actual resolver, including Tailscale split DNS on macOS.
  if ! result=$(curl -q --noproxy '*' --silent --show-error --max-time 8 \
      --output /dev/null --write-out '%{remote_ip} %{http_code}' "https://$path"); then
    echo "FAIL $path: DNS, connection or TLS ($result); check gateway logs" >&2
    failed=1
  elif [[ $result != "$gateway $expected" ]]; then
    echo "FAIL $path: expected $gateway $expected, got $result" >&2
    failed=1
  else
    echo "PASS $path: $result"
  fi
done
exit "$failed"
