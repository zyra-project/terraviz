# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 The Zyra Project

"""Serve the march page to devices on the LAN, and keep what they send.

Standard library only, so the device bundle runs with nothing but
Python 3: unzip it and run `python3 serve.py` in the folder.
`spike.py page --serve` uses the same server.

Two jobs:

- **Static files with single byte ranges.** Safari will not play a
  video from a server without them.
- **`POST /result`**, which each run of the march page sends when it
  finishes. A phone and a headset have no console, and over plain
  HTTP on a LAN the browser withholds the clipboard, so the page
  cannot hand its results to a person any other way. Each lands as a
  JSON file in `results/` next to this script, named by device, plan
  and time, and a one-line summary is printed here.

It listens on every interface of the machine it runs on, which is the
point; run it on a network you trust, and stop it with Ctrl+C.
"""

from __future__ import annotations

import http.server
import json
import re
import socket
import sys
from datetime import datetime
from pathlib import Path

MAX_RESULT_BYTES = 2 << 20


def safe_name(s: object, limit: int = 40) -> str:
    """A file-name fragment from page-supplied text."""
    return re.sub(r'[^A-Za-z0-9_-]+', '-', str(s or ''))[:limit].strip('-') or 'unnamed'


def summary(r: dict) -> str:
    """One line a person can read as runs arrive."""
    bits = [f"{r.get('device') or '?'}", f"{r.get('plan')}", f"{r.get('src')}"]
    for s in r.get('steps') or []:
        if s.get('intervalMedianMs') is not None:
            bits.append(f"{s['steps']} steps {s['intervalMedianMs']:.1f} ms")
    v = r.get('video')
    if v:
        bits.append(f"timesteps {v.get('steps')} dropped {v.get('dropped')} skipped {v.get('skipped')}"
                    f" bad headers {v.get('badHeader')}")
        if v.get('seekMedianMs') is not None:
            bits.append(f"seek median {v['seekMedianMs']:.0f} ms")
    if r.get('errors'):
        bits.append('ERRORS: ' + '; '.join(map(str, r['errors'])))
    return '  '.join(bits)


class Handler(http.server.SimpleHTTPRequestHandler):
    """Static files (confined to the served folder by the base class's
    path translation), single byte ranges, and `POST /result`."""

    results: Path = Path('results')

    def send_head(self):
        path = Path(self.translate_path(self.path))
        # Results are for whoever runs this, not for everyone on the LAN.
        if path == self.results or self.results in path.parents:
            self.send_error(404)
            return None
        rng = self.headers.get('Range')
        if not rng or not path.is_file():
            return super().send_head()
        m = re.match(r'bytes=(\d*)-(\d*)$', rng)
        if not m or not (m.group(1) or m.group(2)):
            return super().send_head()
        if m.group(1) and m.group(2) and int(m.group(2)) < int(m.group(1)):
            return super().send_head()  # invalid range: ignored, as RFC 9110 says
        size = path.stat().st_size
        start = int(m.group(1)) if m.group(1) else max(0, size - int(m.group(2)))
        end = int(m.group(2)) if m.group(1) and m.group(2) else size - 1
        end = min(end, size - 1)
        if start > end:
            self.send_response(416)
            self.send_header('Content-Range', f'bytes */{size}')
            self.send_header('Content-Length', '0')
            self.end_headers()
            return None
        fh = open(path, 'rb')
        fh.seek(start)
        self.send_response(206)
        self.send_header('Content-Type', self.guess_type(str(path)))
        self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Accept-Ranges', 'bytes')
        self.end_headers()
        self._remaining = end - start + 1
        return fh

    def copyfile(self, source, outputfile):
        remaining = getattr(self, '_remaining', None)
        if remaining is None:
            return super().copyfile(source, outputfile)
        while remaining > 0:
            chunk = source.read(min(1 << 20, remaining))
            if not chunk:
                break
            outputfile.write(chunk)
            remaining -= len(chunk)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def list_directory(self, path):
        self.send_error(404)
        return None

    def do_POST(self):
        if self.path.split('?')[0] != '/result':
            self.send_error(404)
            return
        try:
            n = int(self.headers.get('Content-Length') or -1)
        except ValueError:
            n = -1
        if not 0 < n <= MAX_RESULT_BYTES:
            self.send_error(413 if n > MAX_RESULT_BYTES else 411)
            return
        raw = self.rfile.read(n)
        try:
            r = json.loads(raw)
            if not isinstance(r, dict):
                raise ValueError('not an object')
        except (ValueError, RecursionError):
            self.send_error(400)
            return
        self.results.mkdir(exist_ok=True)
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
        name = '_'.join([safe_name(r.get('device')), safe_name(r.get('plan')), safe_name(r.get('src')), stamp])
        path = self.results / f'{name}.json'
        # The page's own bytes, as sent: nothing here re-serialises them.
        path.write_bytes(raw)
        # Answer before printing, so nothing about the summary can make a
        # saved run look failed to the page (which would stop a run-all).
        body = json.dumps({'saved': path.name}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        try:
            print(f'  saved {path.name}\n    {summary(r)}', flush=True)
        except Exception as e:  # a result shaped unexpectedly is still saved
            print(f'  saved {path.name} (no summary: {e})', flush=True)

    def log_message(self, fmt, *args):
        # Range requests from a playing video are many and uninteresting.
        pass


def lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('192.0.2.1', 9))  # no packet is sent; this picks the LAN interface
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return '127.0.0.1'


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # A video element drops range requests it no longer needs (a seek,
        # the page moving on to the next run); that is not a fault.
        if isinstance(sys.exc_info()[1], ConnectionError):  # reset, aborted (Windows), broken pipe
            return
        super().handle_error(request, client_address)


def serve(folder: Path, port: int = 8792) -> None:
    folder = folder.resolve()

    class Bound(Handler):
        results = folder / 'results'

        def __init__(self, *a, **k):
            super().__init__(*a, directory=str(folder), **k)

    server = Server(('0.0.0.0', port), Bound)
    print(f'\nOn each device (same network as this machine), open\n\n'
          f'  http://{lan_ip()}:{port}/\n\n'
          f'name the device and press "Run all". Results land in {folder / "results"}\n'
          f'and are summarised here as they arrive. Ctrl+C to stop.\n', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nstopped')


if __name__ == '__main__':
    serve(Path(__file__).resolve().parent, int(sys.argv[1]) if len(sys.argv) > 1 else 8792)
