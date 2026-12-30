"""Release only the Longhorn snapshot for this pod's completed full copy."""

import json
import os
import ssl
import sys
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


LONGHORN = '/apis/longhorn.io/v1beta2/namespaces/longhorn-system'
CLONE_LABEL = 'longhorn.io/for-cloning-volume'
# Longhorn manager v1.13 util.DeterministicUUIDNamespace (not a cluster ID).
CLONE_NAMESPACE = uuid.UUID('08958d54-65cd-4d87-8627-9831a1eab170')


class CleanupError(ValueError):
    """Only fixed, non-sensitive messages may be logged."""


def cleanup(request, namespace, pod, pod_uid, source, storage_class):
    claim = request(f'/api/v1/namespaces/{namespace}/persistentvolumeclaims/{pod}-copy')
    spec = claim['spec']
    clone = spec['volumeName']
    if not (any(ref.get('controller') and ref['kind'] == 'Pod' and ref['name'] == pod
                and ref['uid'] == pod_uid for ref in claim['metadata']['ownerReferences'])
            and spec['storageClassName'] == storage_class
            and spec['dataSource']['kind'] == 'PersistentVolumeClaim'
            and spec['dataSource']['name'] == 'executor-data'
            and clone == 'pvc-' + claim['metadata']['uid'] and clone != source):
        raise CleanupError('Unexpected ephemeral claim')

    original = request(f'{LONGHORN}/volumes/{source}')
    copy = request(f'{LONGHORN}/volumes/{clone}')
    clone_uid = copy['metadata']['uid']
    snapshot = str(uuid.uuid5(CLONE_NAMESPACE, original['metadata']['uid'] + clone_uid))
    # CSI can mount a full copy before Longhorn finishes rebuilding its second replica.
    for attempt in range(90):
        if attempt:
            time.sleep(2)
            copy = request(f'{LONGHORN}/volumes/{clone}')
        status = copy['status']['cloneStatus']
        if not (copy['metadata']['uid'] == clone_uid and not copy['metadata'].get('deletionTimestamp')
                and copy['spec']['dataEngine'] == 'v1' and copy['spec']['cloneMode'] == 'full-copy'
                and status['sourceVolume'] == source and status['snapshot'] == snapshot):
            raise CleanupError('Unconfirmed full copy identity')
        if status['state'] not in ('copy-completed-awaiting-healthy', 'completed'):
            raise CleanupError('Full copy did not finish')
        if (status['state'] == 'completed' and copy['status']['robustness'] == 'healthy'
                and copy['status']['state'] == 'attached'):
            break
        if not attempt:
            print('Waiting for healthy attached clone', flush=True)
    else:
        raise TimeoutError('Full copy did not become healthy')

    path = f'{LONGHORN}/snapshots/{snapshot}'
    item = request(path)
    meta = item['metadata']
    if not (item['spec']['volume'] == source and item['status']['labels'].get(CLONE_LABEL) == clone
            and item['status']['readyToUse'] and not meta.get('deletionTimestamp')):
        raise CleanupError('Unconfirmed snapshot ownership')
    request(path, {'uid': meta['uid'], 'resourceVersion': meta['resourceVersion']})

    # V1 cannot purge the parent of volume-head until the next snapshot.
    for _ in range(60):
        time.sleep(2)
        try:
            current = request(path)
        except HTTPError as error:
            if error.code == 404:
                return
            raise
        if current['metadata']['uid'] != meta['uid']:
            raise CleanupError('Snapshot replaced')
        if current['metadata'].get('deletionTimestamp') and current['status']['markRemoved']:
            return
    raise TimeoutError('Snapshot not marked removed')


def main():
    api = 'https://' + os.environ['KUBERNETES_SERVICE_HOST'] + ':443'
    context = ssl.create_default_context(cafile='/api/ca.crt')
    headers = {'Authorization': 'Bearer ' + Path('/api/token').read_text(), 'Content-Type': 'application/json'}

    def request(path, preconditions=None):
        req = Request(api + path, headers=headers)
        if preconditions:
            req.method = 'DELETE'
            req.data = json.dumps({'preconditions': preconditions}).encode()
        with urlopen(req, context=context, timeout=10) as response:
            return json.load(response)

    cleanup(request, os.environ['POD_NAMESPACE'], os.environ['POD_NAME'], os.environ['POD_UID'],
            os.environ['SOURCE_VOLUME'], os.environ['CLONE_CLASS'])
    print('Clone snapshot removed or marked for purge')


if __name__ == '__main__':
    try:
        main()
    except HTTPError as error:
        sys.exit(f'Cleanup API returned {error.code}')
    except CleanupError as error:
        sys.exit(f'Cleanup failed: {error}')
    except TimeoutError:
        sys.exit('Cleanup timed out waiting for Longhorn or the API')
    except Exception as error:
        sys.exit(f'Cleanup failed: {type(error).__name__}')
