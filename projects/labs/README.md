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

Use Bun 1.4, `kubectl`, Mike Farah `yq` v4, `jq`, Nginx with HTTP SSL (tested on 1.30.8), OpenSSL 3, curl, `age-keygen`, SOPS with `set --value-stdin`, `shasum` and Perl. The tests render both storage choices, check the suspended Flux entry and compare the remaining resources. They run the rendered Nginx config on loopback with a disposable CA and HTTP peer. DNS tests use a fresh age key and a synthetic AdGuard Secret, including stale-checksum and conflicting-record cases. They never run the staging script against this checkout.

To preview the optional volume with Flux CLI 2.8, substitute a **dummy** ID locally. Never apply this output. A dry-run build alone skips `substituteFrom` lookups.

```sh
KUBECONFIG=/dev/null kubectl kustomize projects/labs-synology-iscsi | \
  LABS_SYNOLOGY_LUN_UUID=1c2b3432-a0f3-4cd4-82d4-f508dae95346 flux envsubst --strict
```

The separate Labs checkout builds the Blood core and CLI. Run its `bun run proof` with a compatible `EXECUTOR_BIN` for the runtime and temporary Executor. Neither suite establishes that real routing, network policy or volume attachment works.

## Private edge and trust

The [Service](network.yaml) requests **192.168.1.69** from `home-lan`. This is a candidate, not a reservation. MetalLB advertises this pool on `jitte`; `externalTrafficPolicy: Local` keeps the client source. Only LAN (`192.168.1.0/24`) and privately routed VPN (`100.64.0.0/10`) traffic may reach TCP 443. Remote clients need both split DNS and a private route to the Service address. A source range does not identify a user. Do not add port forwarding, a public ingress, a public DNS record or a tunnel to Labs: the existing wildcard tunnel reaches Traefik.

[Nginx](nginx.conf) checks SNI against the requested Host, terminates TLS on 8443, and forwards the original Host, Origin and credentials to Bun on `127.0.0.1:8080` in the same pod. Only this loopback hop uses plain HTTP. The runtime authenticates requests before Blood dispatches an app. Only the base host's `/healthz` needs no credentials.

The [namespaced issuer](credentials.yaml) needs a `kubernetes.io/tls` Secret called `labs-issuer`, provisioned outside Git. Use a dedicated CA intermediate constrained to `labs.stoneforge.dev` and descendants, with `CA:TRUE`, path length zero and certificate-signing usage. Put the intermediate followed by its parent chain through the private CA's root certificate in `tls.crt`, and **only the intermediate's key** in `tls.key`. Keep the root key offline. Restrict namespace and secret access to trusted administrators.

