"""Use Hermes' subscription client outside the isolated commerce process."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
MODEL = "gpt-6-sol"


def answer(client, handler, data):
    streaming = data.pop("stream", False)
    data.pop("stream_options", None)
    try:
        choice = client.chat.completions.create(**data, timeout=80).choices[0]
        msg = choice.message
        body = dict(role="assistant", content=msg.content)
        if msg.tool_calls:
            body["tool_calls"] = [
                dict(id=call.id, type="function",
                     function=dict(name=call.function.name, arguments=call.function.arguments))
                for call in msg.tool_calls]
        record = dict(id="chatcmpl-" + uuid.uuid4().hex, created=int(time.time()), model=MODEL)
        finish = "tool_calls" if msg.tool_calls else "stop"
        if streaming:
            for i, call in enumerate(body.get("tool_calls", [])):
                call["index"] = i
            def chunk(delta, reason):
                return "data: " + json.dumps(dict(record, object="chat.completion.chunk",
                    choices=[dict(index=0, delta=delta, finish_reason=reason)])) + "\n\n"
            payload = chunk(body, None) + chunk({}, finish) + "data: [DONE]\n\n"
        else:
            payload = json.dumps(dict(record, object="chat.completion",
                choices=[dict(index=0, message=body, finish_reason=finish)]))
    except Exception as error:
        print("OpenAI unavailable",type(error).__name__,getattr(error,"status_code",""),file=sys.stderr)
        return handler.send_error(502, "OpenAI unavailable")
    handler.send_response(200)
    handler.send_header("Content-Type","text/event-stream" if streaming else "application/json")
    handler.send_header("Cache-Control","no-store")
    handler.end_headers()
    handler.wfile.write(payload.encode())


def main():
    if len(sys.argv)!=3 or sys.argv[1]!="--desktop" or os.getenv("HC_DESKTOP")!="1":
        raise SystemExit("Use the OpenAI option in the Desktop menu.")
    base = Path(sys.argv[2])
    if not base.is_absolute() or not sys.stdin.isatty() or not sys.stdout.isatty():
        raise SystemExit("Use a private owner terminal and specify the absolute folder path.")
    env = {k:os.environ[k] for k in ("PATH","HC_HERMES_SRC","HC_HERMES_PY","HC_PG_BIN","HC_DESKTOP")}
    if sys.prefix != str(Path(env["HC_HERMES_PY"]).parent.parent):
        if os.environ.get("HC_OPENAI_BOOT"):
            raise SystemExit("Incompatible Hermes Python environment.")
        os.execve(env["HC_HERMES_PY"],[env["HC_HERMES_PY"],"-IB",str(Path(__file__).resolve()),*sys.argv[1:]],
                  dict(env,HOME=str(Path.home()),HC_OPENAI_BOOT="1"))
    print("OpenAI via your ChatGPT subscription in Hermes · GPT-6 Sol")
    print("Chat will send text, instructions and store results to OpenAI.")
    print("Avoid personal data. Use the dashboard without AI to keep this information local.")
    if input("Type OPENAI to allow up to six model requests in this session. ").strip()!="OPENAI":
        raise SystemExit("Canceled.")
    sys.path.insert(0,env["HC_HERMES_SRC"])
    os.environ.update(HERMES_DISABLE_LAZY_INSTALLS="1",UV_OFFLINE="1",PIP_NO_INDEX="1")
    try:
        import hermes_bootstrap
        from agent.auxiliary_client import _build_codex_client
        from hermes_cli.auth_constants import DEFAULT_CODEX_BASE_URL
        client, model = _build_codex_client(MODEL)
        if not client or model != MODEL or str(client.base_url).rstrip("/") != DEFAULT_CODEX_BASE_URL:
            raise ValueError
    except Exception:
        raise SystemExit("No ChatGPT session in Hermes or unsupported provider.")
    try:
        relay = runpy.run_path(str(HERE/"flash.py"))["relay"]
        with relay(client.api_key,6,completion=lambda h,d:answer(client,h,d)) as srv:
            try:
                env.update(HC_FLASH_PORT=str(srv.server_port),HC_FLASH_NONCE=srv.nonce,HC_LOOPBACK_GUARD="1")
                return subprocess.call(["bash","guard.sh","python3","-IB","lab.py","chat-openai",str(base)],
                                       env=env,cwd=HERE)
            finally:
                srv.shutdown()
                print("Model requests",srv.count)
    finally:
        client.close()


if __name__=="__main__":
    sys.exit(main())
