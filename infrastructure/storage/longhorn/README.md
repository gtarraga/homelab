# Worker checks for grouped backups

Apply host configuration one worker at a time after checking local device identities and the active network manager. Keep machine-specific identifiers outside Git. These settings persist on the hosts, separate from the privileged prerequisites DaemonSet. Do not reset networking, flush active maps or force a filesystem onto a claimed disk.

## Longhorn iSCSI disks use a single path

On workers with multipath enabled, inspect `multipath -ll`, `multipath -t`, the remembered WWIDs and `udevadm info` for a new disposable Longhorn disk. Confirm its iSCSI target, LUN, vendor and model. Leave unrelated storage alone. For the verified V1 layout, install `59-longhorn-multipath.rules` in `/etc/udev/rules.d/` before the multipath rules. Check with `udevadm verify /etc/udev/rules.d/59-longhorn-multipath.rules`.

In `/etc/multipath/conf.d/90-longhorn.conf` use:

```text
blacklist {
    property "^DM_LONGHORN_PATH$"
}
```

Preserve anchored exact `wwid` exclusions inside that block for remembered identities individually confirmed to belong exclusively to Longhorn. Never blacklist all SCSI disks or rely on a disk letter. Validate with `multipath -t`, then `udevadm control --reload-rules` and `multipathd reconfigure`. Check `multipathd` is still active. Mount multiple fresh disposable volumes concurrently and check the markers, filesystem writes and cleanup on each worker. If verification fails, restore the previous files and reload the rules and daemon configuration.

## Group snapshots need synchronized clocks

Compare `timedatectl timesync-status` and actual clock offsets against the API server. A synchronized flag alone can mask a bad DHCP time source. Longhorn rejects member timestamps earlier than the group request.

On an affected systemd-networkd interface only, find the active `.network` filename with `networkctl status`. Place `90-longhorn-time.conf` in `/etc/systemd/network/<filename>.d/`:

```ini
[Network]
NTP=ntp.ubuntu.com

[DHCPv4]
UseNTP=no
```

Use `timedatectl ntp-servers <interface> ntp.ubuntu.com` to change the live source without bouncing the link. Verify convergence over several polls and confirm an attached SnapshotGroup reaches Ready. To roll back, restore the prior drop-in and use `timedatectl revert <interface>` if there was no previous runtime override. Recheck the time source at the next normal reboot.
