"""Loopback HTTP transport; the upstream address lives in Hover AI's connection file."""
import argparse
import json
import os
import stat
from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


def upstream(config_path):
    metadata = os.stat(config_path, follow_symlinks=False)
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o077 or metadata.st_uid != os.getuid():
        raise ValueError('Invalid connection file permissions')
    config = json.loads(Path(config_path).read_text(encoding='utf-8'))
    if not isinstance(config, dict):
        raise ValueError('Invalid connection configuration')
    target = urlsplit(config.get('upstreamUrl', ''))
    if target.scheme not in ('http', 'https') or not target.hostname or target.username or target.password or target.fragment:
        raise ValueError('Invalid upstream address')
    return target


class GatewayRelay(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.forward() if self.path == '/v1/models' else self.send_error(404)

    def do_POST(self):
        self.forward() if self.path == '/v1/chat/completions' else self.send_error(404)

    def forward(self):
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            self.send_error(400)
            return
        if not 0 <= size <= 4 * 1024 * 1024:
            self.send_error(413)
            return
        origin = None
        sent = False
        try:
            target = upstream(self.server.config_path)
            connection = HTTPSConnection if target.scheme == 'https' else HTTPConnection
            origin = connection(target.hostname, target.port, timeout=55)
            prefix = target.path.rstrip('/')
            request_path = prefix + (self.path[3:] if prefix.endswith('/v1') else self.path)
            headers = {key: self.headers[key] for key in ('Authorization', 'Content-Type', 'Accept') if key in self.headers}
            origin.request(self.command, request_path, self.rfile.read(size) if size else None, headers)
            result = origin.getresponse()
            self.send_response(result.status)
            for key in ('Content-Type', 'Content-Encoding', 'Content-Length', 'Retry-After'):
                value = result.getheader(key)
                if value is not None:
                    self.send_header(key, value)
            self.end_headers()
            sent = True
            while chunk := result.read1(65536):
                self.wfile.write(chunk)
        except (OSError, ValueError, TypeError):
            if not sent:
                self.send_error(502, 'Gateway connection configuration or transport failed')
        finally:
            if origin is not None:
                origin.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', default=str(Path.home() / '.config/hover-ai/config.json'))
    parser.add_argument('--port', type=int, default=18765)
    args = parser.parse_args()
    server = ThreadingHTTPServer(('127.0.0.1', args.port), GatewayRelay)
    server.config_path = args.config
    print(server.server_port, flush=True)
    server.serve_forever()
