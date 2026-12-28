# Two-worker recovery drill

**Keep Labs suspended.** A surviving worker must take over without an operator, but only after the old worker cannot write or reconnect. If that cannot be proved, keep the replacement off the disk and alert. The NAS remains a single point of failure.

The [workload](../workload.yaml) tolerates lost heartbeats indefinitely. Every new pod carries a [scheduling gate](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-scheduling-readiness/) so even a replacement created by mistake waits **before** CSI can mount ext4. An init container would run too late. There is no gate releaser, privileged controller or power credential in this change.

`Recreate`, `ReadWriteOncePod`, a missing pod, a lost lease and a SQLite lock cannot exclude a disconnected host. [Synology CSI v1.4.1](https://github.com/SynologyOpenSource/synology-csi/blob/v1.4.1/pkg/driver/controllerserver.go#L291-L297) does not fence the old initiator. Never enable concurrent Linux writers in [SAN Manager](https://kb.synology.com/en-global/DSM/help/ScsiTarget/host?version=7).

## What runs locally

From the homelab root with Bun 1.4, OpenSSL 3, `jq`, Mike Farah `yq` v4 and [ClusterLabs `fence_redfish` 4.17.0](https://github.com/ClusterLabs/fence-agents/tree/v4.17.0) on `PATH`:

```sh
KUBECONFIG=/dev/null bun --no-env-file test scripts/labs-recovery.test.ts
```

The [drill](../../../scripts/labs-recovery.test.ts) runs the real fence agent against a temporary loopback HTTPS server. A child process commits SQLite WAL writes after losing its control connection, even when the simulated controller reports `Off`. Removing a directory link blocks new opens without stopping an existing writer. Killing that writer alone still permits a new read/write open. The second path opens only after confirmed termination, denial of new opens and fresh power readback. It must recover every acknowledged marker and pass `integrity_check`.

This models two access paths to a temporary local directory. It does **not** power off a host, enforce a SAN rule, run a Kubernetes controller or exercise a real iSCSI session. The [configuration checks](../README.md#check-without-a-cluster) separately render the pod, disk and private IP.

<details>
<summary>Run without a packaged agent (Python 3, uv, curl and shasum)</summary>

```sh
(
  set -eu
  d=$(mktemp -d)
  trap 'rm -rf "$d"' EXIT
  src=https://raw.githubusercontent.com/ClusterLabs/fence-agents/d30fb54bb7dce92af8c67ca01b3e410552c4183b
  curl -qfsSL "$src/agents/redfish/fence_redfish.py" -o "$d/redfish.py"
  curl -qfsSL "$src/lib/fencing.py.py" -o "$d/fencing.py"
  echo "4f9bcab677883c63da64b6925f05bee6757d81c65c0f1e5dbdb9c1788aa9785f  $d/redfish.py" | shasum -a 256 -c -
  echo "fcf9bdd358dc2077ead8a943c038747881f6cb757bd94a707ef71ed0e2ba72db  $d/fencing.py" | shasum -a 256 -c -
  uv venv --python "$(command -v python3)" "$d/venv"
  uv pip install --python "$d/venv/bin/python" --only-binary=:all: pycurl==7.49.1 requests==2.34.2 pexpect==4.9.0
  sed "1s|@PYTHON@|$d/venv/bin/python|" "$d/redfish.py" > "$d/fence_redfish"
  chmod 700 "$d/fence_redfish"
  PATH="$d:$PATH" KUBECONFIG=/dev/null bun --no-env-file test scripts/labs-recovery.test.ts
)
```

</details>

## What must exist before a real test

First identify an independent, authenticated power controller for each worker that can **hold it off**, even after power returns. Verify the hardware-to-node mapping and a supported way to deny a single initiator access to the LUN, observe all sessions and keep reconnects blocked across reboots. No such controls have been verified here. Do not grant DSM or power access to Labs.

[The paused fixture](canary.yaml) pairs Medik8s [Node Health Check](https://github.com/medik8s/node-healthcheck-operator/tree/v5.8.0) with [Fence Agents Remediation](https://github.com/medik8s/fence-agents-remediation/tree/v5.8.0). Only two named, labelled test workers qualify. With one healthy peer, five minutes of `Ready=False` or `Unknown` can trigger an **off** request, never permission to mount. `healthyDelay: -1s` keeps the failed machine out of service; the surviving worker must not wait for its repair. The fixture stays outside Flux and lacks credentials. Do not unpause it on a shared cluster. [Out-of-service cleanup](https://kubernetes.io/docs/concepts/cluster-administration/node-shutdown/#non-graceful-node-shutdown) can delete pods and detach volumes and is safe only after actual shutdown. Agent success alone is insufficient.

An approved controller outside both workers would need to automate these steps:

1. Serialize grants per LUN at the authority that enforces access. Reject stale or replayed changes, even after a controller restart. Match the LUN UUID, target, node UIDs, power endpoints and unique initiators. On first start prove the disk has no prior owner or sessions. On clean shutdown verify unmount, logout and revocation.
2. On ambiguous loss, cut and verify power independently. Persist denial of the old initiator on every storage path. Confirm zero old sessions and outstanding writes, and verify reconnect denial. A timeout, a power command acknowledgement, a single `Off` reply or an empty session list cannot substitute for the whole check. Never force-delete a pod to obtain a grant.
3. Grant access to the surviving worker alone. Read back the new exclusive mapping and recheck the old denial. In one conditional update to the **specific pending pod**, check UID and resource version, narrow its node selector to that worker and remove `labs.stoneforge.dev/writer-excluded`. Never remove the gate from the Deployment. On conflicts or lost replies, reread authoritative state before proceeding. Prevent direct binding and other pods from bypassing the checks.

## Acceptance on disposable hardware only

Obtain separate approval first. Use an isolated control plane, workers `canary-a` and `canary-b` with no unrelated workloads, separate management paths, and a **new disposable** 100 GiB Synology LUN, target and identities. Use a private test IP, local test CA and synthetic data. Exclude live DNS, public ACME, production credentials, existing claims and Longhorn. Verify NodeRestriction protects both worker labels, both nodes have the same images, and the [NAS prerequisites](../README.md#live-nas-checks-before-activation) hold. Keep credential values out of records.

Start on A. Prove the standby cannot log in, a second pod cannot mount, a competing SQLite writer fails and hard links and durable flushes work. Record two app states, release digests, a Files digest and an external sequence of acknowledged commits. Observe power, target permissions and sessions, pod UID/gate, mounts, EndpointSlices and the private IP from outside both workers.

| Inject on the disposable pair | Required observation |
| --- | --- |
| Isolate A from the API while leaving storage reachable | A can still commit. B has no login, mount or ready endpoint until independently verified exclusion. |
| Lose power readback, return stale `Off`, leave a session open, or allow reconnect | Each fault independently blocks takeover. The controller alerts and retries verification; no timer or fallback releases B. |
| Lose both workers, the NAS or the grant authority | No new grant. Restarting the controller or replaying an old success cannot change that. |
| Restore proof after a partition, then repeat with abrupt worker loss | With no manual intervention, confirm exclusion before B's first login, then exactly one mount, ready endpoint and LAN announcer. No DNS change. |
| Bring A back in quarantine while B writes | The target rejects A's old credentials and automatic reconnects. No stale mount, writer or advertisement returns. |

Check WAL recovery, `integrity_check` offline, ownership, modes, both apps, Files bytes, TLS and authenticated MCP through the same private address. Verify a backup restore offline. Repeat in reverse on a reset test pair. Preserve a timestamped sequence proving no overlapping access. Any gap in the evidence blocks activation. Keep the failed host isolated until separately cleared for reuse.
