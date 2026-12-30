"""Opt-in OpenCode Go relay. Only this process has the provider credential."""
from http.client import HTTPSConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import threading
import uuid

MODEL = "deepseek-v4.1-flash"
HOST = "opencode.ai"
LIMIT = 24
TOOLS = {"comercio_"+name for name in "resumen guia existencias informe pendientes proponer recibo simular".split()}
# The native composer injects host actions in addition to the profile toolsets.
# Drop their schemas locally. Never forward calls to these actions or their history.
DESKTOP = set("annotate_preview close_terminal desktop_preview desktop_project drive_preview focus_pane gui_tour manage_catalog read_terminal read_window_below set_theme show_tip".split())


def credential(home):
    name = os.getenv("HC_GO_PROFILE", "")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{0,64}", name):
        raise ValueError
    roots = [home/"profiles"/name] if name else [home, *sorted((home/"profiles").glob("*"))]
    keys = set()
    for root in roots:
        path = root/".env"
        if not path.is_file() or path.is_symlink() or root.is_symlink() or not path.resolve().is_relative_to(home.resolve()):
            continue
        info = path.stat()
        if info.st_uid != os.getuid() or info.st_mode & 0o022 or not stat.S_ISREG(info.st_mode) or info.st_size > 1048576:
            continue
        for line in path.read_text().splitlines():
            match = re.fullmatch(r"""\s*(?:export\s+)?OPENCODE_GO_API_KEY\s*=\s*(["']?)([A-Za-z0-9_./+=:-]{10,512})\1\s*(?:#.*)?""", line)
            if match:
                keys.add(match[2])
    if len(keys) != 1:
        raise ValueError
    return keys.pop()


def usage(raw):
    try:
        info = json.loads(raw)["usage"]
        counts = info["prompt_tokens"], info["completion_tokens"]
        if all(type(n) is int and 0 <= n < 10**8 for n in counts):
            return counts
    except (ValueError,TypeError,KeyError,RecursionError):
        pass


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def do_POST(self):
        srv = self.server
        if self.path != "/v1/chat/completions" or not secrets.compare_digest(
                self.headers.get("Authorization","").encode(), ("Bearer "+srv.nonce).encode()):
            return self.send_error(403)
        try:
            size = int(self.headers.get("Content-Length","0"))
            if not 0 < size <= 131072 or self.headers.get("Transfer-Encoding"):
                raise ValueError
            raw = self.rfile.read(size)
            if srv.key.encode() in raw or re.search(rb"\b[a-fA-F0-9]{64}\b",raw):
                raise ValueError
            req = json.loads(raw)
            if not isinstance(req,dict) or req.get("model") != srv.model or not isinstance(req.get("messages"),list):
                raise ValueError
            if any(not isinstance(m,dict) or (m.get("content") is not None and not isinstance(m["content"],str))
                   or set(m)-{"role","content","name","tool_calls","tool_call_id","reasoning_content","reasoning"}
                   or any(call["function"]["name"] not in TOOLS for call in m.get("tool_calls",[]))
                   or m.get("role") not in ("user","assistant","system","tool","developer") for m in req["messages"]):
                raise ValueError
            if any(t.get("type") != "function" or t["function"]["name"] not in TOOLS | DESKTOP
                   for t in req.get("tools",[])):
                raise ValueError
            data = {k:req[k] for k in ("messages","stream") if k in req}
            if data.get("stream"):
                data["stream_options"] = {"include_usage": True}
            tools = [t for t in req.get("tools",[]) if t["function"]["name"] in TOOLS]
            if tools:
                data["tools"] = tools
            data.update(model=srv.model,max_tokens=2048)
        except (TypeError,ValueError,KeyError,AttributeError,RecursionError):
            return self.send_error(400)
        with srv.lock:
            if srv.count >= srv.limit:
                return self.send_error(429)
            srv.count += 1
        if srv.completion is not None:
            return srv.completion(self, data)
        conn = HTTPSConnection(HOST,timeout=90)
        sent = False
        try:
            conn.request("POST","/zen/go/v1/chat/completions",json.dumps(data).encode(),
                         {"Content-Type":"application/json","Authorization":"Bearer "+srv.key,
                          "x-opencode-session":srv.session})
            response = conn.getresponse()
            if response.status != 200:
                print("OpenCode Go rejected the request", response.status, file=sys.stderr)
                return self.send_error(response.status if 400 <= response.status < 600 else 502)
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream" if data.get("stream") else "application/json")
            self.send_header("Cache-Control","no-store")
            self.end_headers()
            sent = True
            pending, counts = b"", None
            while chunk := response.read1(8192):
                self.wfile.write(chunk)
                if pending is None:
                    continue
                pending += chunk
                if data.get("stream"):
                    while b"\n" in pending:
                        line,pending=pending.split(b"\n",1)
                        if line.startswith(b"data:") and b'"usage"' in line:
                            counts = usage(line[5:]) or counts
                if len(pending)>262144:
                    pending=None
            if pending and not data.get("stream"):
                counts=usage(pending)
            if counts:
                with srv.lock:
                    srv.measured += 1
                    srv.input_tokens += counts[0]
                    srv.output_tokens += counts[1]
        except (OSError,HTTPException):
            if not sent:
                self.send_error(502)
        finally:
            conn.close()


