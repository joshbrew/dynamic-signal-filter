"""Explicit opt-in, checksummed PhysioNet download. No data enters the npm package.
Run from this project; files stay in .cache/empirical-ppg.
"""
from pathlib import Path
import hashlib
import urllib.request
import concurrent.futures

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / '.cache' / 'empirical-ppg'
BASE = 'https://physionet.org/files/pulse-transit-time-ppg/1.1.0/'
RECORDS = ['s1_sit', 's1_walk', 's1_run', 's2_walk', 's2_run']
CACHE.mkdir(parents=True, exist_ok=True)

def download(name):
    path = CACHE / name
    if not path.exists():
        with urllib.request.urlopen(BASE + name, timeout=45) as response:
            data = response.read(16 * 1024 * 1024 + 1)
        if len(data) > 16 * 1024 * 1024:
            raise ValueError('Download budget exceeded')
        path.write_bytes(data)
    return path

checksum_file = download('SHA256SUMS.txt')
expected = {}
for line in checksum_file.read_text().splitlines():
    digest, name = line.split(maxsplit=1)
    expected[name.strip().lstrip('*').removeprefix('./')] = digest
names = ['LICENSE.txt', 'README.txt'] + [r + ext for r in RECORDS for ext in ['.hea', '.dat', '.atr']]
def verified(name):
    path = download(name)
    if name not in expected or hashlib.sha256(path.read_bytes()).hexdigest() != expected[name]:
        raise ValueError('Checksum mismatch: ' + name)
    return {'file': name, 'bytes': path.stat().st_size}
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
    for result in pool.map(verified, names):
        print(result, flush=True)
print('Verified public source files in', CACHE)
