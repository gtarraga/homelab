import unittest
from unittest.mock import patch

from cleanup import cleanup


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        self.owner = dict(controller=True, kind='Pod', name='backup', uid='pod-uid')
        self.copy = dict(dataEngine='v1', cloneMode='full-copy')
        self.clone = dict(state='completed', sourceVolume='pvc-original',
                          snapshot='9c005092-80fc-54b1-9d05-9cf1911cd7e7')
        self.labels = {'longhorn.io/for-cloning-volume': 'pvc-claim'}
        self.snapshot = dict(metadata=dict(uid='snap-uid', resourceVersion='12'),
                             spec=dict(volume='pvc-original'),
                             status=dict(readyToUse=True, labels=self.labels, markRemoved=False))
        self.resources = {
            'backup-copy': dict(metadata=dict(uid='claim', ownerReferences=[self.owner]),
                                spec=dict(volumeName='pvc-claim', storageClassName='temporary',
                                          dataSource=dict(kind='PersistentVolumeClaim', name='executor-data'))),
            'pvc-original': dict(metadata=dict(uid='original-uid')),
            'pvc-claim': dict(metadata=dict(uid='copy-uid'), spec=self.copy,
                              status=dict(state='attached', robustness='healthy', cloneStatus=self.clone)),
            self.clone['snapshot']: self.snapshot,
        }

    def request(self, path, preconditions=None):
        resource = self.resources[path.rsplit('/', 1)[1]]
        if preconditions is not None:
            self.assertIs(resource, self.snapshot)
            self.assertEqual(preconditions, {'uid': 'snap-uid', 'resourceVersion': '12'})
            resource['metadata']['deletionTimestamp'] = '2026-12-30T02:00:00Z'
            resource['status']['markRemoved'] = True
        return resource

    def test_marked_head_parent_is_released(self):
        with patch('cleanup.time.sleep'):
            cleanup(self.request, 'executor', 'backup', 'pod-uid', 'pvc-original', 'temporary')
        self.assertTrue(self.snapshot['status']['markRemoved'])

    def test_mount_can_precede_replica_health(self):
        self.clone['state'] = 'copy-completed-awaiting-healthy'
        volume = self.resources['pvc-claim']['status']
        volume['robustness'] = 'degraded'

        def advance(_):
            if self.clone['state'] != 'completed':
                self.assertNotIn('deletionTimestamp', self.snapshot['metadata'])
                volume['robustness'] = 'healthy'
                self.clone['state'] = 'completed'

        with patch('cleanup.time.sleep', advance):
            cleanup(self.request, 'executor', 'backup', 'pod-uid', 'pvc-original', 'temporary')
        self.assertTrue(self.snapshot['status']['markRemoved'])

    def test_unhealthy_clone_times_out_without_deleting(self):
        self.clone['state'] = 'copy-completed-awaiting-healthy'
        with patch('cleanup.time.sleep'), self.assertRaises(TimeoutError):
            cleanup(self.request, 'executor', 'backup', 'pod-uid', 'pvc-original', 'temporary')
        self.assertNotIn('deletionTimestamp', self.snapshot['metadata'])

    def test_refuses_ambiguous_ownership_or_incomplete_copy(self):
        for obj, key, value in [
            (self.owner, 'uid', 'previous-pod'),
            (self.copy, 'cloneMode', 'linked-clone'),
            (self.clone, 'state', 'copying'),
            (self.clone, 'sourceVolume', 'pvc-other'),
            (self.clone, 'snapshot', 'manual'),
            (self.snapshot['spec'], 'volume', 'pvc-other'),
            (self.labels, 'longhorn.io/for-cloning-volume', 'pvc-other'),
        ]:
            with self.subTest(key=key), patch.dict(obj, {key: value}):
                with self.assertRaises(ValueError):
                    cleanup(self.request, 'executor', 'backup', 'pod-uid', 'pvc-original', 'temporary')
                self.assertNotIn('deletionTimestamp', self.snapshot['metadata'])
