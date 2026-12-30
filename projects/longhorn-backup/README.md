# One nightly Longhorn recovery set

The CronJob inventories Longhorn volumes at run time, including detached volumes. New Longhorn volumes join on the next run without application labels. Shared claims count once. Local-path, iSCSI, cluster state and Kubernetes Secrets are outside this backup.

Longhorn 1.13 limits one [SnapshotGroup](https://github.com/longhorn/longhorn-manager/blob/v1.13.0/datastore/longhorn.go#L6482-L6554) to 64 members. It can temporarily attach detached volumes. An unavailable default S3 target, a different target on any volume, an unsupported volume or a failed group fails the run. Group members must be ready within five minutes. Snapshots are crash recovery points, not one atomic transaction across applications.

The job requests incremental backups serially and checks Longhorn's remote metadata for every member before pruning. The `nightly-set` label identifies the run in UTC. `nightly-members` is the first 32 hex characters of SHA-256 of the sorted volume names joined with newlines (no trailing newline). A matching fingerprint requires all members. Keep the newest complete set in each of 7 dates, 4 ISO weeks and 12 months in Madrid time, plus the last complete set containing each retired volume. Never delete individual S3 objects: native backups share blocks.

The nightly job runs at 03:00 Europe/Madrid. Longhorn may write full manifests while deduplicating unchanged blocks. Check newly uploaded bytes rather than assuming every manifest is incremental. One parent snapshot per volume can remain pending deletion until the next run. On a detached disk the engine can defer marking it until the next attachment. Investigate previous sets that survive another completed run.

## Deployment and recovery

1. Keep the S3 endpoint, private CA and dedicated bucket credentials outside Git. Configure the Longhorn `default` backup target privately. Use verified HTTPS and encrypted storage. These native backups do not have a separate age encryption layer. Protect the NAS recovery keys and keep independent recovery material off the NAS.
2. Verify a disposable native backup and restore before switching targets. Install and verify the admission policy and binding before granting the RoleBinding. Remove the RoleBinding before removing either safeguard. The job needs no access to Secrets, application pods, individual snapshots or volume writes.
3. Run `kubectl -n longhorn-system create job --from=cronjob/longhorn-nightly longhorn-check-$(date +%s)` only with approval and no other backup in progress. Manual Jobs bypass the concurrency policy. Check the Job logs and `kubectl -n longhorn-system get backups.longhorn.io -l nightly-set=<run>` against the volume inventory. A completed Job verifies remote metadata, not restore integrity.
4. Monitor failed Jobs, missing or suspended schedules and missed successes independently. A run has one hour to start and two hours to finish. On timeout or uncertain submission, inspect the corresponding group and backups. The job leaves ambiguous groups and incomplete sets for review. Confirm no in-flight readers before releasing the exact group. Never remove unrelated snapshots or override deletion guards.
5. To restore, connect Longhorn to the same bucket and prefix. Inspect backup status labels (including `KubernetesStatus` for claim mapping), verify the set fingerprint, and restore the desired member backups to **new** volumes in isolation. Use the same set for shared data. Verify contents and application integrity before changing any live claim. Pause scheduling with `spec.suspend: true` on the CronJob; suspending Flux alone does not stop an existing schedule.

Local checks from this directory: `python3 -B -m unittest -v test_nightly` and `kubectl kustomize . | kubeconform -strict -summary`.
