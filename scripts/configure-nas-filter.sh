#!/bin/sh
# Run on each Mini with the verified LAN IPv4, tailnet IPv4 and tailnet IPv6.
set -eu
test "$#" -eq 3 || { echo 'Expected LAN IPv4, tailnet IPv4 and tailnet IPv6' >&2; exit 1; }
python3 - "$@" <<'PY'
import ipaddress as ip, sys
lan, tail, v6 = map(ip.ip_address, sys.argv[1:])
if not (lan in ip.ip_network('192.168.1.0/24') and tail in ip.ip_network('100.64.0.0/10')
        and v6 in ip.ip_network('fd7a:115c:a1e0::/48') and not v6.scope_id):
    sys.exit('Unexpected NAS address range')
PY

# A separate table survives K3s policy rebuilds. Hook after service DNAT but
# before forwarding accepts and source masquerade. Host CSI uses OUTPUT.
rules=$(cat <<EOF
add table inet homelab_nas
delete table inet homelab_nas
table inet homelab_nas {
  chain pods {
    type filter hook forward priority -10; policy accept;
    iifname "cni0" ip daddr { $1, $2 } tcp dport { 3260, 5001 } counter reject with tcp reset
    iifname "cni0" ip6 daddr $3 tcp dport { 3260, 5001 } counter reject with tcp reset
  }
}
EOF
)
printf '%s\n' "$rules" | nft -c -f -
if [ "${CHECK_ONLY:-0}" = 1 ]; then
  printf '%s\n' "$rules"
  exit 0
fi
case $(hostname -s) in cradle|jitte) ;; *) echo 'Not a Labs Mini' >&2; exit 1;; esac
test -d /sys/class/net/cni0
test -x /usr/sbin/nft
umask 077
printf '%s\n' "$rules" > /etc/homelab-nas.nft
cat > /etc/systemd/system/homelab-nas.service <<'UNIT'
[Unit]
Description=Block forwarded pod traffic to Synology CSI ports
After=nftables.service ufw.service
Before=k3s.service k3s-agent.service

[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/homelab-nas.nft
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/homelab-nas.service
systemctl daemon-reload
systemctl enable homelab-nas.service
systemctl restart homelab-nas.service
nft list table inet homelab_nas
