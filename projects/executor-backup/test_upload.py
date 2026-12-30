import unittest
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from upload import expired, publish


def archive(stamp):
    return f'executor-{stamp}Z-{"a" * 64}.tar.age'


class BackupTest(unittest.TestCase):
    def test_calendar_retention_across_iso_year(self):
        now = datetime(2026, 1, 8, 2, tzinfo=UTC)
        names = {archive(f'{now - timedelta(days=i):%Y%m%dT%H%M%S}') for i in range(400)}
        # Jan 4 and Dec 31 are both ISO week 1. Dec 31 is also a month end.
        kept = {f'2026010{i}' for i in range(2, 9)} | {
            '20251228', '20251221',
            '20251231', '20251130', '20251031', '20250930', '20250831',
            '20250731', '20250630', '20250531', '20250430', '20250331', '20250228',
        }
        self.assertEqual(names - set(expired(names, now)), {archive(d + 'T020000') for d in kept})

    def test_madrid_midnight_gaps_and_partial_uploads(self):
        now = datetime(2026, 7, 1, 1, tzinfo=UTC)
        stale = archive('20260620T010000') + '.partial'
        retry = archive('20260630T223000')  # July 1 in Madrid
        names = [retry, archive('20260701T010000'), archive('20260630T215900'),
                 archive('20240101T000000'), 'manual.tar.age', stale,
                 archive('20260630T210000') + '.partial']
        self.assertCountEqual(expired(names, now), [retry, stale])
        with self.assertRaises(ValueError):
            expired(names + [archive('20260702T010000')], now)

    def test_bad_readback_never_publishes_or_prunes(self):
        with TemporaryDirectory() as tmp, patch('upload.smb') as smb:
            path = Path(tmp) / 'archive.age'
            data = b'age-encryption.org/v1\n' + bytes(300000)
            path.write_bytes(data)
            for bad in [data[:-1], data + b'x', data[:-1] + b'x']:
                smb.open_file.side_effect = [BytesIO(), BytesIO(bad)]
                with self.assertRaises(IOError):
                    publish('test', path, datetime.now(UTC))
                smb.rename.assert_not_called()
                smb.remove.assert_not_called()
