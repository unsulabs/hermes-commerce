"""Targeted Hermes RPC adapter. Only a trusted host can bind a verified connection.

commerce.* is an extension capability, NOT assumed present in the store clients.
No tool, slash argument or model message supplies the connection or the operator.
"""
import base64
from copy import deepcopy
from decimal import Decimal
import re
from uuid import uuid4
from pathlib import Path
import os
import stat
import threading
from functools import partial
from dataclasses import dataclass
from .client import request

from .mobile import Stop, register_mobile

CAPABILITY = "commerce.private.v1"


@dataclass(frozen=True)
class AttachedSocket:
    """For an embedding host holding the actual authenticated WebSocket.

    Resolve only on the owning loop. A session ID, an announced client name or
    even another connection of the same principal is insufficient. The host
    must separately authorize the association to the operator's device.
    """
    authority: object
    actor: object
    transport: object

    @classmethod
    def from_upgrade(cls, ws, session):
        from gateway.session_server_requests import may_settle
        from tui_gateway.ws import WSTransport
        authority = ws.scope.get("hermes.session_authority") or ws.app.state.session_authority
        identity = getattr(ws, "_hermes_auth_identity", None)
        live = authority.sessions.get(session)
        if not live or not identity or not identity.get("user_id"):
            raise Stop("Sign in to continue.")
        found = []
        for actor in live.subscribers.values():
            transport = authority.events.get(actor.transport_id)
            if (isinstance(transport, WSTransport) and getattr(transport, "_ws", None) is ws
                    and not transport.closed
                    and transport.auth_identity and all(
                        transport.auth_identity.get(k) == identity.get(k) for k in ("user_id","provider","issuer"))
                    and may_settle(authority, actor, session, live.event_stream)):
                found.append(cls(authority, actor, transport))
        if len(found) != 1:
            raise Stop("A unique private connection is required.")
        return found[0]


class Bindings:
    """Ephemeral associations made by a trusted host after local pairing.

    A session or connection restart requires a fresh association. Never infer
    permissions from a profile name, chat message or declared device ID.
    """
    def __init__(self, root):
        from hermes_constants import get_hermes_home
        self.root = Path(root)
        home = Path(get_hermes_home()).resolve()
        if (not self.root.is_absolute() or self.root.resolve() != self.root
                or self.root.is_relative_to(home) or not self.root.is_dir()
                or self.root.stat().st_uid != os.getuid() or self.root.stat().st_mode & 0o077):
            raise Stop("A separate private folder is required for device links.")
        self.active = {}
        self.lock = threading.Lock()

    def pair(self, connection, session, device, identity, capabilities):
        from gateway.session_server_requests import may_settle
        from uuid import UUID
        folder = self.root / str(UUID(device))
        if (folder.is_symlink() or not folder.is_dir() or folder.stat().st_uid != os.getuid()
                or folder.stat().st_mode & 0o077):
            raise Stop("Invalid device folder.")
        path = folder / "comercio.json"
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise Stop("Invalid device link file.")
        actor, target, authority = connection.actor, connection.transport, connection.authority
        live = authority.sessions[session]
        if (target.closed or authority.events.get(actor.transport_id) is not target
                or not may_settle(authority,actor,session,live.event_stream)):
            raise Stop("Unauthorized connection.")
        operator = partial(request, path)
        state = operator("GET","/state")
        if any(state[k] != identity.get(k) for k in ("businessId","userId","generation","role")):
            raise Stop("The device link does not match the authorized user.")
        with self.lock:
            self.active[device] = (connection, session, actor, target, live, operator,
                                   frozenset(capabilities),path, info)
        return operator

    def revoke(self, device):
        with self.lock:
            self.active.pop(device,None)

    def resolve(self, connection, session):
        with self.lock:
            matches = []
            for conn,sid,actor,target,live,operator,caps,path,original in self.active.values():
                if (conn is not connection or sid != session or conn.actor is not actor
                        or conn.transport is not target or target.closed
                        or conn.authority.sessions.get(sid) is not live):
                    continue
                try:
                    now = path.lstat()
                except OSError:
                    continue
                if (os.path.samestat(now,original) and now.st_ctime_ns == original.st_ctime_ns
                        and now.st_nlink == 1 and not path.parent.is_symlink()):
                    matches.append((operator,caps))
            return matches[0] if len(matches)==1 else None

    def run(self, connection, session, receipt=""):
        return dispatch(connection,session,self.resolve,receipt)


