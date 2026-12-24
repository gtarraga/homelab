# Private Labs

[Flux is suspended](../../clusters/local/labs.yaml). The active `projects` bundle does not include this directory. No DNS changes ship with the workload. Keep the edge and DNS cutovers separate: changing AdGuard rolls the resolver for the whole homelab.

One Service, certificate and pair of private DNS rewrites cover `https://labs.stoneforge.dev/` and `https://<id>.labs.stoneforge.dev/`. `labs deploy ./my-app` updates the running platform. Adding or rolling back an app needs no cluster, image, certificate or DNS change.

## Check without a cluster

From the homelab root, as a regular user:

```sh
KUBECONFIG=/dev/null kubectl kustomize projects/labs
KUBECONFIG=/dev/null bun test scripts/labs.test.ts
shellcheck scripts/stage-labs-dns.sh
```

Use Bun 1.4, `kubectl`, Mike Farah `yq` v4, `jq`, Nginx with HTTP SSL (tested on 1.30.8), OpenSSL 3, curl, `age-keygen`, SOPS with `set --value-stdin`, `shasum` and Perl. The tests run the rendered Nginx config on loopback with a disposable CA and HTTP peer. They check the Flux gate, policy, storage, probe, routing and upload size. DNS tests use a fresh age key and a synthetic AdGuard Secret, including stale-checksum and conflicting-record cases. They never run the staging script against this checkout.

The separate Labs checkout builds the Blood core and CLI. Run its `bun run proof` with a compatible `EXECUTOR_BIN` for the runtime and temporary Executor. Neither suite establishes that real routing, network policy or volume attachment works.

## Private edge and trust

The [Service](network.yaml) requests **192.168.1.69** from `home-lan`. This is a candidate, not a reservation. MetalLB advertises this pool on `jitte`; `externalTrafficPolicy: Local` keeps the client source. Only LAN (`192.168.1.0/24`) and privately routed VPN (`100.64.0.0/10`) traffic may reach TCP 443. Remote clients need both split DNS and a private route to the Service address. A source range does not identify a user. Do not add port forwarding, a public ingress, a public DNS record or a tunnel to Labs: the existing wildcard tunnel reaches Traefik.

[Nginx](nginx.conf) checks SNI against the requested Host, terminates TLS on 8443, and forwards the original Host, Origin and credentials to Bun on `127.0.0.1:8080` in the same pod. Only this loopback hop uses plain HTTP. The runtime authenticates requests before Blood dispatches an app. Only the base host's `/healthz` needs no credentials.

The [namespaced issuer](credentials.yaml) needs a `kubernetes.io/tls` Secret called `labs-issuer`, provisioned outside Git. Use a dedicated CA intermediate constrained to `labs.stoneforge.dev` and descendants, with `CA:TRUE`, path length zero and certificate-signing usage. Put the intermediate followed by its parent chain through the private CA's root certificate in `tls.crt`, and **only the intermediate's key** in `tls.key`. Keep the root key offline. Restrict namespace and secret access to trusted administrators.

