# Executor backups

Flux starts suspended. The CronJob runs at 03:00 Europe/Madrid, skips overlapping runs and allows one hour to start. It clones the online claim, reads only the clone and writes only age ciphertext to temporary storage. Only the uploader mounts the SMB credential. No container needs Kubernetes API access.

Inside the share's `executor` directory, the uploader reads back the complete `.partial` file before renaming it to `executor-<UTC timestamp>-<ciphertext SHA-256>.tar.age`. After publication it keeps the newest file for each of the last **7 distinct dates, 4 ISO weeks and 12 months** with backups in Madrid time. One file may cover multiple periods. Gaps do not consume slots. It removes only its own expired filenames and matching partials older than 48 hours. Failed verification skips publication and pruning.

## Validate before activation

From this directory on Linux amd64:

```sh
docker build -t executor-backup:test .
docker run --rm --network none -v "$PWD/test_upload.py:/backup/test_upload.py:ro" executor-backup:test python -B -m unittest -v test_upload
kubectl kustomize .
```

1. After publication approval, run **Build Executor backup image** on main. Confirm the workers can pull the resulting digest. Keep the following bindings outside public Git. Never upload the recovery identity to the cluster or NAS.
2. In `flux-system`, supply ConfigMap `executor-backup-binding` with `BACKUP_HOST` (one IPv4 address) and `BACKUP_IMAGE_SHA256` (64 hex digits without the prefix). In `executor`, supply ConfigMap `executor-backup-recipient` with `public` (verified age recipient) and Secret `executor-backup-smb` with `username`, `password` (exact bytes, no trailing newline) and `share` (one share name). Use the dedicated backup account only. Restrict access to create pods or modify these bindings.
3. First run the rendered Job in an isolated namespace against disposable storage and an isolated share. Confirm both volumes match in size, the source stays healthy and the image works with the separate clone class. After the 10-minute Job TTL, check the temporary claim and disk disappear **and the source snapshot count returns to baseline while the source remains mounted**. The production class must stay `Retain`. Do not enable nightly runs if snapshots accumulate. A clone captures a point in time; it cannot guarantee a consistent application transaction across databases.
4. Compare the NAS download with the digest from the Job's `Verified` log, independently of the filename. Authenticate the entire archive with the offline age key before extracting it in isolation. Check both keys (0600, 1000:1000), database integrity including WAL, closed setup and sign-in. Keep an independent recovery copy: this account can delete its online archives.
5. Arrange independent monitoring of failed Jobs and a stale CronJob `status.lastSuccessfulTime` (over 26 hours or absent after the first expected run). No notification service is provisioned here. After production approval set `spec.suspend: false` in `clusters/local/executor-backup.yaml`. To pause an active schedule, suspend the **CronJob** in Git; suspending Flux reconciliation alone leaves existing Jobs scheduled.