class Channel:
    def __init__(self, connection, session, operator, authorize, capabilities):
        if CAPABILITY not in capabilities:
            raise Stop("This client does not support private Commerce controls.")
        self.connection = connection
        self.actor = connection.actor
        self.target = connection.transport
        self.authority = connection.authority
        self.live = self.authority.sessions[session]
        self.session = session
        self.capabilities = frozenset(capabilities)
        self.operator = operator
        self.authorize = authorize
        self.pending = self.proof = None
        self.commands = {}
        self.check()
        state = operator("GET", "/state")
        self.user_id, self.business_id = state["userId"], state["businessId"]
        self.generation = state["generation"]
        self.check()

    def check(self):
        from gateway.session_server_requests import may_settle
        a = self.authority
        if (self.target.closed or self.connection.transport is not self.target
                or self.connection.actor is not self.actor or self.connection.authority is not a
                or a.events.get(self.actor.transport_id) is not self.target
                or a.sessions.get(self.session) is not self.live
                or not may_settle(a, self.actor, self.session, self.live.event_stream)
                or self.authorize(self.connection, self.session, self.operator) is not True):
            raise Stop("Device link expired. Open the register on your device.")

    def exchange(self, method, params):
        from gateway.session_server_requests import ask_transport
        self.check()
        nonce = str(uuid4())
        response, error = ask_transport(self.live.event_stream, self.session, "commerce."+method,
            {"version":1, "nonce":nonce, **params}, target=self.target, timeout=90,
            cancelled=lambda: self.target.closed)
        self.check()
        if (error is not None or not isinstance(response, dict) or response.get("nonce") != nonce
                or response.get("event") != method):
            raise Stop("No valid private response received.")
        return response

    def register_command(self, name, handler, **kwargs):
        self.commands[name] = handler

    def for_mobile(self, *, session_id, source, **kwargs):
        if source is not self.connection or session_id != self.session:
            raise Stop("The register source changed.")
        self.check()
        return self

    def __call__(self, method, path, body=None):
        self.check()
        if path == "/confirm":
            permitted, self.permitted = getattr(self, "permitted", None), None
            if not permitted or body != {"id":permitted}:
                raise Stop("Unverified decision.")
        result = self.operator(method, path, body)
        if path == "/state" and (result["generation"], result["userId"], result["businessId"]) != (
                self.generation, self.user_id, self.business_id):
            raise Stop("Access changed.")
        return result

    def ask_choice(self, question, choices):
        challenge, self.pending = self.pending, None
        if challenge and question != challenge["display"]:
            raise Stop("The transaction changed.")
        options = {str(uuid4()): choice for choice in choices}
        result = self.exchange("decision" if challenge else "select", {
            "title":question, "actions":[{"id":k, "label":v["label"]} for k,v in options.items()],
            "revision":challenge["nonce"] if challenge else None})
        if result.get("input") != "button" or result.get("action") not in options:
            raise Stop("Choose an action on the register card.")
        value = options[result["action"]]["value"]
        if challenge and value == "accept" and result.get("revision") == challenge["nonce"]:
            self.proof = challenge
        return value

    def expect_response(self, challenge, question):
        self.pending = deepcopy(challenge)
        self.proof = self.permitted = None

    def verify_response(self, challenge, choice):
        proof, self.proof = self.proof, None
        self.check()
        if proof != challenge or choice != "accept":
            return False
        self.permitted = proof["draft"]
        return True

    def catalog(self, products, label):
        # Search requests never become instructions to a model. IDs expire at every page.
        search = ""
        offset = 0
        while True:
            visible = [p for p in products if search in p["name"].casefold()]
            choices = {str(uuid4()):p for p in visible[offset:offset+80]}
            result = self.exchange("catalog",{
                "title":"Products", "filter":search, "count":len(visible), "offset":offset,
                "actions":[{"id":key,"label":label(p)} for key,p in choices.items()]})
            action = result.get("action")
            if result.get("input") == "filter":
                value=result.get("value")
                if not isinstance(value,str) or len(value)>80 or (value and not value.isprintable()):
                    raise Stop("Invalid search.")
                search,offset=value.strip().casefold(),0
            elif result.get("input") != "button":
                raise Stop("Product selection canceled.")
            elif action == "next" and offset+80<len(visible):
                offset+=80
            elif action == "back" and offset:
                offset-=80
            elif action in choices:
                return choices[action]
            else:
                raise Stop("Product selection canceled.")

    def amount(self, title, unit):
        decimals = {"gramos":3, "centavos":2}.get(unit,0)
        label = {"gramos":"kg","centavos":"MXN"}.get(unit,unit)
        raw = self.exchange("quantity", {"title":title,"unit":label,"decimals":decimals}).get("value")
        if not isinstance(raw, str) or not re.fullmatch(r"[0-9]{1,10}([.,][0-9]{1,3})?",raw):
            raise Stop("Check the quantity.")
        raw = raw.replace(",",".")
        value = Decimal(raw) * 10**decimals
        if len(raw.partition(".")[2]) > decimals or value > 1_000_000_000:
            raise Stop("Check the units and decimal places.")
        return int(value)

    def capture_ticket(self):
        if "commerce.camera.private.v1" not in self.capabilities:
            raise Stop("Private camera unavailable. Enter the ticket manually.")
        frame = self.exchange("camera", {"purpose":"sale","maxBytes":15728640})
        data = frame.get("data")
        if (not isinstance(data,str) or not 0 < len(data) <= 20971520
                or frame.get("mime") not in ("image/png","image/jpeg") or "path" in frame):
            raise Stop("Invalid image.")
        base64.b64decode(data,validate=True)
        return {"mime":frame["mime"], "data":data}

    def run(self, receipt=""):
        # Separate factory and actor so that register_mobile can never fall back to the owner.
        class Factory:
            for_mobile = self.for_mobile
        register_mobile(self, Factory())
        return self.commands["cajamovil"](receipt,session_id=self.session,source=self.connection)


def dispatch(connection, session, resolve_binding, receipt=""):
    """Host entry on a worker thread. Resolve the paired operator outside the model."""
    try:
        binding = resolve_binding(connection,session)
        if not binding:
            return "Connection not linked."
        operator, capabilities = binding
        def current(conn, sid, op):
            active = resolve_binding(conn,sid)
            return bool(active and active[0] is op and frozenset(active[1]) == frozenset(capabilities))
        return Channel(connection,session,operator,current,capabilities).run(receipt)
    except Stop as exc:
        return str(exc)
    except Exception:
        return "Could not verify the private register session."
