"""A path-style object server standing in for the evidence bucket, locally.

Local development sets EVIDENCE_BUCKET_NAME empty, so the API stores no
artifacts and reports say the run captured none — true, and better than
pointers to objects nobody has. That is right for development and it leaves the
whole capture -> persist -> retrieve path unexercised outside unit tests, which
is what ADR 0042 measurement 12 and #275 needed to close.

Point the API at this and the deployed path runs end to end:

    python3 scripts/local-evidence-store.py 21590
    EVIDENCE_BUCKET_NAME=evidence EVIDENCE_ENDPOINT=http://127.0.0.1:21590 ...

Development only. Everything is in memory, nothing is authenticated, and there
is no durability of any kind.

Why this rather than MinIO: artifacts.S3Store always sends
`x-amz-server-side-encryption: aws:kms`, because the evidence bucket's policy
(infra/terraform/modules/data/s3.tf) carries a DenyUnencryptedObjectUploads
statement conditioned on it. MinIO refuses SSE-KMS without a KES instance
behind it, so it cannot accept the request the deployed store actually makes.

Mirrors backend/internal/artifacts/s3_store_test.go's `fakeS3`, including that
enforcement: a PUT without the header is refused here exactly as the bucket
policy refuses it, so this cannot accept a request production would reject.

GET /{bucket}/__log__ returns the transcript of every operation, which is how a
caller checks what was actually stored rather than what it believes it sent.
SHIM_CORRUPT_ONE_BYTE=1 flips a byte on every read — the negative control, for
proving a digest check can fail before trusting that it passed.
"""
import http.server, json, os, sys

OBJECTS = {}
LOG = []

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):  # quiet; the transcript is LOG
        pass

    def _key(self):
        # Path-style: /{bucket}/{key...}. The query string is dropped: the AWS
        # SDK appends ?x-id=PutObject / ?x-id=GetObject, so keeping it stored
        # every object under a key no read could ever name.
        path = self.path.split('?', 1)[0]
        parts = path.lstrip('/').split('/', 1)
        return (parts[0], parts[1]) if len(parts) == 2 else (parts[0], '')

    def do_PUT(self):
        bucket, key = self._key()
        n = int(self.headers.get('content-length', 0))
        body = self.rfile.read(n)
        sse = self.headers.get('x-amz-server-side-encryption', '')
        if sse != 'aws:kms':
            LOG.append({'op': 'PUT', 'key': key, 'refused': 'no aws:kms', 'sse': sse})
            self.send_response(403)
            self.end_headers()
            self.wfile.write(b'<Error><Code>AccessDenied</Code></Error>')
            return
        OBJECTS[key] = (body, self.headers.get('content-type', ''))
        LOG.append({'op': 'PUT', 'key': key, 'bytes': len(body), 'sse': sse,
                    'content_type': self.headers.get('content-type', '')})
        self.send_response(200)
        self.send_header('ETag', '"shim"')
        self.end_headers()

    def do_GET(self):
        bucket, key = self._key()
        if key == '__log__':
            payload = json.dumps(LOG).encode()
            self.send_response(200)
            self.send_header('content-type', 'application/json')
            self.send_header('content-length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if key not in OBJECTS:
            LOG.append({'op': 'GET', 'key': key, 'status': 404})
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b'<Error><Code>NoSuchKey</Code></Error>')
            return
        body, ct = OBJECTS[key]
        if os.environ.get('SHIM_CORRUPT_ONE_BYTE') and len(body) > 16:
            body = body[:8] + bytes([body[8] ^ 0xFF]) + body[9:]
        LOG.append({'op': 'GET', 'key': key, 'bytes': len(body), 'status': 200})
        self.send_response(200)
        self.send_header('content-type', ct or 'application/octet-stream')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_HEAD = do_GET

if __name__ == '__main__':
    port = int(sys.argv[1])
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'[s3shim] listening on 127.0.0.1:{port}', flush=True)
    srv.serve_forever()
