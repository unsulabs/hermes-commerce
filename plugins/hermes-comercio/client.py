"""Private HTTP transport. Never follows redirects, proxies or model-specified URLs."""
import http.client
import json
import os
import re
import stat
from pathlib import Path
from urllib.parse import urlencode


class CommerceError(Exception):
    def __init__(self, code, status=503):
        self.status = status
        super().__init__(code)


def connection(device=None):
    from hermes_constants import get_hermes_home
    path = Path(get_hermes_home()) / "comercio.json" if device is None else Path(device)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "r") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise CommerceError("PRIVATE_FILE_REQUIRED")
        data = json.loads(f.read(4096))
    match = re.fullmatch(r"http://127\.0\.0\.1:(\d{1,5})", data["url"])
    if not match or not re.fullmatch("[a-f0-9]{64}", data["token"]):
        raise CommerceError("INVALID_LOCAL_SERVICE")
    return http.client.HTTPConnection("127.0.0.1", int(match[1]), timeout=12), data["token"]


def client(method, path, body=None, query=None):
    return request(None, method, path, body, query)


def request(device, method, path, body=None, query=None):
    allowed = (method == "GET" and re.fullmatch(
        r"/(state|inbox|events|documents|(?:documents|operations|drafts)/[a-f0-9-]{36}|query/(?:support|onboarding|operators|registers|customers|catalog|inventory|purchases|orders|recipes|movements|transformations|reports|history))", path))
    if not allowed and not (method == "POST" and path in ("/prepare", "/revise", "/confirm", "/capture", "/resume", "/simulate", "/recognize", "/inbox/claim", "/inbox/ack")):
        raise CommerceError("INVALID_ROUTE", 400)
    try:
        conn, token = connection(device)
        if path == "/recognize":
            conn.timeout = 90
        try:
            target = "/v1/hc" + path + ("?" + urlencode(query) if query else "")
            conn.request(method, target, json.dumps(body, allow_nan=False).encode() if body is not None else None,
                         {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            response = conn.getresponse()
            data = json.loads(response.read(22 * 1024 * 1024))
            if response.status != 200:
                code = data.get("error", "")
                raise CommerceError(code if re.fullmatch("[A-Z_]+", code) else "SERVICE_ERROR",
                                    response.status if response.status >= 400 else 502)
            return data
        finally:
            conn.close()
    except (ValueError, KeyError, OSError, TypeError, http.client.HTTPException) as exc:
        raise CommerceError("SERVICE_UNAVAILABLE") from exc
