"""Exercise the actual interactive installer with a scripted provider on loopback."""
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
import json
import os
import subprocess
import tempfile
import threading
import time

seen = []
requests = []


class Local(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        requests.append(self.path)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"object":"list", "data":[{"id":"alternativa"}, {"id":"ensayo-local"}]}).encode())

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        if "two words Commerce ready" in str(payload["messages"]):
            seen.append(payload["model"])
        assert token not in str(payload)
        base = {"id":"chatcmpl-lab", "model":"ensayo-local", "created":int(time.time())}
        msg = {"role":"assistant", "content":"Commerce ready"}
        self.send_response(200)
        if payload.get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta in (msg, {}):
                packet = dict(base, object="chat.completion.chunk",
                              choices=[dict(delta=delta, index=0, finish_reason=None if delta else "stop")])
                self.wfile.write(b"data: " + json.dumps(packet).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(dict(base, object="chat.completion",
                                            choices=[dict(message=msg,index=0,finish_reason="stop")])).encode())


with tempfile.TemporaryDirectory(dir="/tmp", prefix="hc-desk-") as d:
    work = Path(d)
    lab = work / "lab"
    root = lab / "hc-lab-local"
    profile = root / "home/.hermes/profiles/comercio"
    env = {k: os.environ[k] for k in ("PATH", "HC_HERMES_SRC", "HC_HERMES_PY", "HC_PG_BIN", "HC_NPM_CACHE")}
    env["HOME"] = d
    def task(action, answers="", success=True):
        p = subprocess.run(["bash","installer/lab.sh", action,lab],env=env,input=answers,text=True,
                           stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        print(p.stdout,flush=True)
        assert (p.returncode==0)==success, action
        return p.stdout
    try:
        task("setup")
        token = (root / "device.secret").read_text()
        original = (profile / "config.yaml").read_bytes()
        assert "Controls available without a chat provider" in task("panel","2\nTRIAL\n")
        assert "local_test_passed" not in task("session-check")
        with ThreadingHTTPServer(("127.0.0.1",0),Local) as server:
            threading.Thread(target=server.serve_forever,daemon=True).start()
            port=str(server.server_port)
            try:
                assert "port number" in task("escritorio","example.invalid\n",False)
                assert not requests
                assert "Canceled" in task("escritorio",port+"\n2\ncancelar\n",False)
                assert "Canceled" in task("escritorio",port+"\n2\n2\n\n",False)
                assert not seen
                out=task("escritorio",port+"\n2\n2\nTRIAL\n")
                assert "Local model replied" in out and token not in out
                assert seen==["ensayo-local"],seen
            finally:
                server.shutdown()
        assert original==(profile/"config.yaml").read_bytes()
        assert not (profile/".env").exists() or b"local-demo-only" not in (profile/".env").read_bytes()
        assert "local_test_passed" in task("session-check")
        for kind in ("launchd","systemd"):
            subprocess.run(["bash","installer/lab.sh","login-config",lab,kind],env=env,check=True)
        task("stop")
        subprocess.run(["bash","installer/guard.sh","python3","-IB","installer/login_test.py",lab],env=env,check=True)
        print("PASS · explicit choice, chat, dashboard, shutdown and unchanged profile")
    finally:
        if (root / "state.json").exists():
            task("stop")
