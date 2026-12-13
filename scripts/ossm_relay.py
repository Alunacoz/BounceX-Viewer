#!/usr/bin/env python3
"""
OSSM Relay

OSSM Sauce firmware is a WebSocket CLIENT: it dials into a server (normally the
OSSM Sauce Godot app). Browsers cannot be WebSocket servers, so this relay
plays the Godot app's role:

  OSSM (ESP32)  --ws://<pc-ip>:<ossmPort>/          -->  relay  (role: device)
  Browser page  --ws://<pc-ip>:<ossmPort>/browser   -->  relay  (role: browser)

Binary frames from browsers are forwarded to every device, and binary frames
from devices to every browser. Text frames from the relay to browsers carry
JSON status: {"type":"status","device":true|false}.

Pure standard library (minimal RFC 6455 server). Close the OSSM Sauce app
before starting: both default to port 8008.
"""

import base64
import hashlib
import json
import socket
import struct
import threading
import time

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_FRAME = 1 << 20  # 1 MB — commands are tiny; refuse anything silly


class Client:
    def __init__(self, sock, addr, role):
        self.sock = sock
        self.addr = addr
        self.role = role  # 'device' | 'browser'
        self.lock = threading.Lock()
        self.alive = True

    def send_frame(self, opcode, payload=b""):
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x80 | opcode, 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
        with self.lock:
            try:
                self.sock.sendall(head + payload)
            except OSError:
                self.alive = False

    def send_binary(self, data):
        self.send_frame(0x2, data)

    def send_text(self, text):
        self.send_frame(0x1, text.encode("utf-8"))

    def close(self):
        self.alive = False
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

    # ── helpers ───────────────────────────────────────────────────────────
    def _of_role(self, role):
        with self.clients_lock:
            return [c for c in self.clients if c.role == role and c.alive]

    def _broadcast_status(self):
        msg = json.dumps({"type": "status", "device": len(self._of_role("device")) > 0})
        for b in self._of_role("browser"):
            b.send_text(msg)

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
        role = "browser" if path.split("?")[0].rstrip("/").endswith("/browser") else "device"
        client = Client(sock, addr, role)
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
                elif op == 0x2:
                    targets = self._of_role("browser" if role == "device" else "device")
                    for t in targets:
                        t.send_binary(payload)
                # text and pong ignored
        except (OSError, ConnectionError):
            pass
        finally:
            client.close()
            with self.clients_lock:
                if client in self.clients:
                    self.clients.remove(client)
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