cert-manager signs the 90-day leaf locally. The readiness probe verifies the chain against the projected `ca.crt`; Nginx reopens the projected key pair on new handshakes. Track issuer expiry separately. Rotate before it has less than a full leaf lifetime left, distribute any new trust anchor first and explicitly renew the leaf: [CA Secret changes alone do not trigger reissuance](https://cert-manager.io/docs/configuration/ca/).

## One writer on either block volume

The default [workload](workload.yaml) requests `labs-data` on [Longhorn](../../infrastructure/storage/longhorn/storageclass.yaml). The [Synology overlay](../labs-synology-iscsi/) instead binds `labs-data-synology` to one existing iSCSI LUN. Both use a retained 10 GiB ext4 filesystem, one `Recreate` replica on `jitte` and `ReadWriteOncePod`. Plain `ReadWriteOnce` would permit a second writer on that node. Never substitute SMB, NFS or a shared volume.

Only the runtime mounts `/data`, before startup. Leave `LABS_STORAGE` unset: the local backend uses `LABS_ROOT=/data/labs` on either disk. UID:GID `10001:10001` creates this private directory (0700) beneath the group-writable mount root, with `labs.sqlite` at 0600. `OnRootMismatch` avoids recursively opening those permissions on ordinary remounts. Keep SQLite, WAL and releases together.

Guests receive app-scoped state through the runtime, without NAS credentials, a host mount or network capabilities. The namespace denies pod egress, including DNS. The workers share the runtime's OS identity; this is for trusted operators, not hostile tenants. Keep NAS access blocked independently at the network boundary.

### Optional Synology iSCSI prerequisites

The existing Synology web routes and [Longhorn node preparation](../../infrastructure/storage/longhorn/prepare-node.sh) do not install Synology CSI. The overlay installs no driver and provisions no LUN. Verify these prerequisites under separate approval before using it:

1. Check SAN Manager, `iscsiadm`, `iscsid`, `iscsi_tcp`, `csi.san.synology.com` registration on `jitte` and compatible CSI sidecars. Use a reviewed [Synology CSI release](https://github.com/SynologyOpenSource/synology-csi/tree/v1.4.1) and verify that the cluster honors `ReadWriteOncePod` and `fsGroup`. Keep DSM credentials in the driver's `synology-csi/client-info-secret` outside Git. Require verified HTTPS to DSM, using `tlsCACert` and `tlsServerName` as needed. Never disable verification or give Labs access to that Secret.
2. Identify a dedicated 10 GiB whole-device ext4 LUN by its **DSM LUN UUID**, not the filesystem UUID, IQN or mapping number. Check its identity and filesystem independently before CSI first sees it. [Driver v1.4.1](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/dsm/service/dsm.go#L823-L856) discovers mapped LUNs whose names start with `k8s-csi`. Use exactly one target with exactly this LUN, no other mapping or PV. [The node driver](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/driver/nodeserver.go#L703-L746) can format an unrecognized disk or grow a filesystem. Stop if identity, contents or size are uncertain.
3. Restrict the target to `jitte`'s initiator and one private data portal/session. Limit TCP 3260 to that node on the storage network. Verify other initiators and the pod network cannot connect. Confirm FUA and SYNCHRONIZE CACHE support is enabled on the LUN and any write cache is power protected. A static PV cannot enable these settings. [The driver does not fence previous writers](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/driver/controllerserver.go#L291-L297). Block the old initiator and confirm its sessions are gone before failover, even after node loss.
4. Supply an immutable `flux-system/labs-synology-binding` ConfigMap outside Git with just `data.LABS_SYNOLOGY_LUN_UUID` set to the verified ID. Check the rendered `spec.csi.volumeHandle` against DSM before activation. A missing ConfigMap blocks reconciliation; the offline strict check does not imply strict substitution on the cluster.
5. To select the overlay, add `patches: [{path: labs-synology-iscsi.patch.yaml}]` to [the local cluster bundle](../../clusters/local/kustomization.yaml). The [patch](../../clusters/local/labs-synology-iscsi.patch.yaml) changes the existing suspended entry. Never add a second entry. The classless PV and PVC name each other, so a missing LUN cannot fall back to a new Longhorn volume.

**Switching an existing store requires approved downtime.** Stop writes, reconcile zero replicas, confirm unmount and fence the previous writer. Back up and restore the whole private directory offline, preserving ownership, modes and hard links. Keep both claims and the data intact. Test recovery before reopening traffic. To revert, stop and fence again, bring the old store up to date offline if writes occurred, then restore the previous selection. Never edit a bound claim's class, repoint a PV or let two copies accept writes.

## Activation requires approval

1. Confirm the address is free in MetalLB, DHCP and the LAN. Check the route from the actual remote Executor host and confirm the firewall blocks public access. Verify that the CNI enforces default-deny egress. For Longhorn, check CSI support for `ReadWriteOncePod` and capacity on both storage nodes. For Synology, complete the checks above. Use a disposable canary on the chosen backend to prove a second pod cannot mount the claim, a competing SQLite writer fails, same-directory hard links work and committed WAL state survives a restart and remount.
2. Build the reviewed Labs revision for Linux amd64 using its Dockerfile, for example `docker build --platform linux/amd64 -t localhost/labs:platform-1 "$LABS_CHECKOUT"`. Preload it and the exact Nginx digest from `workload.yaml` into `jitte`'s K3s image store. Verify both with `k3s crictl images --digests`. Both containers use `Never`; no registry is required at startup. Give each new platform build a fresh tag and retain the previous image for rollback.
3. With the intended cluster and change approved, prepare [the namespace](namespace.yaml) and the issuer Secret. Enable only the Labs Flux entry, updating its suspension tests in the same review. Check `kubectl -n labs get issuer,certificate,externalsecret,pvc,deploy,svc`. Confirm the intended claim is bound, `/data` is the expected ext4 mount, the pod is ready and the Service got the intended IP. Check ownership and modes before and after a remount; verify releases and app data persist. On Synology, also check the actual DSM session and detach on shutdown.
4. Before switching DNS, test the edge with the independently verified root: `curl -q --noproxy '*' --cacert "$LABS_CA" --resolve labs.stoneforge.dev:443:192.168.1.69 https://labs.stoneforge.dev/healthz` must return `ok`. Repeat against `/mcp` and an app host without credentials: expect 401. Verify disallowed sources cannot reach Labs and pod egress cannot reach a test destination on the NAS network.
5. Only after DNS approval, run `scripts/stage-labs-dns.sh` with local SOPS access. Review the encrypted AdGuard config and its rollout checksum as a separate change. The script derives both names and the address from the manifests and applies nothing. After reconciliation, check both names via AdGuard and clients on the LAN and VPN. They must resolve only to the private address. Verify unrelated records still work and that public DNS or a failed VPN cannot direct credentials to another endpoint.

## Clients and rollback

Distribute the private CA's verified root certificate independently. Trust it in the browser and the private Executor process; for Bun, set `NODE_EXTRA_CA_CERTS` to its absolute PEM path before startup. This adds trust without pinning the endpoint. Use `LABS_URL=https://labs.stoneforge.dev`. Block public DNS fallback for this subtree, bypass external proxies and keep certificate verification enabled.

External Secrets generates `labs-auth` key `token` locally once. Treat it as a full operator credential. Supply it through a secure client secret store as `LABS_TOKEN` to the CLI, as the password for browser user `labs`, or as a bearer credential for Streamable HTTP at `https://labs.stoneforge.dev/mcp`. No tokens in source, URLs or generated Executor files. Restart the runtime after rotating the token and reconnect clients.

Generate the private Executor app with `bun mcp/executor-files.ts` in the Labs checkout using just `LABS_URL`. Install on a self-hosted Executor with private reachability, then connect through its credential form. Check both apps with `list_apps`, `app_status` and `app_versions`. Verify approval before `sleep_app`, `wake_app` or `rollback_app`. Do not expose the edge to a hosted runner to make these checks pass.

Roll back an app with `labs rollback <id>`; its data stays with the ID. For a platform regression, restore the prior image reference through Flux. To withdraw Labs, revert only the two private DNS rewrites and their checksum, then reconcile zero replicas while retaining the IP and data. **Suspension alone does not stop a running workload.** Keep the namespace, issuer, credentials and PVC intact.
