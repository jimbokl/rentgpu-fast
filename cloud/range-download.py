from concurrent.futures import ThreadPoolExecutor
import os
import re
import sys
import time
from urllib.request import Request, urlopen

url, destination, expected_text = sys.argv[1:]
expected = int(expected_text)
segment_size = 192 * 1024 * 1024
segments = [(start, min(start + segment_size, expected) - 1) for start in range(0, expected, segment_size)]
fd = os.open(destination, os.O_CREAT | os.O_TRUNC | os.O_RDWR, 0o600)
os.ftruncate(fd, expected)

def download(segment):
    first, last = segment
    at = first
    for attempt in range(6):
        try:
            url_sep = "&" if "?" in url else "?"
            req = Request(
                f"{url}{url_sep}download=true&range_part={first}&attempt={attempt}",
                headers={"Range": f"bytes={at}-{last}", "Accept-Encoding": "identity"},
            )
            with urlopen(req, timeout=16) as res:
                match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", res.headers.get("Content-Range", ""))
                if res.status != 206 or not match or tuple(map(int, match.groups())) != (at, last, expected):
                    raise OSError("Unexpected HTTP range response")
                while at <= last:
                    block = res.read(min(1024 * 1024, last - at + 1))
                    if not block:
                        raise OSError("Short HTTP range response")
                    written = os.pwrite(fd, block, at)
                    if written != len(block):
                        raise OSError("Short write")
                    at += written
                return last - first + 1
        except Exception as exc:
            if at > last:
                return last - first + 1
            if attempt == 5:
                raise RuntimeError(f"Range {first}-{last} stalled at {at}: {type(exc).__name__}") from exc
            time.sleep(1 + attempt)
    raise RuntimeError("Range downloader did not finish")

try:
    with ThreadPoolExecutor(max_workers=10) as pool:
        received = sum(pool.map(download, segments))
    if received != expected:
        raise RuntimeError("Unexpected total byte count")
    os.fsync(fd)
finally:
    os.close(fd)
