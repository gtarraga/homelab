#!/bin/sh
# On jitte only. Keep Tailscale's subnet SNAT for all other destinations.
set -eu
test "$(hostname -s)" = jitte
test "$(tailscale ip -4)" = 100.116.188.19
test -d /sys/class/net/cni0
test -x /usr/sbin/nft

# Record an identity source mapping just before the default srcnat hook.
# Both the original host socket and the translated Traefik port must match.
rules=$(cat <<'EOF'
add table ip homelab_gateway
delete table ip homelab_gateway
table ip homelab_gateway {
  chain https {
    type nat hook postrouting priority srcnat - 1; policy accept;
    iifname "tailscale0" oifname "cni0" ip saddr 100.64.0.0/10 ct original ip daddr 100.116.188.19 ct original proto-dst 443 ip daddr 10.42.0.0/24 tcp dport 8443 counter snat to ip saddr
  }
}
EOF
)
printf '%s\n' "$rules" | nft -c -f -
if [ "${CHECK_ONLY:-0}" = 1 ]; then
  printf '%s\n' "$rules"
  exit 0
fi
umask 077
printf '%s\n' "$rules" > /etc/homelab-gateway.nft
cat > /etc/systemd/system/homelab-gateway.service <<'UNIT'
[Unit]
Description=Preserve private HTTPS client addresses at the Tailscale gateway
After=nftables.service ufw.service
Before=k3s.service

[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/homelab-gateway.nft
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/homelab-gateway.service
systemctl daemon-reload
systemctl enable homelab-gateway.service
systemctl restart homelab-gateway.service
nft list table ip homelab_gateway