def relay(key,limit=LIMIT,*,completion=None):
    if type(limit) is not int or not 1<=limit<=LIMIT:
        raise ValueError("Limit out of range")
    server = ThreadingHTTPServer(("127.0.0.1",0),Relay)
    server.key, server.nonce = key, secrets.token_hex(32)
    server.model = MODEL if completion is None else "gpt-6-sol"
    server.completion = completion
    server.session = str(uuid.uuid4())
    server.limit=limit
    server.input_tokens=server.output_tokens=server.measured=0
    server.lock, server.count = threading.Lock(), 0
    threading.Thread(target=server.serve_forever,daemon=True).start()
    return server


def main():
    if len(sys.argv)!=3 or sys.argv[1] not in ("chat-go","escritorio-go","panel-web-go"):
        raise SystemExit("Choose chat-go, panel-web-go or escritorio-go and provide the trial path.")
    print("OpenCode Go · DeepSeek V4.1 Flash. Text, instructions and tool results will be sent to the provider.")
    desktop = os.environ.get("HC_DESKTOP") == "1"
    if desktop:
        if sys.argv[1] == "escritorio-go" or not sys.stdin.isatty() or not sys.stdout.isatty():
            raise SystemExit("Use a private owner terminal.")
        print("Results sent to OpenCode Go may include sales, prices, inventory and customer information.")
        print("If you do not approve sharing business data, use the dashboard without AI.")
        if input("Owner only. Type SHARE DATA to approve this session. ").strip() != "SHARE DATA":
            raise SystemExit("Canceled.")
    else:
        print("Use fictional data.")
    print("Up to 24 requests per session, including retries. Check your quota and overage charges.")
    print("Type GO or a lower limit such as GO 6 to authorize this session. ",end="",flush=True)
    with os.fdopen(sys.stdin.fileno(),"rb",buffering=0,closefd=False) as stream:
        accepted = re.fullmatch(rb"GO(?: ([1-9]|1[0-9]|2[0-4]))?\r?\n",stream.readline(10))
    if accepted is None:
        raise SystemExit("Canceled.")
    try:
        key = credential(Path.home()/".hermes")
    except (ValueError,OSError):
        raise SystemExit("Could not identify a single readable OpenCode Go key. Set HC_GO_PROFILE to your profile.")
    with relay(key,int(accepted[1] or LIMIT)) as srv:
        try:
            env = {k:os.environ[k] for k in ("PATH","HC_HERMES_PY","HC_HERMES_SRC","HC_PG_BIN")}
            env.update(HC_LOOPBACK_GUARD="1", HC_FLASH_PORT=str(srv.server_port),HC_FLASH_NONCE=srv.nonce,
                       HC_DESKTOP="1" if desktop else "0")
            raise SystemExit(subprocess.call(["bash","guard.sh","python3","-IB","lab.py",*sys.argv[1:]],env=env))
        finally:
            srv.shutdown()
            print("Requests sent to OpenCode Go",srv.count)
            if srv.count:
                print(f"Usage reported for {srv.measured} of {srv.count} requests.")
                if srv.measured:
                    print(f"Input tokens {srv.input_tokens} · Output tokens {srv.output_tokens}")


if __name__ == "__main__":
    main()
