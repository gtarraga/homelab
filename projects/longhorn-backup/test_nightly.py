import unittest
from datetime import UTC, datetime, timedelta

from nightly import expired, fingerprint


def recovery_set(timestamp, volumes=('books', 'config')):
    run = 'nightly-' + timestamp + 'z'
    return [{
        'metadata': {'name': f'backup-{run}-{i}'},
        'status': {'state': 'Completed', 'backupTargetName': 'default', 'volumeName': volume,
                   'backupCreatedAt': '2026-01-08T02:03:00Z', 'snapshotName': f'{run}-snap{i}',
                   'labels': {'nightly-set': run, 'nightly-members': fingerprint(volumes)}},
    } for i, volume in enumerate(volumes)]


class RetentionTest(unittest.TestCase):
    def test_keep_complete_sets_across_iso_year(self):
        start = datetime(2026, 1, 8, 2, tzinfo=UTC)
        history = [item for i in range(400)
                   for item in recovery_set(f'{start - timedelta(days=i):%Y%m%dt%H%M%S}')]
        removed = expired(history, 'nightly-20260108t020000z')
        kept = {item['metadata']['name'] for item in history} - {item['metadata']['name'] for item in removed}
        # Dec 31 and Jan 4 share an ISO week, but Dec 31 is a month end.
        dates = {f'2026010{i}' for i in range(2, 9)} | {
            '20251228', '20251221', '20251231', '20251130', '20251031', '20250930',
            '20250831', '20250731', '20250630', '20250531', '20250430', '20250331', '20250228',
        }
        self.assertEqual(kept, {f'backup-nightly-{day}t020000z-{i}' for day in dates for i in (0, 1)})

    def test_no_pruning_for_missing_or_wrong_members(self):
        old = recovery_set('20260108t010000')
        new = recovery_set('20260108t020000')
        for incomplete in ([], new[:1], [new[0], new[0]]):
            with self.assertRaises(ValueError):
                expired(old + incomplete, 'nightly-20260108t020000z')
        new[1]['status']['volumeName'] = 'other'
        with self.assertRaises(ValueError):
            expired(old + new, 'nightly-20260108t020000z')

    def test_same_day_retry_keeps_retired_partial_and_unrelated_backups(self):
        previous = recovery_set('20260630t215900')
        expired_retry = recovery_set('20260630t223000')  # July 1 in Madrid
        retired = recovery_set('20260630t230000', ('books', 'config', 'gone'))
        partial = recovery_set('20260701t000000')[:1]
        manual = [{'metadata': {'name': 'manual'}, 'status': {'labels': None}}]
        current = recovery_set('20260701t010000')
        history = previous + expired_retry + retired + partial + manual + current
        self.assertCountEqual(expired(history, 'nightly-20260701t010000z'), expired_retry)
