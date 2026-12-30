# Wishlist on the homelab

`wishlist.gtarraga.com` serves the shopping board. Its public Traefik ingress targets only the guest listener. On the tailnet, split DNS sends the same name to `wishlist-mcp`. Tailscale forwards TCP 443 to the pod’s loopback-only HTTPS proxy; there is no Funnel or public route to the proxy. cert-manager renews the private listener’s certificate using a temporary public HTTP-01 challenge route.

- `https://wishlist.gtarraga.com/owner` (tailnet only): manage the board and issue or revoke an agent key. The owner password is generated once in the Kubernetes Secret `projects/wishlist-owner`, key `ADMIN_PASSWORD`. Preserve it across upgrades to keep signed shopper cookies valid.
- `https://wishlist.gtarraga.com/mcp` (tailnet only): Streamable HTTP MCP. Configure the client to send `Authorization: Bearer <agent key>`. A propose-only key creates private drafts; grant direct publishing only to a client that needs it.

Executor Homelab connects to `https://wishlist.gtarraga.com:9444/mcp` through its pod-local TLS passthrough and the `wishlist-mcp` ClusterIP. This listener only serves `/mcp`. NetworkPolicy admits the Executor pod, and Wishlist checks the linked agent key on tool calls. Create a dedicated propose-only key in the owner UI and enter it without `Bearer` in Executor's Wishlist account form. Verify with `listWishlistItems` because discovery alone does not validate the key.

## First deployment

Provision these parameters in the homelab AWS SSM store under `/homelab/apps/wishlist/` (region `eu-west-1`):

| Name | Type | Value |
| --- | --- | --- |
| `GHCR_READ_TOKEN` | SecureString | Dedicated `read:packages` credential for `gtarraga` with pull access to both private GHCR packages, `wishlist` and `wishlist-mcp`. |
| `TS_AUTHKEY` | SecureString | One-use, non-ephemeral Tailscale enrollment key for this device. The pod retains its identity on its own PVC. |

Owner and agent devices need tailnet TCP 443 and must accept tailnet DNS. Missing tailnet credentials do not block the public board. Do not add a public route to the private listener. If the tailnet device is replaced rather than restored, update its private DNS address before sending clients to it.

Flux deploys immutable image digests from the private wishlist repository’s main-branch image workflow. Check `kubectl -n projects get externalsecret,deploy,pvc` and `https://wishlist.gtarraga.com/healthz`. Verify the public `/owner` and `/mcp` return 404, then connect on the tailnet to verify owner login and agent access. Preserve `wishlist-data` (SQLite, including claims and key hashes) and `wishlist-tailnet-state` during rollout or rollback.
