# Wishlist on the homelab

`wishlist.gtarraga.com` serves the shopping board. Its Traefik ingress targets only the guest listener. Tailscale Serve on the `wishlist-mcp` pod exposes two HTTPS ports on the tailnet, with no Funnel:

- `https://<MCP_HOST>:8443/owner`: manage the board and issue or revoke an agent key. The owner password is generated once in the Kubernetes Secret `projects/wishlist-owner`, key `ADMIN_PASSWORD`. Preserve it across upgrades to keep signed shopper cookies valid.
- `https://<MCP_HOST>/mcp`: Streamable HTTP MCP. Configure the client to send `Authorization: Bearer <agent key>`. A propose-only key creates private drafts; grant direct publishing only to a client that needs it.

## First deployment

Provision these parameters in the homelab AWS SSM store under `/homelab/apps/wishlist/` (region `eu-west-1`):

| Name | Type | Value |
| --- | --- | --- |
| `GHCR_READ_TOKEN` | SecureString | Dedicated `read:packages` credential for `gtarraga` with pull access to both private GHCR packages, `wishlist` and `wishlist-mcp`. |
| `TS_AUTHKEY` | SecureString | One-use, non-ephemeral Tailscale enrollment key for this device. The pod retains its identity on its own PVC. |
| `MCP_HOST` | String | The device’s full MagicDNS name, e.g. `wishlist-mcp.<tailnet>.ts.net`, without scheme, port or trailing dot. |

The tailnet must support HTTPS certificates. Restrict access with existing tailnet policy: agents need TCP 443; the owner needs TCP 8443. Missing tailnet credentials do not block the public board. Do not add a public route for either private port.

Flux deploys immutable image digests from the private wishlist repository’s main-branch image workflow. Check `kubectl -n projects get externalsecret,deploy,pvc` and `https://wishlist.gtarraga.com/healthz`. Verify the public `/owner` and `/mcp` return 404, then connect on the tailnet to verify owner login and agent access. Preserve `wishlist-data` (SQLite, including claims and key hashes) and `wishlist-tailnet-state` during rollout or rollback.
