"""One recovery set per run, using Longhorn's native snapshot and backup controllers."""

import hashlib
import json
import os
import re
import ssl
import sys
import time
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo


STAMP = 'nightly-%Y%m%dt%H%M%Sz'
MADRID = ZoneInfo('Europe/Madrid')
OWNER = 'nightly-set'
MEMBERS = 'nightly-members'


def api(path, method='GET', body=None):
    root = Path('/var/run/secrets/kubernetes.io/serviceaccount')
    url = 'https://' + os.environ['KUBERNETES_SERVICE_HOST'] + '/apis/longhorn.io/v1beta2/namespaces/longhorn-system/'
    headers = {'Authorization': 'Bearer ' + (root / 'token').read_text(), 'Content-Type': 'application/json'}
    request = Request(url + path, method=method, headers=headers, data=json.dumps(body).encode() if body else None)
    with urlopen(request, context=ssl.create_default_context(cafile=root / 'ca.crt'), timeout=30) as response:
        return json.load(response)


def fingerprint(volumes):
    return hashlib.sha256('\n'.join(sorted(volumes)).encode()).hexdigest()[:32]


def expired(backups, current):
    # Recover membership from the remote metadata, even after the group CR is gone.
    sets = defaultdict(list)
    for item in backups:
        meta, status = item['metadata'], item.get('status', {})
        run = (status.get('labels') or {}).get(OWNER, '')
        if (re.fullmatch(r'nightly-[0-9]{8}t[0-9]{6}z', run)
                and meta['name'].startswith('backup-' + run + '-')
                and status.get('snapshotName', '').startswith(run + '-')
                and status.get('backupTargetName') == 'default' and status.get('state') == 'Completed'
                and status.get('backupCreatedAt') and not status.get('error')
                and not meta.get('deletionTimestamp')):
            sets[run].append(item)
    if current not in sets or max(sets) != current:
        raise ValueError('Missing current set or clock moved backwards')

    days, weeks, months, covered = set(), set(), set(), set()
    remove = []
    for run in sorted(sets, reverse=True):
        items = sets[run]
        volumes = {item['status']['volumeName'] for item in items}
        expected = fingerprint(volumes)
        if len(items) != len(volumes) or any(item['status']['labels'].get(MEMBERS) != expected for item in items):
            if run == current:
                raise ValueError('Incomplete current set')
            continue  # Never expire partial sets or count them as recovery points.
        day = datetime.strptime(run, STAMP).replace(tzinfo=UTC).astimezone(MADRID).date()
        week, month = day.isocalendar()[:2], (day.year, day.month)
        # Also preserve the last complete set containing any retired volume.
        if not (volumes - covered or (len(days) < 7 and day not in days)
                or (len(weeks) < 4 and week not in weeks) or (len(months) < 12 and month not in months)):
            remove.extend(items)
        covered.update(volumes)
        days.add(day)
        weeks.add(week)
        months.add(month)
    return remove


def delete(request, resource, item):
    meta = item['metadata']
    path = resource + '/' + meta['name']
    request(path, 'DELETE', {'preconditions': {k: meta[k] for k in ('uid', 'resourceVersion')}})
    for _ in range(120):
        try:
            request(path)
        except HTTPError as error:
            if error.code == 404:
                return
            raise
        time.sleep(3)
    raise TimeoutError('Deletion not confirmed')


def backup(request, now):
    run = now.astimezone(UTC).strftime(STAMP)
    target = request('backuptargets/default')
    if not target['status']['available'] or not target['spec']['backupTargetURL'].startswith('s3://'):
        raise ValueError('S3 target unavailable')
    volumes = {v['metadata']['name']: v for v in request('volumes')['items']}
    if not volumes or any(v['spec'].get('backupTargetName') != 'default' or v['metadata'].get('deletionTimestamp')
                          for v in volumes.values()):
        raise ValueError('Unexpected volume inventory')
    labels = {OWNER: run, MEMBERS: fingerprint(volumes)}
    print(f'{run} requesting snapshots for {len(volumes)} volumes', flush=True)
    group = request('snapshotgroups', 'POST', {
        'apiVersion': 'longhorn.io/v1beta2', 'kind': 'SnapshotGroup',
        'metadata': {'name': run, 'labels': labels}, 'spec': {'volumes': sorted(volumes), 'deadlineSeconds': 300},
    })
    uid = group['metadata']['uid']
    for _ in range(120):
        group = request('snapshotgroups/' + run)
        if group['metadata']['uid'] != uid:
            raise ValueError('Group replaced')
        status = group.get('status', {})
        if status.get('phase') == 'Failed':
            delete(request, 'snapshotgroups', group)
            raise ValueError('Group failed')
        if status.get('phase') == 'Ready' and status.get('readyToUse'):
            break
        time.sleep(3)
    else:
        raise TimeoutError('Snapshot group not ready')
    members = group['spec']['members']
    if sorted(m['volumeName'] for m in members) != sorted(volumes):
        raise ValueError('Unexpected group membership')

    failures = 0
    for i, member in enumerate(members):
        volume, snapshot = member['volumeName'], member['snapshotName']
        name = f'backup-{run}-{i}'
        details = volumes[volume]['status'].get('kubernetesStatus', {})
        obj = request('backups', 'POST', {
            'apiVersion': 'longhorn.io/v1beta2', 'kind': 'Backup',
            'metadata': {'name': name, 'labels': {**labels, 'backup-target': 'default', 'backup-volume': volume}},
            'spec': {'snapshotName': snapshot, 'backupMode': 'incremental',
                     'labels': {**labels, 'KubernetesStatus': json.dumps(details, separators=(',', ':'))}},
        })
        for _ in range(600):
            item = request('backups/' + name)
            if item['metadata']['uid'] != obj['metadata']['uid']:
                raise ValueError('Backup replaced')
            status = item.get('status', {})
            if status.get('state') == 'Error':
                print(f'{name} failed', file=sys.stderr)
                failures += 1
                break
            if status.get('state') == 'Completed' and status.get('backupCreatedAt'):
                if (status.get('error') or status['volumeName'] != volume or status['snapshotName'] != snapshot
                        or status['backupTargetName'] != 'default'
                        or status['labels'].get(OWNER) != run or status['labels'].get(MEMBERS) != labels[MEMBERS]):
                    raise ValueError('Unexpected remote backup identity')
                print(f'{run} member {i + 1}/{len(members)} verified', flush=True)
                break
            time.sleep(3)
        else:
            raise TimeoutError('Backup not confirmed')

    # Never release snapshots on an ambiguous submission or while a backup might still be reading.
    group = request('snapshotgroups/' + run)
    if group['metadata']['uid'] != uid:
        raise ValueError('Group replaced')
    delete(request, 'snapshotgroups', group)
    if failures:
        raise ValueError('Incomplete backup set')
    history = request('backups')['items']
    for item in expired(history, run):
        delete(request, 'backups', item)
    print(f'{run} complete: {len(members)} volumes')


if __name__ == '__main__':
    try:
        backup(api, datetime.now(UTC))
    except HTTPError as error:
        sys.exit(f'Longhorn API returned {error.code}')
    except Exception as error:
        sys.exit(f'Backup set failed: {type(error).__name__}')
