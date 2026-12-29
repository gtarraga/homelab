# Private Labs

[The homelab Flux entry](../../clusters/local/labs.yaml) selects **Synology iSCSI for apps and Files** and remains suspended. Do not apply `projects/labs` directly: it is the Longhorn base. The active `projects` bundle deploys neither variant.

**Labs runs on `cradle`. Moving it to `jitte` is manual.** Kubernetes can restart the runtime on the same Mini without a recovery controller. Keep Flux suspended until activation is approved: resuming can start Labs and public certificate issuance. Changing AdGuard rolls the resolver for the whole homelab, so keep that cutover separate.

One Service, certificate and pair of private DNS rewrites cover `https://labs.stoneforge.dev/` and `https://<id>.labs.stoneforge.dev/`. `labs deploy ./my-app` updates the running platform. Adding or rolling back an app needs no cluster, image, certificate or DNS change.

## Check without a cluster

From the homelab root, as a regular user:

```sh
KUBECONFIG=/dev/null kubectl kustomize projects/labs-synology-iscsi
KUBECONFIG=/dev/null kubectl kustomize infrastructure/networking/metallb/labs
KUBECONFIG=/dev/null bun --no-env-file test scripts/labs.test.ts
shellcheck scripts/stage-labs-dns.sh
```

Use Bun 1.4, `kubectl`, Mike Farah `yq` v4, `jq`, Nginx with HTTP SSL (tested on 1.30.8), OpenSSL 3, curl, `age-keygen`, SOPS with `set --value-stdin`, `shasum` and Perl. The tests check the selected NAS claim, the unselected Longhorn base, Flux suspension and DNS-01. They run the selected Nginx config on loopback with a disposable certificate chain and HTTP peer, including 8 MiB uploads and video ranges. The probe must reject both an incomplete chain and an untrusted root. DNS tests use a fresh age key and a synthetic AdGuard Secret. No test needs NAS access or a Cloudflare token, requests a public certificate or changes this checkout's DNS seed.

Preview the selected Flux build with CLI 2.8. A dry run skips `substituteFrom` lookups, so substitute a **dummy** ID locally. Never apply this output.

```sh
KUBECONFIG=/dev/null flux build kustomization labs --dry-run \
  --kustomization-file clusters/local/labs.yaml --path projects/labs-synology-iscsi | \
  LABS_SYNOLOGY_LUN_UUID=1c2b3432-a0f3-4cd4-82d4-f508dae95346 flux envsubst --strict
```

The separate Labs checkout builds the Blood core and CLI. Run its `bun run proof` with a compatible `EXECUTOR_BIN` for the runtime and temporary Executor, and `bun --no-env-file scripts/files-proof.ts` for Files with FFmpeg and Chromium. These local checks cannot establish real routing, network policy or volume attachment.

## Private edge and trust

The [Service](network.yaml) requests **192.168.1.69** from `labs-private`. The [candidate MetalLB overlay](../../infrastructure/networking/metallb/labs/kustomization.yaml) takes only that address out of `home-lan` and limits it to the Labs namespace. The [active configuration](../../clusters/local/metallb-config.yaml) still uses the original pools. Nothing reserves this IP yet.

With `externalTrafficPolicy: Local`, the eligible worker with the ready endpoint advertises the address and preserves the client source. Only LAN (`192.168.1.0/24`) and privately routed Tailscale (`100.64.0.0/10`) traffic may reach TCP 443. Remote clients need both split DNS through AdGuard and a private route to the Service address. A source range does not identify a user.

