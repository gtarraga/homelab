import hashlib
import ipaddress
import logging
import os
import re
import resource
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import smbclient as smb
from smbprotocol.connection import Ciphers


MADRID = ZoneInfo('Europe/Madrid')
CHUNK = 256 * 1024
STAMP = '%Y%m%dT%H%M%SZ'
ARCHIVE = re.compile(r'executor-(\d{8}T\d{6}Z)-[0-9a-f]{64}\.tar\.age(\.partial)?', re.ASCII)


def expired(names, now):
    # Only count completed backups. A single file can cover all three periods.
    days, weeks, months = set(), set(), set()
    remove = []
    for name in sorted(names, reverse=True):
        match = ARCHIVE.fullmatch(name)
        if not match:
            continue
        stamp = datetime.strptime(match[1], STAMP).replace(tzinfo=UTC)
        if stamp > now:
            raise ValueError('Clock moved backwards')
        if match[2]:
            if now - stamp > timedelta(days=2):
                remove.append(name)
            continue
        day = stamp.astimezone(MADRID).date()
        week = day.isocalendar()[:2]
        month = (day.year, day.month)
        if not ((len(days) < 7 and day not in days)
                or (len(weeks) < 4 and week not in weeks)
                or (len(months) < 12 and month not in months)):
            remove.append(name)
        days.add(day)
        weeks.add(week)
        months.add(month)
    return remove


def publish(root, archive, now):
    digest = hashlib.sha256()
    with archive.open('rb') as source:
        if not source.peek(32).startswith(b'age-encryption.org/v1\n') or archive.stat().st_size <= 1024:
            raise ValueError('Invalid ciphertext')
        while chunk := source.read(CHUNK):
            digest.update(chunk)
        name = f'executor-{now:{STAMP}}-{digest.hexdigest()}.tar.age'
        final = root + '\\' + name
        partial = final + '.partial'
        source.seek(0)
        with smb.open_file(partial, 'xb', encrypt=True, buffering=CHUNK) as remote:
            while chunk := source.read(CHUNK):
                if remote.write(chunk) != len(chunk):
                    raise IOError('Short write')
        source.seek(0)
        with smb.open_file(partial, 'rb', encrypt=True, buffering=CHUNK) as remote:
            while chunk := source.read(CHUNK):
                if remote.read(len(chunk)) != chunk:
                    raise IOError('Readback mismatch')
            if remote.read(1):
                raise IOError('Trailing data')

    smb.rename(partial, final, encrypt=True)
    print('Verified', name, flush=True)
    names = smb.listdir(root, encrypt=True)
    if name not in names:
        raise IOError('Published archive missing')
    for old in expired(names, now):
        smb.remove(root + '\\' + old, encrypt=True)


def main():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    logging.disable(logging.CRITICAL)
    host = str(ipaddress.IPv4Address(os.environ['SMB_HOST']))
    auth = Path('/auth')
    share = (auth / 'share').read_text().strip()
    if not share or share in {'.', '..'} or '/' in share or '\\' in share:
        raise ValueError('Invalid share')
    smb.ClientConfig(skip_dfs=True)
    session = smb.register_session(
        host, username=(auth / 'username').read_text().strip(),
        password=(auth / 'password').read_bytes().decode(),
        encrypt=True, connection_timeout=10, auth_protocol='ntlm',
    )
    if (not session.encrypt_data or session.connection.dialect != 0x0311
            or session.connection.cipher_id != Ciphers.AES_128_GCM):
        raise RuntimeError('Unexpected SMB encryption')
    root = rf'\\{host}\{share}\executor'
    smb.makedirs(root, exist_ok=True, encrypt=True)
    publish(root, Path('/output/archive.age'), datetime.now(UTC))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # SMB exception messages may contain private paths or identities.
        sys.exit(f'Backup failed: {type(error).__name__}')
    finally:
        smb.reset_connection_cache()
