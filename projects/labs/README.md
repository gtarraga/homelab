# Private Labs

[The active homelab Flux entry](../../clusters/local/labs.yaml) selects **Synology iSCSI for apps and Files**. Do not apply `projects/labs` directly: it is the Longhorn base. The separate `projects` bundle deploys neither variant.

**Labs runs on `cradle`. Moving it to `jitte` is manual.** Kubernetes can restart the runtime on the same Mini without a recovery controller. When restoring a cluster, suspend Labs before reconciliation until storage and images are ready. Changing AdGuard rolls the resolver for the whole homelab, so keep that cutover separate.

One private gateway route and certificate cover `https://labs.stoneforge.dev/` and `https://<id>.labs.stoneforge.dev/`. `labs deploy ./my-app` updates the running platform. Adding or rolling back an app needs no cluster, image, certificate or DNS change.

Open [portal review](https://labs.stoneforge.dev/?amp) as an operator to send feedback to `gtarraga/homelab`. Review selected page text before sending. Only `https://labs.stoneforge.dev` is allowed in Amp. `LABS_AMP_WIDGETS` maps only `portal` to the public script ID. Leave app subdomains out of both settings. Remove `?amp` for ordinary browsing.

## Diagnose a private URL without credentials

Run `bash scripts/check-labs.sh lan` from a LAN client using AdGuard, or `bash scripts/check-labs.sh tailnet` from a Tailscale client using split DNS. A Mac on Wi-Fi with Tailscale DNS enabled may use the tailnet path. The script needs Bash, dig and curl. It checks public DNS, the actual private gateway address, trusted TLS and unauthenticated responses. It never reads the operator token. A successful probe does not prove every public network path is blocked.

With read-only access to the homelab context, compare the applied revision with `main`, check storage and endpoints, and correlate a failed probe with the gateway logs:

```sh
kubectl config current-context
kubectl -n flux-system get kustomization labs infra
kubectl -n labs get certificate,pvc,pod,svc,endpointslice,ingressroutetcp,middlewaretcp -o wide
kubectl -n kube-system logs deploy/traefik -c traefik --since=2m | grep -F labs-private-clients
```

If the certificate and pod are ready but the gateway rejects `10.42.0.1`, it sees the node bridge instead of the client. Check Traefik's `externalTrafficPolicy` and the Tailscale subnet router's source NAT. Do not trust the bridge address or disable the allowlist. Check public NodePorts on every node and live wildcard tunnels separately: this checkout describes only the `homelab` tunnel.

### Preserve client addresses on the shared gateway

Before switching, inventory `kubectl get middleware,middlewaretcp -A -o yaml` and check routes that apply a source filter **after** login. A 401 does not test that filter. Record the old ranges and compare existing services from both networks before and after. Keep the legacy Pelts writer stopped and its Service fenced while the migrated app accepts writes. Never restart it against a stale save.

For LAN traffic, Traefik needs `externalTrafficPolicy: Local` and a ready endpoint on the MetalLB announcer (`jitte`). For tailnet traffic, run `sudo env CHECK_ONLY=1 sh scripts/configure-gateway-source.sh` on `jitte` first. Verify the tailnet address, pod subnet, bridge and translated HTTPS port against the node and Traefik pod. After approval, `sudo sh scripts/configure-gateway-source.sh` installs the persistent host rule outside Flux. Repeat this step when rebuilding the node. It preserves the source only for tailnet HTTPS to that host and port, leaving other subnet traffic masqueraded.

Run both client probes, then check `sudo nft list table ip homelab_gateway` for increasing counters on new tailnet connections. To roll back, restore the previous Traefik policy in Git, disable the host unit with `sudo systemctl disable --now homelab-gateway.service`, and run `sudo nft delete table ip homelab_gateway` (stopping the unit alone leaves the rule loaded). Restore the previous middleware ranges in coordination with the switch. Expect Labs to reject bridge traffic again.

## Check without a cluster

From the homelab root, as a regular user:

```sh
KUBECONFIG=/dev/null kubectl kustomize projects/labs-synology-iscsi
KUBECONFIG=/dev/null bun --no-env-file test scripts/labs.test.ts
```

Use Bun 1.4, `kubectl`, Mike Farah `yq` v4, `jq`, Nginx with HTTP SSL (tested on 1.30.8), OpenSSL 3 and curl. Tests check storage, routing, isolation and the issuer reference. They run Nginx on loopback with a disposable certificate chain and HTTP peer, including 8 MiB uploads and video ranges. The probe must reject both an incomplete chain and an untrusted root.

Preview the selected Flux build with CLI 2.8. A dry run skips `substituteFrom` lookups, so substitute a **dummy** ID locally. Never apply this output.

```sh
KUBECONFIG=/dev/null flux build kustomization labs --dry-run \
  --kustomization-file clusters/local/labs.yaml --path projects/labs-synology-iscsi | \
  LABS_SYNOLOGY_LUN_UUID=1c2b3432-a0f3-4cd4-82d4-f508dae95346 flux envsubst --strict
```

The separate Labs checkout builds the Blood core and CLI. Run its `bun run proof` with a compatible `EXECUTOR_BIN` for the runtime and temporary Executor, and `bun --no-env-file scripts/files-proof.ts` for Files with FFmpeg and Chromium. These local checks cannot establish real routing, network policy or volume attachment.

## Private edge and trust

AdGuard's existing `stoneforge.dev` wildcard sends LAN clients to the shared Traefik address and tailnet clients to `jitte` on Tailscale. The [TCP route](network.yaml) selects the Labs hostnames during the TLS handshake. Traefik watches Kubernetes endpoints behind the ClusterIP Service. Moving a pod or recreating that Service requires no DNS update or dedicated MetalLB address. If the shared gateway itself moves, update the wildcard answers.

The TCP middleware permits LAN (`192.168.1.0/24`) and Tailscale (`100.64.0.0/10`) sources. NetworkPolicy admits only Traefik pods from `kube-system` on 8443. The gateway passes encrypted bytes to Nginx without holding the Labs key. Nginx sees the gateway address, so never use that address to authenticate a user.

The base host blocks `/mcp` at this gateway even for operators. Only [private Executor](../executor/README.md) can use the separate 9443 MCP listener. The operator API and CLI remain independent of this MCP restriction.

Keep the service off the public internet. The [existing wildcard tunnel](../../terraform/modules/cloudflare/main.tf) reaches Traefik's HTTP port 80. Labs uses only `websecure` with TLS passthrough. Never forward HTTP to Labs or add a public DNS record, ExternalDNS annotation, tunnel or port forward. Verify the tunnel still targets HTTP before changing the gateway.

Test the Homepage shortcut as well as direct navigation in a fresh browser window on each network. Chromium can reuse Homepage's HTTP/2 connection because its wildcard certificate also covers `labs.stoneforge.dev`. The `misdirected` route only rejects such requests with 421 so the browser retries with a new TLS handshake. Keep `HostRegexp` here: a literal `Host` can take priority over TCP passthrough. This route must never point to an application. To probe it, run `curl --http2 -i https://home.stoneforge.dev/ -H 'Host: labs.stoneforge.dev'` without credentials. Expect 421, then 401 when opening Labs directly without credentials.

[Nginx](nginx.conf) checks SNI against the requested Host, terminates TLS on 8443, and forwards the original Host, Origin and credentials to Bun on `127.0.0.1:8080` in the same pod. Only this loopback hop uses plain HTTP. The runtime authenticates requests before Blood dispatches an app. Only the base host's `/healthz` needs no credentials.

Keep the 12 MiB request limit aligned with Bun. An 8 MiB file takes 11,184,812 bytes in base64 before JSON and labels. Nginx streams requests and responses without proxy buffering or caching. Labs handles `Range` and sets `Accept-Ranges`, `Content-Range`, `no-store`, `nosniff` and the content security policy, including the HTML slideshow sandbox. Preserve these headers on partial responses too.

### Let's Encrypt verifies DNS only

The [Labs Certificate](credentials.yaml) requests `labs.stoneforge.dev` and `*.labs.stoneforge.dev` from the existing `letsencrypt-cloudflare` ClusterIssuer. The parent wildcard does not cover individual Labs apps. cert-manager creates and removes temporary public TXT values at `_acme-challenge.labs.stoneforge.dev`. Let's Encrypt never needs to connect to Labs. Certificate Transparency logs disclose the base and wildcard names; issuing this certificate does not publish individual app names.

Before enabling Labs, verify that Cloudflare is authoritative for `stoneforge.dev`, the challenge name has no conflicting delegation, and any effective CAA `issue` and `issuewild` rules allow `letsencrypt.org`. The [cert-manager controller](../../infrastructure/controllers/cert-manager/helmrelease.yaml) needs HTTPS to Let's Encrypt and Cloudflare. Its DNS-01 self-checks use only `1.1.1.1:53` and `8.8.8.8:53` to see the public TXT records despite split DNS. Verify those resolvers are reachable from the controller. **Do not open egress from Labs.**

The ClusterIssuer is a prerequisite outside this bundle. After a cluster restore, verify `kubectl get clusterissuer letsencrypt-cloudflare -o yaml` shows the production Let's Encrypt server, a Cloudflare DNS-01 solver and `Ready=True`. Keep its account key and DNS token in cert-manager's namespace. Do not copy either into Labs. A failure of the shared token affects renewals for every certificate using it.

The `labs-tls` Secret supplies Nginx with `tls.key` and `tls.crt` (leaf and intermediates). [ACME omits `ca.crt`](https://cert-manager.io/docs/usage/certificate/#target-secret). The readiness probe checks the hostname and chain against the image's public roots while connecting over loopback. Nginx reopens the mounted files on new handshakes.

## One writer on the Synology NAS

The [Synology overlay](../labs-synology-iscsi/kustomization.yaml) binds `labs/labs-data-synology` to the retained `labs-synology-iscsi` volume. The PV and PVC name each other and both set `storageClassName: ""`. A missing LUN cannot trigger dynamic provisioning or a fallback to node storage.

The single `Recreate` replica has a required hostname selector. The disk supports either `cradle` without control-plane, master or etcd roles, or `jitte` with the control-plane role. Both require `stoneforge.dev.node-restriction.kubernetes.io/labs-worker=true`. Only the selected Mini gets NAS access. The unselected Longhorn base remains worker-only.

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

## Platform releases from GitHub

Pushing to `gtarraga/labs` **main starts a production release**. The private image workflow builds and tests the pushed commit, skips deployment if a newer commit has landed and dispatches [Deploy Labs](../../.github/workflows/labs-deploy.yml) with the source SHA and immutable image digest. Manual image builds remain publish-only. The single `Recreate` replica briefly interrupts service when it switches. Neither runner needs cluster access.

Homelab stages fresh preview Jobs on both Minis, waits for the trusted `flux/labs-pulls` status, runs the checked `deploy` path below and waits for `flux/labs` on the deployment commit. The Labs workflow links to that run and reports its outcome. If Homelab `main` advances during staging, the release stops rather than rebasing. After investigating, rerun the failed **Labs** deployment job for the current source head. A failed health check may mean the image already switched. Check the live revision before retrying or rolling back.

### One-time setup

1. In private `gtarraga/labs`, manually run **Publish private Labs image** on `main` with the approved full source SHA. Only for first creation, select bootstrap to push an empty marker. The workflow checks GHCR visibility before pushing any Labs layers. Keep the package private and retain prior digests. The current pull token is dedicated to Labs but can read all packages visible to its owner. Rotate before 2027-03-30 and repeat staging after the hourly Secret refresh.
2. Install GitHub App `gtarraga-labs-flux` on `gtarraga/homelab` only, with **Commit statuses: read and write**, no code write or webhooks. The release script checks the bot login. Use secure credential forms to store `GHCR_USERNAME`, `GHCR_READ_TOKEN` (classic PAT, `read:packages` only), `STATUS_APP_ID`, `STATUS_INSTALLATION_ID` and `STATUS_PRIVATE_KEY` (PEM) as SecureStrings under `/homelab/apps/labs/` in eu-west-1. [External Secrets](../labs-pulls) delivers the pull secret to `labs` and the App credentials to `flux-system`. Neither belongs in Git or the orb.
3. The [Flux setup](../../clusters/local/labs-releases.yaml) runs independently of the live Deployment. Check GitHub receives `flux/labs` and `flux/labs-pulls` from the expected bot. A green setup commit without Jobs does not authorize promotion.
4. Use the checked `deploy` command below for direct promotion to `main`. A plain `git push` skips verification. The [PR check](../../.github/workflows/labs-release.yml) still verifies optional PRs. Review changes to the gate and Flux configuration separately.
5. Install `labs-deploy.yml` on Homelab `main` before enabling Labs pushes. Set the **Labs** repository Actions secret `HOMELAB_ACTIONS_TOKEN` to a fine-grained GitHub token scoped only to `gtarraga/homelab` with **Actions: read and write**. Rotate it before expiry. This permission can dispatch other enabled Homelab workflows too. Do not grant Contents write to the token. Only the Homelab job uses its own `GITHUB_TOKEN` to push the two manifest commits.

### Stage, promote and recover

Use a clean checkout of current homelab `main` for each step, with Bash, GNU sed, OpenSSL, jq and `gh` authenticated for commit-status reads. Set `digest` to the `sha256:…` value from the approved Labs run summary, never a tag. Review the source SHA and digest together.

1. Run `bash scripts/labs-release.sh stage-preview "$digest"` for images with `runtime/preview-probe.ts`. Review, commit and push only `projects/labs-pulls/jobs.yaml` to `main`. Flux waits for a fresh Job on **each** of `cradle` and `jitte`. Each requests all three pinned images and runs the isolated synthetic preview with only a writable `/tmp`, no live data, mounted secrets or API tokens. A cached layer can be reused. No Deployment changes here. A failed probe does not establish why it failed. Keep the sandbox intact. Use `stage` instead of `stage-preview` for older images or a separately reviewed fallback release with supplied artwork or initials only. A successful version check does not prove cover generation.
2. After `flux/labs-pulls` succeeds on current `main`, run `bash scripts/labs-release.sh promote "$digest"`. It checks the exact Job pair and latest trusted status. On failure, fix the cause and stage again with fresh Job names. Missing, skipped or stale reports are not success. Review the diff, preview the Flux build as above and commit only the runtime image change in `projects/labs/workload.yaml` locally.
3. Run `bash scripts/labs-release.sh deploy "$digest"`. It reproduces the commit from `origin/main` in a clean worktree, checks the rendered image, runs the offline Labs tests and pushes that exact commit directly to `main`. If the base changes, start again from current `main` and recheck the staged digest and status. Never force-push or automatically retry an older release.
4. Wait for `flux/labs` and run `bash scripts/labs-release.sh health` at the pushed commit. Allow for Git polling and the five-minute health timeout. This verifies Deployment readiness including the loopback TLS probe. Run `bash scripts/check-labs.sh tailnet` from a private client and check the affected app behavior and logs separately.
5. If the release regresses, stage and promote the retained previous digest through the same checks, then verify `health` again. Do not bypass the gate on a missing status. Flux retries failures, it does not revert Git. Check data compatibility first: image rollback does not restore SQLite or files.

## Activation requires approval

1. Complete the NAS and recovery checks above. Check the route from the actual remote Executor host, including split DNS. Verify firewall and CNI enforcement from LAN, VPN, pod and untrusted networks. Confirm no public wildcard, tunnel or catch-all route serves Labs. Test direct pod access too, including through any VPN subnet routes.
2. For a registry deployment follow [the release checks](#platform-releases-from-github). Only for the legacy `Never` baseline, build the reviewed Labs revision with `rev=$(git rev-parse HEAD)` then `git archive "$rev" | docker build --platform linux/amd64 --label org.opencontainers.image.revision="$rev" -t "localhost/labs:git-${rev:0:12}" -` using Bash on an amd64 builder. Match the tag in `workload.yaml`. Preload it, the exact Nginx digest from `workload.yaml` and the Python init image from the Synology overlay into **each eligible worker**. Verify matching K3s image IDs with `k3s crictl images --digests`.
3. Verify Traefik watches TCP routes and that the gateway pod labels match the NetworkPolicy. Check both private DNS answers before routing traffic.
4. Confirm the cluster, public issuance approval and DNS-01 prerequisites above. Enable only the Labs Flux entry, updating its suspension tests in the same review. Wait for `kubectl -n labs wait --for=condition=Ready certificate/labs --timeout=5m`. Issuer readiness alone does not prove the token works. Inspect `kubectl -n labs get certificaterequests,orders.acme.cert-manager.io,challenges.acme.cert-manager.io` if issuance stalls. During validation, check `dig @1.1.1.1 TXT _acme-challenge.labs.stoneforge.dev` and the second resolver, then confirm cleanup. Leave private records alone if propagation is slow.
5. Check `kubectl -n labs get externalsecret,pvc,deploy,pod,svc -o wide` and `kubectl get pv labs-synology-iscsi`. Verify `labs-data-synology` is bound to that PV. Trace `/data` back to the expected ext4 device and sole DSM session on the granted worker. Verify ownership, modes, pod readiness and the Service IP. A bound claim alone does not prove the correct disk is mounted.
6. On LAN and Tailscale run `curl -q --noproxy '*' https://labs.stoneforge.dev/healthz` with normal system trust. Expect `ok`. Repeat without credentials for `/mcp` (403), `/api/files` and `https://notes.labs.stoneforge.dev/` (both 401). Verify disallowed sources cannot reach Labs and pod egress cannot reach the NAS.
7. Check unrelated records still work. Verify public DNS returns no address or alias for either name and the HTTP tunnel entry point cannot serve Labs. Stop before sending credentials if any check fails.
8. With approved test data, upload an 8 MiB file, a video and an HTML slideshow. Verify a second authenticated client can find and fetch the same bytes after a controlled restart. Seek through the video and check `Range: bytes=0-31` on `/api/files/{id}/view` returns 206 with the first 32 bytes and correct `Content-Range`. Expect 416 past the end. Confirm the slideshow's `Content-Security-Policy` starts with `sandbox;` and no scripts run.

cert-manager rotates the leaf key and renews automatically with 33% of the issued lifetime remaining. Monitor `kubectl -n labs get certificate labs -o custom-columns=RENEW:.status.renewalTime,EXPIRES:.status.notAfter`. After renewal, confirm the served serial changes, both names remain trusted and the pod stays ready. Investigate a missed renewal before expiry; never bypass verification or delete `labs-tls` to force issuance.

## Clients and rollback

Use `LABS_URL=https://labs.stoneforge.dev` and the normal trust stores in browsers, Bun and the private Executor. No additional root installation or CA override is needed. Block public DNS fallback for this subtree, bypass external proxies and keep certificate verification enabled.

External Secrets generates `labs-auth` key `token` locally once. Treat it as a full operator credential. Supply it through a secure client secret store as `LABS_TOKEN` to the CLI, as the password for browser user `labs`, or as a bearer credential for Streamable HTTP at `https://labs.stoneforge.dev/mcp`. No tokens in source, URLs or generated Executor files. Restart the runtime after rotating the token and reconnect clients.

For one app, use Basic user `app` on its own HTTPS hostname. Follow the Labs grant format: one random 64-character lowercase hex password per recipient, with its ASCII SHA-256 hex digest as the key and the app ID as the value in the `labs-grants` Secret. Keep passwords in a password manager. Mount the whole directory read-only into the runtime, never a `subPath`. Missing grants deny access. After removal, verify a 401 with the old password once the kubelet refreshes the projection. Do not change DNS, ingress or the operator token to share an app.

Generate the private Executor app with `bun mcp/executor-files.ts` in the Labs checkout using just `LABS_URL`. Install on a self-hosted Executor with private reachability, then connect through its credential form. Check both apps with `list_apps`, `app_status` and `app_versions`, and shared files with `files_search`, `files_read` and `files_fetch`. Verify approval before `sleep_app`, `wake_app`, `rollback_app`, `files_upload`, `files_update` or `files_delete`. Do not expose the edge to a hosted runner to make these checks pass.

Roll back an app with `labs rollback <id>`; its data stays with the ID. For a platform regression, restore the prior image reference through Flux. To withdraw Labs, remove its TCP route and reconcile zero replicas. Leave the shared DNS rules alone. **Suspending Flux alone stops neither the running workload nor cert-manager renewals.** Keep the namespace, issuer, credentials and PVC intact.
