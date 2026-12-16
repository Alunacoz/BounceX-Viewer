#!/usr/bin/env python3
"""
OSSM Relay

OSSM Sauce firmware is a WebSocket CLIENT: it dials into a server (normally the
OSSM Sauce Godot app). Browsers cannot be WebSocket servers, so this relay
plays the Godot app's role:

  OSSM (ESP32)  --ws://<pc-ip>:<ossmPort>/                 -->  relay  (device)
  Browser page  --ws://<pc-ip>:<ossmPort>/browser          -->  relay  (browser)
  Idle page     --ws://<pc-ip>:<ossmPort>/browser?idle=1   -->  relay  (browser,
                  non-player pages that only park the rail at min)

Binary frames from browsers are forwarded to every device, and binary frames
from devices to browsers. Text frames from the relay to browsers carry JSON:
  {"type":"status","device":true|false}   device (dis)connected
  {"type":"preempted"}                    another tab took over the device

Behaviour that keeps several tabs / pages from fighting over one device:
  * Single controller: the last player tab to send a command owns the device;
    the previous owner is told it was "preempted". Idle pages never steal
    control from a tab that sent a command in the last LEASE seconds.
  * HOMING is serialised: while the device is homing the firmware ignores every
    command, so the relay holds back later browser commands until the homing
    RESPONSE arrives, and sends that response only to the tab that asked for it.

Each client has its own writer thread + queue, so a slow client can never stall
the others. Pure standard library (minimal RFC 6455 server). Close the OSSM
Sauce app before starting: both default to port 8008.
"""

import base64
import hashlib
import json
import queue
import socket
import struct
import threading
import time

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_FRAME = 1 << 20  # 1 MB — commands are tiny; refuse anything silly
LEASE = 5.0  # seconds a controller keeps priority over idle pages
HOMING_TIMEOUT = 30.0  # give up waiting for a HOMING response after this long
CMD_HOMING = 0x08