cert-manager signs the 90-day leaf locally. The readiness probe verifies the chain against the projected `ca.crt`; Nginx reopens the projected key pair on new handshakes. Track issuer expiry separately. Rotate before it has less than a full leaf lifetime left, distribute any new trust anchor first and explicitly renew the leaf: [CA Secret changes alone do not trigger reissuance](https://cert-manager.io/docs/configuration/ca/).

## One writer, no NAS mounts

The [workload](workload.yaml) uses one `Recreate` replica. Only the runtime mounts `labs-data`, a retained `ReadWriteOncePod` claim on [Longhorn ext4](../../infrastructure/storage/longhorn/storageclass.yaml). This provides a locally mounted block filesystem for SQLite WAL. Plain `ReadWriteOnce` would permit a second writer on the same node. Never substitute SMB, NFS or a shared `ReadWriteMany` volume.

The group-writable mount root is unsuitable for the store. UID 10001 creates `/data/labs` privately (0700), with `labs.sqlite` at 0600. `OnRootMismatch` avoids recursively opening those permissions on ordinary remounts. Keep these IDs stable. Stop the writer before taking an offline backup and preserve the whole directory, including releases, database and journal files.

Guests receive app-scoped state through the runtime, without NAS credentials, a host mount or network capabilities. The namespace denies pod egress, including DNS. The workers share the runtime's OS identity; this is for trusted operators, not hostile tenants. Keep NAS access blocked independently at the network boundary.

## Activation requires approval

1. Confirm the address is free in MetalLB, DHCP and the LAN. Check the route from the actual remote Executor host and confirm the firewall blocks public access. Verify the deployed Longhorn CSI driver supports `ReadWriteOncePod`, both storage nodes have capacity, and the CNI enforces default-deny egress. Use an isolated canary before admitting apps.
2. Build the reviewed Labs revision for Linux amd64 using its Dockerfile, for example `docker build --platform linux/amd64 -t localhost/labs:platform-1 "$LABS_CHECKOUT"`. Preload it and the exact Nginx digest from `workload.yaml` into `jitte`'s K3s image store. Verify both with `k3s crictl images --digests`. Both containers use `Never`; no registry is required at startup. Give each new platform build a fresh tag and retain the previous image for rollback.
3. With the intended cluster and change approved, prepare [the namespace](namespace.yaml) and the issuer Secret. Enable only the Labs Flux entry, updating its suspension test in the same review. Check `kubectl -n labs get issuer,certificate,externalsecret,pvc,deploy,svc`. Confirm the pod is ready, the claim is exclusive and the Service got the intended IP. Validate private permissions, WAL locking and a restart with a remount before relying on the volume.
4. Before switching DNS, test the edge with the independently verified root: `curl -q --noproxy '*' --cacert "$LABS_CA" --resolve labs.stoneforge.dev:443:192.168.1.69 https://labs.stoneforge.dev/healthz` must return `ok`. Repeat against `/mcp` and an app host without credentials: expect 401. Verify disallowed sources cannot reach Labs and pod egress cannot reach a test destination on the NAS network.
5. Only after DNS approval, run `scripts/stage-labs-dns.sh` with local SOPS access. Review the encrypted AdGuard config and its rollout checksum as a separate change. The script derives both names and the address from the manifests and applies nothing. After reconciliation, check both names via AdGuard and clients on the LAN and VPN. They must resolve only to the private address. Verify unrelated records still work and that public DNS or a failed VPN cannot direct credentials to another endpoint.

## Clients and rollback

Distribute the private CA's verified root certificate independently. Trust it in the browser and the private Executor process; for Bun, set `NODE_EXTRA_CA_CERTS` to its absolute PEM path before startup. This adds trust without pinning the endpoint. Use `LABS_URL=https://labs.stoneforge.dev`. Block public DNS fallback for this subtree, bypass external proxies and keep certificate verification enabled.

External Secrets generates `labs-auth` key `token` locally once. Treat it as a full operator credential. Supply it through a secure client secret store as `LABS_TOKEN` to the CLI, as the password for browser user `labs`, or as a bearer credential for Streamable HTTP at `https://labs.stoneforge.dev/mcp`. No tokens in source, URLs or generated Executor files. Restart the runtime after rotating the token and reconnect clients.

Generate the private Executor app with `bun mcp/executor-files.ts` in the Labs checkout using just `LABS_URL`. Install on a self-hosted Executor with private reachability, then connect through its credential form. Check both apps with `list_apps`, `app_status` and `app_versions`. Verify approval before `sleep_app`, `wake_app` or `rollback_app`. Do not expose the edge to a hosted runner to make these checks pass.

Roll back an app with `labs rollback <id>`; its data stays with the ID. For a platform regression, restore the prior image reference through Flux. To withdraw Labs, revert only the two private DNS rewrites and their checksum, then reconcile zero replicas while retaining the IP and data. **Suspension alone does not stop a running workload.** Keep the namespace, issuer, credentials and PVC intact.
