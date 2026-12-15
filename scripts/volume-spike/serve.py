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
  and the run's own id (so a retried POST is saved once), and a
  one-line summary is printed here. A run also says when it starts,
  which is printed and not saved, so a run that crashes its tab shows
  as started and never finished.

It listens on every interface of the machine it runs on, which is the
point; run it on a network you trust, and stop it with Ctrl+C. It
serves only the files that were in its folder when it started, so the
results arriving there are not readable by anyone else on the network.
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


def printable(s: str) -> str:
    """Page-supplied text with control characters replaced, so nothing a
    client sends can drive the terminal."""
    return re.sub(r'[\x00-\x1f\x7f-\x9f]', '?', s)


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
    """The folder's own files, single byte ranges, and `POST /result`."""

    root: Path = Path('.')
    results: Path = Path('results')
    # The files in the folder when the server started. Anything else,
    # results/ above all, is not served: a name check rather than a path
    # comparison, which a case-insensitive disk or a symlink would defeat.
    allowed: frozenset[str] = frozenset()

    def send_head(self):
        path = Path(self.translate_path(self.path))
        if path != self.root and (path.parent != self.root or path.name not in self.allowed):
            self.send_error(404)
            return None
        rng = self.headers.get('Range')
        if not rng or not path.is_file():
            return super().send_head()
        # Bounded digits: a range nobody's file reaches is ignored, not parsed.
        m = re.match(r'bytes=(\d{0,18})-(\d{0,18})$', rng)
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
            # UTF-8 only, so every saved file reads the same way anywhere.
            r = json.loads(raw.decode('utf-8'))
            if not isinstance(r, dict):
                raise ValueError('not an object')
        except (ValueError, RecursionError):  # UnicodeDecodeError is a ValueError
            self.send_error(400)
            return
        if r.get('phase') == 'start':
            self.answer({'started': True})
            print(printable(f"  started {r.get('device') or '?'} {r.get('plan')} {r.get('src')}"), flush=True)
            return
        self.results.mkdir(exist_ok=True)
        run = safe_name(r.get('runId'), 24) if r.get('runId') else datetime.now().strftime('%Y%m%d-%H%M%S-%f')
        name = '_'.join([safe_name(r.get('device')), safe_name(r.get('plan')), safe_name(r.get('src')), run])
        path = self.results / f'{name}.json'
        repeat = path.exists()
        if not repeat:
            # The page's own bytes, as sent: nothing here re-serialises them.
            path.write_bytes(raw)
        # Answer before printing, so nothing about the summary can make a
        # saved run look failed to the page (which would stop a run-all).
        self.answer({'saved': path.name})
        if repeat:
            print(f'  {path.name} again (a retry); kept the first', flush=True)
            return
        try:
            print(f'  saved {path.name}\n    {printable(summary(r))}', flush=True)
        except Exception as e:  # a result shaped unexpectedly is still saved
            print(f'  saved {path.name} (no summary: {printable(str(e))})', flush=True)

    def answer(self, obj: dict) -> None:
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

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
        # Over HTTPS the same drop arrives as an SSL EOF, not a ConnectionError.
        import ssl
        if isinstance(sys.exc_info()[1], (ConnectionError, ssl.SSLError)):  # reset, aborted (Windows), broken pipe
            return
        super().handle_error(request, client_address)

    def finish_request(self, request, client_address):
        # Over HTTPS the handshake happens here, on the connection's own
        # thread and with a limit, not in accept() on the listening one: a
        # browser opens spare connections and leaves them silent, and one
        # silent handshake on the listening thread stalls every request.
        if hasattr(request, 'do_handshake'):
            request.settimeout(15)
            try:
                request.do_handshake()
            except (OSError, ValueError):  # a refused certificate, a timeout, a reset
                return
            request.settimeout(None)
        super().finish_request(request, client_address)


def serve(folder: Path, port: int = 8792, cert: str | None = None, key: str | None = None) -> None:
    folder = folder.resolve()

    class Bound(Handler):
        root = folder
        results = folder / 'results'
        allowed = frozenset(p.name for p in folder.iterdir() if p.is_file())

        def __init__(self, *a, **k):
            super().__init__(*a, directory=str(folder), **k)

    server = Server(('0.0.0.0', port), Bound)
    # WebXR exists only in a secure context, which plain HTTP on a LAN
    # address is not, so the VR runs need HTTPS. A self-signed pair is
    # enough: the headset warns once and lets you go on. Make one with
    #   openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=march
    #     -keyout key.pem -out cert.pem -addext subjectAltName=IP:<this machine's LAN address>
    # and keep it outside the served folder.
    scheme = 'http'
    if cert:
        import ssl
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        server.socket = ctx.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        scheme = 'https'
    print(f'\nOn each device (same network as this machine), open\n\n'
          f'  {scheme}://{lan_ip()}:{port}/\n\n'
          f'name the device and press "Run all". Results land in {folder / "results"}\n'
          f'and are summarised here as they arrive. Ctrl+C to stop.\n', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nstopped')


if __name__ == '__main__':
    import argparse
    ap = argparse.ArgumentParser(description='Serve the volume march device runs on this network.')
    ap.add_argument('port', nargs='?', type=int, default=8792)
    ap.add_argument('--cert', help='a PEM certificate, to serve HTTPS (needed for the VR runs)')
    ap.add_argument('--key', help="the certificate's PEM private key")
    a = ap.parse_args()
    if bool(a.cert) != bool(a.key):
        ap.error('--cert and --key go together')
    serve(Path(__file__).resolve().parent, a.port, a.cert, a.key)