class Client:
    def __init__(self, sock, addr, role, idle=False):
        self.sock = sock
        self.addr = addr
        self.role = role  # 'device' | 'browser'
        self.idle = idle  # browser that is on a non-player page
        self.alive = True
        self.q = queue.Queue(maxsize=1000)
        self.writer = threading.Thread(target=self._write_loop, daemon=True)

    def _write_loop(self):
        while True:
            data = self.q.get()
            if data is None or not self.alive:
                break
            try:
                self.sock.sendall(data)
            except OSError:
                self.alive = False
                break

    def send_frame(self, opcode, payload=b""):
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x80 | opcode, 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
        try:
            self.q.put_nowait(head + payload)
        except queue.Full:
            # Peer stopped reading: drop it rather than back up the relay.
            self.close()

    def send_binary(self, data):
        self.send_frame(0x2, data)

    def send_text(self, text):
        self.send_frame(0x1, text.encode("utf-8"))

    def close(self):
        self.alive = False
        try:
            self.q.put_nowait(None)
        except queue.Full:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class Relay:
    def __init__(self, port, bind="0.0.0.0"):
        self.port = port
        self.bind = bind
        self.clients = []
        self.clients_lock = threading.Lock()
        self.server = None

        # routing state (guarded by state_lock)
        self.state_lock = threading.RLock()
        self.controller = None
        self.ctrl_time = 0.0
        self.homing_owner = None
        self.homing_deadline = 0.0
        self.held = []  # [(client, payload)] browser commands waiting for homing

    # ── helpers ───────────────────────────────────────────────────────────
    def _of_role(self, role):
        with self.clients_lock:
            return [c for c in self.clients if c.role == role and c.alive]

    def _broadcast_status(self):
        msg = json.dumps({"type": "status", "device": len(self._of_role("device")) > 0})
        for b in self._of_role("browser"):
            b.send_text(msg)

    def _to_devices(self, payload):
        for d in self._of_role("device"):
            d.send_binary(payload)

    # ── routing ───────────────────────────────────────────────────────────
    def _expire_homing(self, now):
        if self.homing_owner is not None and now >= self.homing_deadline:
            self.homing_owner = None
            held, self.held = self.held, []
            for c, p in held:
                if c.alive:
                    self._forward_or_hold(c, p)

    def _forward_or_hold(self, client, payload):
        now = time.time()
        self._expire_homing(now)
        if self.homing_owner is not None:
            # Firmware ignores everything while homing; replay afterwards.
            self.held.append((client, payload))
            return
        self._to_devices(payload)
        if payload[:1] == bytes([CMD_HOMING]):
            self.homing_owner = client
            self.homing_deadline = now + HOMING_TIMEOUT

    def _from_browser(self, client, payload):
        with self.state_lock:
            now = time.time()
            ctrl = self.controller
            ctrl_active = (
                ctrl is not None
                and ctrl.alive
                and ctrl is not client
                and now - self.ctrl_time < LEASE
            )
            if client.idle:
                if ctrl_active:
                    return  # idle pages never steal the device
            else:
                if ctrl is not client:
                    if ctrl is not None and ctrl.alive:
                        ctrl.send_text(json.dumps({"type": "preempted"}))
                    self.controller = client
                    # the old controller's queued commands no longer apply
                    self.held = [(c, p) for c, p in self.held if c is client]
                self.ctrl_time = now
            self._forward_or_hold(client, payload)

    def _from_device(self, payload):
        if payload[:2] == bytes([0x00, CMD_HOMING]):
            with self.state_lock:
                owner = self.homing_owner
                self.homing_owner = None
                if owner is None:
                    targets = self._of_role("browser")  # device-initiated homing
                else:
                    targets = [owner] if owner.alive else []
                for t in targets:
                    t.send_binary(payload)
                held, self.held = self.held, []
                for c, p in held:
                    if c.alive:
                        self._forward_or_hold(c, p)
            return
        for b in self._of_role("browser"):
            b.send_binary(payload)

    def _client_gone(self, client):
        with self.state_lock:
            if self.controller is client:
                self.controller = None
            self.held = [(c, p) for c, p in self.held if c is not client]
            if client.role == "device" and not self._of_role("device"):
                self.homing_owner = None
                self.held = []

    # ── lifecycle ─────────────────────────────────────────────────────────
    def start(self):
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind((self.bind, self.port))
        self.server.listen(8)
        threading.Thread(target=self._accept_loop, daemon=True).start()
        threading.Thread(target=self._ping_loop, daemon=True).start()

    def _accept_loop(self):
        while True:
            try:
                sock, addr = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(sock, addr), daemon=True).start()

    def _ping_loop(self):
        # Godot app pinged every 3 s; keep devices (and idle browsers) alive.
        while True:
            time.sleep(3)
            with self.clients_lock:
                snapshot = list(self.clients)
            for c in snapshot:
                if c.alive:
                    c.send_frame(0x9, b"")

    # ── per-connection ────────────────────────────────────────────────────
    def _handshake(self, sock):
        sock.settimeout(5)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = sock.recv(4096)
            if not chunk:
                return None
            data += chunk
            if len(data) > 16384:
                return None
        head = data.split(b"\r\n\r\n", 1)[0].decode("latin-1")
        lines = head.split("\r\n")
        parts = lines[0].split(" ")
        if len(parts) < 2:
            return None
        path = parts[1]
        headers = {}
        for ln in lines[1:]:
            if ":" in ln:
                k, v = ln.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        key = headers.get("sec-websocket-key")
        if not key or "websocket" not in headers.get("upgrade", "").lower():
            sock.sendall(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
            return None
        accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        sock.sendall(resp.encode())
        sock.settimeout(None)
        return path

    def _recv_exact(self, sock, n):
        buf = b""
        while len(buf) < n:
            chunk = sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("closed")
            buf += chunk
        return buf

    def _read_message(self, client):
        """Return (opcode, payload) for one complete message; handles fragments."""
        message = b""
        msg_op = None
        while True:
            b1, b2 = self._recv_exact(client.sock, 2)
            fin = b1 & 0x80
            op = b1 & 0x0F
            masked = b2 & 0x80
            n = b2 & 0x7F
            if n == 126:
                (n,) = struct.unpack("!H", self._recv_exact(client.sock, 2))
            elif n == 127:
                (n,) = struct.unpack("!Q", self._recv_exact(client.sock, 8))
            if n > MAX_FRAME:
                raise ConnectionError("frame too large")
            mask = self._recv_exact(client.sock, 4) if masked else None
            payload = self._recv_exact(client.sock, n) if n else b""
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if op >= 0x8:  # control frame (never fragmented)
                return op, payload
            if op != 0x0:
                msg_op = op
            message += payload
            if fin:
                return msg_op, message

    def _handle(self, sock, addr):
        try:
            path = self._handshake(sock)
        except OSError:
            sock.close()
            return
        if path is None:
            sock.close()
            return
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        route, _, query = path.partition("?")
        role = "browser" if route.rstrip("/").endswith("/browser") else "device"
        idle = role == "browser" and "idle=1" in query
        client = Client(sock, addr, role, idle)
        client.writer.start()
        with self.clients_lock:
            self.clients.append(client)
        if role == "browser":
            client.send_text(
                json.dumps({"type": "status", "device": len(self._of_role("device")) > 0})
            )
        else:
            self._broadcast_status()
        try:
            while client.alive:
                op, payload = self._read_message(client)
                if op == 0x8:
                    client.send_frame(0x8, payload[:2])
                    break
                elif op == 0x9:
                    client.send_frame(0xA, payload)
                elif op == 0x2 and payload:
                    if role == "browser":
                        self._from_browser(client, payload)
                    else:
                        self._from_device(payload)
                # text and pong ignored
        except (OSError, ConnectionError):
            pass
        finally:
            with self.clients_lock:
                if client in self.clients:
                    self.clients.remove(client)
            self._client_gone(client)
            # give the writer a moment to flush a close frame, then drop the socket
            threading.Timer(0.3, client.close).start()
            if role == "device":
                self._broadcast_status()


def start(port):
    """Start the relay in background threads. Returns the Relay, or None on failure."""
    relay = Relay(port)
    try:
        relay.start()
    except OSError as e:
        print(f"[ossm-relay] could not listen on port {port}: {e}", flush=True)
        print("[ossm-relay] Is the OSSM Sauce app (or another relay) running?", flush=True)
        return None
    print(f"[ossm-relay] listening on port {port}", flush=True)
    return relay