`allocateLoadBalancerNodePorts: false` disables application NodePorts. Kubernetes [still allocates a separate health-check port](https://github.com/kubernetes/kubernetes/blob/v1.33.9/pkg/registry/core/service/storage/alloc.go#L493-L508) for a local LoadBalancer. Check `spec.healthCheckNodePort` and keep it blocked from untrusted networks on every node. It reports endpoint availability and does not serve Labs.

Keep the service off the public internet. Do not create public A, AAAA or CNAME records for Labs, enable proxying, add port forwarding, or route Labs through Cloudflare Tunnel, Traefik or ExternalDNS. The [existing wildcard tunnel](../../terraform/modules/cloudflare/main.tf) reaches Traefik. Labs has no ingress there.

[Nginx](nginx.conf) checks SNI against the requested Host, terminates TLS on 8443, and forwards the original Host, Origin and credentials to Bun on `127.0.0.1:8080` in the same pod. Only this loopback hop uses plain HTTP. The runtime authenticates requests before Blood dispatches an app. Only the base host's `/healthz` needs no credentials.

Keep the 12 MiB request limit aligned with Bun. An 8 MiB file takes 11,184,812 bytes in base64 before JSON and labels. Nginx streams requests and responses without proxy buffering or caching. Labs handles `Range` and sets `Accept-Ranges`, `Content-Range`, `no-store`, `nosniff` and the content security policy, including the HTML slideshow sandbox. Preserve these headers on partial responses too.

### Let's Encrypt verifies DNS only

The [namespaced `labs-acme` Issuer](credentials.yaml) uses Cloudflare DNS-01 exclusively for `labs.stoneforge.dev` and `*.labs.stoneforge.dev`. cert-manager creates and removes temporary public TXT values at `_acme-challenge.labs.stoneforge.dev`. Let's Encrypt never needs to connect to Labs. Certificate Transparency logs disclose the base and wildcard names; issuing this certificate does not publish individual app names.

Before enabling Labs, verify that Cloudflare is authoritative for `stoneforge.dev`, the challenge name has no conflicting delegation, and any effective CAA `issue` and `issuewild` rules allow `letsencrypt.org`. The [cert-manager controller](../../infrastructure/controllers/cert-manager/helmrelease.yaml) needs HTTPS to Let's Encrypt and Cloudflare. Its DNS-01 self-checks use only `1.1.1.1:53` and `8.8.8.8:53` to see the public TXT records despite split DNS. Verify those resolvers are reachable from the controller. **Do not open egress from Labs.**

With approval, prepare [the `labs` namespace](namespace.yaml) and provision a dedicated [Cloudflare API token](https://cert-manager.io/docs/configuration/acme/dns01/cloudflare/) outside Git. Grant only **Zone → DNS → Edit** and **Zone → Zone → Read** on the single `stoneforge.dev` zone. Never use a global key or reuse the ExternalDNS token. The token can edit the whole zone even though the solver selects just two names. Restrict namespace writes, workload creation and Secret access to trusted administrators.

Create the `Opaque` Secret once from a protected file outside the checkout containing just the token, without a trailing newline. `CF_TOKEN_FILE` is the file path. Check the key's presence without printing the token:

```sh
kubectl -n labs create secret generic labs-cloudflare-dns01 --from-file=api-token="$CF_TOKEN_FILE"
kubectl -n labs get secret labs-cloudflare-dns01 -o go-template='{{if index .data "api-token"}}api-token present{{else}}missing api-token{{end}}{{"\n"}}'
```

cert-manager creates `labs-acme-account` for its account key. Neither that Secret nor the DNS token goes into the pod. Keep the DNS credential valid for renewals. The `labs-tls` Secret supplies Nginx with `tls.key` and `tls.crt` (leaf and intermediates). [ACME omits `ca.crt`](https://cert-manager.io/docs/usage/certificate/#target-secret). The readiness probe checks the hostname and chain against the image's public roots while connecting over loopback. Nginx reopens the mounted files on new handshakes.

## One writer on the Synology NAS

The [Synology overlay](../labs-synology-iscsi/kustomization.yaml) binds `labs/labs-data-synology` to the retained `labs-synology-iscsi` volume. The PV and PVC name each other and both set `storageClassName: ""`. A missing LUN cannot trigger dynamic provisioning or a fallback to node storage.

The single `Recreate` replica has a required hostname selector. The disk and private IP support either `cradle` without control-plane, master or etcd roles, or `jitte` with the control-plane role. Both require `stoneforge.dev.node-restriction.kubernetes.io/labs-worker=true`. Only the selected Mini gets NAS access. The unselected Longhorn base remains worker-only.

Before labelling either Mini, verify its node UID, hostname, roles, taints, Linux amd64 architecture, spare CPU and memory, and [NodeRestriction enforcement](https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/#node-isolation-restriction). Confirm that both speakers can announce on the LAN. A node with `node.kubernetes.io/exclude-from-external-load-balancers` cannot host this service. Do not bypass [MetalLB's exclusion](https://metallb.io/troubleshooting/) or tolerate control-plane taints globally. Stop if either Mini fails these checks.

Kustomize copies the [100 GiB volume capacity](../labs-synology-iscsi/volume.yaml) into the claim. Budget 80 GiB for up to 10,240 full-size uploads and 20 GiB for releases, SQLite, filesystem overhead and growth. These are planning figures, not quotas. Monitor both free space on ext4 and the NAS pool, including snapshots. **The manifest neither provisions nor resizes a LUN.**

Only the [runtime](workload.yaml) mounts `/data`, before startup, as a `ReadWriteOncePod` ext4 filesystem. Plain `ReadWriteOnce` would allow a second pod on the same node. Leave `LABS_STORAGE` unset: `local` uses the mounted filesystem at `LABS_ROOT=/data/labs`. UID:GID `10001:10001` creates the private root and subdirectories (0700), `labs.sqlite`, release snapshots and `files/` blobs (0600). `OnRootMismatch` avoids recursively opening those permissions on ordinary remounts.

Agents and operators share Files through authenticated Labs APIs. Never mount this disk on two machines at once, expose it over SMB or NFS, or pass NAS settings to apps. Guests receive app-scoped state only. Pod egress, including DNS, stays denied. Guest processes share the runtime's OS identity, so use trusted operators and block NAS access independently at the network boundary.

### Live NAS checks before activation

After verifying the Minis, use `kubectl label --field-manager=flux-client-side-apply nodes cradle jitte stoneforge.dev.node-restriction.kubernetes.io/labs-worker=true`. The infrastructure reconciler also manages these Nodes and can remove ordinary manual labels. Verify both driver pods and both CSINode registrations after the next reconciliation.

DSM's `labs-iscsi` profile allows TCP 3260 from `cradle`'s reserved LAN address before denying it from all other sources on all interfaces. Keep the independent initiator restriction: source IP alone cannot distinguish a masqueraded pod from its host. The profile leaves other services unchanged. The driver does not configure CHAP or encrypt iSCSI traffic.

Create an immutable ConfigMap `labs-nas` in namespace `labs` outside Git. Set `data.lan-ip` to the verified DSM LAN IPv4 address. Only the startup check references this key. Missing or invalid configuration prevents startup.

Before activation, run `sudo sh scripts/configure-nas-filter.sh "$NAS_LAN" "$NAS_TAIL4" "$NAS_TAIL6"` on both Minis using verified NAS addresses. Preview with `sudo env CHECK_ONLY=1 sh scripts/configure-nas-filter.sh "$NAS_LAN" "$NAS_TAIL4" "$NAS_TAIL6"`. The systemd unit loads a separate nftables table before K3s. It rejects forwarded `cni0` connections to DSM HTTPS and iSCSI, preserving host CSI and the existing reverse proxy's HTTP and Immich routes. It does not cover host-network pods, other nodes or indirect proxy access. Reapply after address changes. Check `sudo nft list table inet homelab_nas` after boot and verify the counters advance from an ordinary test pod on each Mini. To roll back, disable the unit and delete only `table inet homelab_nas`. Never flush the ruleset.

On both Minis, new pods could reach DSM before default-deny took effect. The uncredentialed init container requires explicit refusals for DSM HTTP (5000), Immich (2283), DSM HTTPS (5001) and iSCSI (3260) in the same pass. The host filter intentionally leaves the first two available to the proxy, so checking only the last two would miss delays in Kubernetes policy enforcement. Verify the listeners from the authorized host: a closed listener also returns refusal. This startup check cannot enforce continuous isolation or protect other pods. Keep the NAS address current and verify independent network isolation before cutover.

The [Synology node driver](../../infrastructure/storage/synology/node.yaml) is outside the active infrastructure bundle. Preview with `KUBECONFIG=/dev/null kubectl kustomize infrastructure/storage/synology`. With separate approval, prepare the namespace and Secret, then add `storage/synology` to the infrastructure bundle. Keep Labs suspended and the target offline during registration.

This configuration supports prebound iSCSI disks only. [Synology v1.4.1 logs in on the node](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/driver/nodeserver.go#L395-L427) and [does not implement controller attachment](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/driver/controllerserver.go#L291-L297). No provisioner, external attacher, StorageClass or cluster-wide role is installed. The privileged driver can access the host and the NAS administrator credential on both labelled Minis. Restrict namespace administration accordingly. DSM permissions still control which initiator can mount the disk.

Supply `client-info.yml` in `synology-csi/client-info-secret` with one `clients` entry: direct NAS LAN `host`, `port: 5001`, `https: true`, `username: kubernetes-csi`, `password`, `tlsServerName: synology` and `tlsCACert` containing the independently verified public certificate or CA in PEM format. Never include the NAS private key. Do not use the web proxy, whose last hop is HTTP. On certificate or password rotation, update the Secret and restart the driver under change approval. Registration alone does not prove login: verify DSM system info and the LUN identity before any mount.

1. Check SAN Manager, compatible CSI sidecars and, on **both** workers, `iscsiadm`, `iscsid`, `iscsi_tcp` and `csi.san.synology.com` registration. Use a reviewed [Synology CSI release](https://github.com/SynologyOpenSource/synology-csi/tree/v1.4.1) and verify that the cluster honors `ReadWriteOncePod` and `fsGroup`. Keep DSM credentials in the driver's `synology-csi/client-info-secret` outside Git. Require verified HTTPS to DSM, using `tlsCACert` and `tlsServerName` as needed. Never disable verification or give Labs access to that Secret.
2. Identify a dedicated 100 GiB (107,374,182,400 bytes) whole-device ext4 LUN by its **DSM LUN UUID**, not the filesystem UUID, IQN or mapping number. Verify its capacity, contents, backups and filesystem independently before CSI first sees it. [Driver v1.4.1](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/dsm/service/dsm.go#L823-L856) discovers mapped LUNs whose names start with `k8s-csi`. Use exactly one target with exactly this LUN, no other mapping or PV. [The node driver](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/driver/nodeserver.go#L703-L746) can format an unrecognized disk or grow a filesystem. Stop on any mismatch. Review the declared capacity and tests if the actual LUN differs.
3. Use separate initiator identities and a private storage network. Restrict the target to **one** authorized initiator and one session. Block the pod network and other initiators, including the standby, from this LUN. An allowlist for both workers on TCP 3260 does not enforce exclusive access. Verify FUA and SYNCHRONIZE CACHE support and power protection for any write cache. A static PV cannot enable these settings.
4. Supply an immutable `flux-system/labs-synology-binding` ConfigMap outside Git with just `data.LABS_SYNOLOGY_LUN_UUID` set to the verified ID. Check the rendered `spec.csi.volumeHandle` against DSM before activation. A missing ConfigMap blocks reconciliation; the offline strict check does not imply strict substitution on the cluster.
5. With separate approval and a disposable LUN, confirm the standby cannot log in, restart the workload on the selected Mini and rehearse the handoff below. Verify both apps, Files bytes and a backup restore.

### Recovery on the two Minis

For a reboot or network outage, wait for the selected Mini. Kubernetes tolerates lost heartbeats indefinitely. If the shared outlet loses power, let the NAS and both Minis recover with the same ownership. Check storage, private DNS and HTTPS before declaring recovery. If `jitte` fails, restore it first: it runs K3s and the private resolver. Never switch the shared outlet to isolate a Mini.

For a permanent failure or planned move, obtain approval for downtime and the following changes:

1. Reconcile zero Labs replicas. Confirm a clean stop, unmount and logout, or physically verify the failed Mini is off and keep it off. A missing heartbeat is insufficient. Only after confirmed shutdown consider [Kubernetes out-of-service cleanup](https://kubernetes.io/docs/concepts/cluster-administration/node-shutdown/#non-graceful-node-shutdown), which affects other workloads on that node too.
2. Revoke the old initiator in SAN Manager. Confirm no remaining session or pending writes, no old pod or attachment and no stale IP announcement. If uncertain, stop. Replace the TCP 3260 source in `labs-iscsi` with the new Mini's verified LAN address, keeping the deny rule. Grant only the new initiator access to the same LUN. Verify the old host is blocked before mounting.
3. Change the [overlay](../labs-synology-iscsi/kustomization.yaml) hostname `value: cradle` to `value: jitte` and update the expected hostname in `scripts/labs.test.ts`. Leave the affinity lists, PV, claim, IP and DNS unchanged. Recheck the render and restore one replica through GitOps.
4. Verify one mount and one ready endpoint, then test both apps, Files and authenticated MCP. Keep the old Mini denied when it returns. To move back, repeat the same steps in reverse host order.

### Moving an existing store requires approved downtime

Stop writes, reconcile zero replicas, confirm unmount and fence the previous writer. Back up and restore **all of `/data/labs`** offline, including SQLite, WAL sidecars, `releases/` and `files/`, preserving ownership, modes and hard links. Keep both claims and the data intact. Verify app state and file digests before reopening traffic. To revert, stop and fence again, then bring the old store up to date offline. Never change a bound claim's class, repoint a PV or let two copies accept writes.

The [Longhorn base](workload.yaml) is a separate 10 GiB recovery option only. It cannot hold a full NAS store. Any switch requires explicit approval, a capacity check on both [Longhorn](../../infrastructure/storage/longhorn/storageclass.yaml) nodes, and the migration above. Change the single Flux entry to `./projects/labs`, remove `postBuild` and update the selection test in the same review. Never enable both paths.

## Activation requires approval

1. Complete the NAS and recovery checks above. Confirm the address is free in MetalLB, DHCP and the LAN. Check the route from the actual remote Executor host, including split DNS. Verify firewall and CNI enforcement from LAN, VPN, pod and untrusted networks. Confirm no public wildcard, tunnel or catch-all route serves Labs. Test direct pod access too, including through any VPN subnet routes.
2. Build the reviewed Labs revision for Linux amd64 using its Dockerfile, for example `docker build --platform linux/amd64 -t localhost/labs:platform-1 "$LABS_CHECKOUT"`. Preload it, the exact Nginx digest from `workload.yaml` and the Python init image from the Synology overlay into **each eligible worker**. Verify matching K3s image IDs with `k3s crictl images --digests`. All three use `Never`; no registry is required at startup. Give each new platform build a fresh tag and retain the previous image for rollback.
3. With separate network approval, switch the single `metallb-config` path to `./infrastructure/networking/metallb/labs`. Review the path test in the same change. Do not reconcile two overlapping pools. Confirm MetalLB accepts the configuration, both workers have speakers on the LAN and no existing service changes IP or announcer.
4. Confirm the cluster, public issuance approval and DNS-01 prerequisites above. Enable only the Labs Flux entry, updating its suspension tests in the same review. Wait for both `issuer/labs-acme` and `certificate/labs` to report `Ready=True` in `labs`. Issuer readiness alone does not prove the token works. Inspect `kubectl -n labs get certificaterequests,orders.acme.cert-manager.io,challenges.acme.cert-manager.io` if issuance stalls. During validation, check `dig @1.1.1.1 TXT _acme-challenge.labs.stoneforge.dev` and the second resolver, then confirm cleanup. Leave private records alone if propagation is slow.
5. Check `kubectl -n labs get externalsecret,pvc,deploy,pod,svc -o wide` and `kubectl get pv labs-synology-iscsi`. Verify `labs-data-synology` is bound to that PV. Trace `/data` back to the expected ext4 device and sole DSM session on the granted worker. Verify ownership, modes, pod readiness and the Service IP. A bound claim alone does not prove the correct disk is mounted.
6. Before switching AdGuard, run `curl -q --noproxy '*' --resolve labs.stoneforge.dev:443:192.168.1.69 https://labs.stoneforge.dev/healthz` with normal system trust. Expect `ok`. Repeat without credentials for `/mcp`, `/api/files` and `https://notes.labs.stoneforge.dev/` using the matching `--resolve` hostname. Each must pass TLS verification and return 401. Verify disallowed sources cannot reach Labs and pod egress cannot reach a test destination on the NAS network.
7. Only after DNS approval, run `scripts/stage-labs-dns.sh` with local SOPS access. Review the encrypted AdGuard config and its rollout checksum as a separate change. The script derives both names and the address from the certificate and Service and applies nothing. After reconciliation, check the base and an app on LAN and Tailscale: both must resolve only to the private address. Check unrelated records still work. From outside the VPN and LAN, verify public DNS returns no address or alias for either name, including via a parent wildcard, and no public route reaches Labs. Stop before sending credentials if any check fails.
8. With approved test data, upload an 8 MiB file, a video and an HTML slideshow. Verify a second authenticated client can find and fetch the same bytes after a controlled restart. Seek through the video and check `Range: bytes=0-31` on `/api/files/{id}/view` returns 206 with the first 32 bytes and correct `Content-Range`. Expect 416 past the end. Confirm the slideshow's `Content-Security-Policy` starts with `sandbox;` and no scripts run.

cert-manager rotates the leaf key and renews automatically with 33% of the issued lifetime remaining. Monitor `kubectl -n labs get certificate labs -o custom-columns=RENEW:.status.renewalTime,EXPIRES:.status.notAfter`. After renewal, confirm the served serial changes, both names remain trusted and the pod stays ready. Investigate a missed renewal before expiry; never bypass verification or delete `labs-tls` to force issuance.

## Clients and rollback

Use `LABS_URL=https://labs.stoneforge.dev` and the normal trust stores in browsers, Bun and the private Executor. No additional root installation or CA override is needed. Block public DNS fallback for this subtree, bypass external proxies and keep certificate verification enabled.

External Secrets generates `labs-auth` key `token` locally once. Treat it as a full operator credential. Supply it through a secure client secret store as `LABS_TOKEN` to the CLI, as the password for browser user `labs`, or as a bearer credential for Streamable HTTP at `https://labs.stoneforge.dev/mcp`. No tokens in source, URLs or generated Executor files. Restart the runtime after rotating the token and reconnect clients.

Generate the private Executor app with `bun mcp/executor-files.ts` in the Labs checkout using just `LABS_URL`. Install on a self-hosted Executor with private reachability, then connect through its credential form. Check both apps with `list_apps`, `app_status` and `app_versions`, and shared files with `files_search`, `files_read` and `files_fetch`. Verify approval before `sleep_app`, `wake_app`, `rollback_app`, `files_upload`, `files_update` or `files_delete`. Do not expose the edge to a hosted runner to make these checks pass.

Roll back an app with `labs rollback <id>`; its data stays with the ID. For a platform regression, restore the prior image reference through Flux. To withdraw Labs, revert only the two private DNS rewrites and their checksum, then reconcile zero replicas while retaining the IP and data. **Suspending Flux alone stops neither the running workload nor cert-manager renewals.** Keep the namespace, issuer, credentials and PVC intact.
