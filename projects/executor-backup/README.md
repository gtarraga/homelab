# Executor backups

This fallback CronJob is suspended and both RoleBindings are removed. [Longhorn nightly](../longhorn-backup/) covers Executor. Preserve the independent age archives. To roll back, first pause the Longhorn schedule and check for running Jobs. Verify admission and private bindings, restore both `executor-backup` RoleBindings from the previous revision and test the fallback before enabling it. Never schedule both together.

The fallback clones the online claim, reads only the clone and writes only age ciphertext to temporary storage. Only the uploader mounts the SMB credential.

Inside the share's `executor` directory, the uploader reads back the complete `.partial` file before renaming it to `executor-<UTC timestamp>-<ciphertext SHA-256>.tar.age`. After publication it keeps the newest file for each of the last **7 distinct dates, 4 ISO weeks and 12 months** with backups in Madrid time. One file may cover multiple periods. Gaps do not consume slots. It removes only its own expired filenames and matching partials older than 48 hours. Failed verification skips publication and pruning.

## Longhorn keeps one marked snapshot until the next copy

Only the first init container receives a short-lived Kubernetes token. It has no data or SMB mounts. It checks the pod-owned claim, attached healthy V1 full copy, source, [Longhorn's deterministic snapshot ID](https://github.com/longhorn/longhorn-manager/blob/v1.13.0/controller/volume_controller.go#L5457-L5462) and clone label. It requests deletion with UID and resource version preconditions before capture so even an upload failure releases the snapshot. A mismatch or unconfirmed deletion fails the Job. Never retry by deleting snapshots by age.

The Longhorn namespace Role needs `get` on volumes and `get/delete` on snapshots because names are dynamic. The admission policy restricts that service account's deletes to guarded clone snapshots of the pinned source. Verify admission is enforced before granting the RoleBinding; remove the binding before dismantling the policy. No list, bulk delete, volume write or persistent volume patch is needed. Restrict who can run pods as this account or edit the cleanup ConfigMap.

## Validate before activation

From this directory on Linux amd64:

```sh
docker build -t executor-backup:test .
docker run --rm --network none -v "$PWD/test_upload.py:/backup/test_upload.py:ro" executor-backup:test python -B -m unittest -v test_upload
python3 -B -m unittest -v test_cleanup
kubectl kustomize .
```

1. After publication approval, run **Build Executor backup image** on main. Confirm the workers can pull the resulting digest. Keep the following bindings outside public Git. Never upload the recovery identity to the cluster or NAS.
2. In `flux-system`, supply ConfigMap `executor-backup-binding` with `BACKUP_HOST` (one IPv4 address), `BACKUP_IMAGE_SHA256` (64 hex digits without the prefix), `BACKUP_SOURCE_VOLUME` (current Longhorn handle of `executor-data`) and `BACKUP_API_ENDPOINT` (K3s API endpoint IPv4 on port 6443). Update the binding if the claim is replaced. In `executor`, supply ConfigMap `executor-backup-recipient` with `public` (verified age recipient) and Secret `executor-backup-smb` with `username`, `password` (exact bytes, no trailing newline) and `share` (one share name). Use the dedicated backup account only. Restrict access to create pods or modify these bindings.
3. Run successive disposable Jobs on one mounted source with a manual control snapshot. After the Job TTL, verify the temporary claim and disk disappear and the manual snapshot survives. [Longhorn V1 retains the head parent](https://github.com/longhorn/longhorn-manager/blob/v1.13.0/controller/snapshot_controller.go#L477-L481): allow one clone snapshot with both `deletionTimestamp` and `status.markRemoved` set. Verify the previous one disappears by the next completed clone in both the snapshot API and engine. Stop on accumulation or unmarked leftovers, including from jobs that failed before cleanup. Keep the production class `Retain`. A clone cannot guarantee transaction consistency across databases.
4. Compare the NAS download with the digest from the Job's `Verified` log, independently of the filename. Authenticate the entire archive with the offline age key before extracting it in isolation. Check both keys (0600, 1000:1000), database integrity including WAL, closed setup and sign-in. Keep an independent recovery copy: this account can delete its online archives.
5. Monitor failed or missed runs independently of Job history: compare `status.lastScheduleTime` and `status.lastSuccessfulTime` after the start and runtime deadlines. Alert on missing or suspended schedules and on success older than 26 hours or absent after the first expected run. Monitoring is managed outside Git. To pause an active schedule, suspend the **CronJob** in Git; suspending Flux reconciliation alone leaves existing Jobs scheduled.
