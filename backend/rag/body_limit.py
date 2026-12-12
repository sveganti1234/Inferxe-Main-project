"""
Request-body size limit for the chat API, enforced before FastAPI reads or parses JSON.

Pure ASGI middleware: the body is read (also when chunked, without a Content-Length) and refused once it passes the
limit, so at most limit + one chunk is ever buffered. Accepted bodies are replayed to the app unchanged.

A refused upload is read to its end and discarded (up to MAX_DRAIN_BYTES) before the 413 is sent: the Render gateway
and the Vite proxy stream the upload, and if the connection closes mid-upload they report their own error (503 /
500, and a crashed Vite dev server) instead of the 413. Larger uploads are answered at once.

Used by backend/notifications/main.py (the app behind the Render gateway and the Vite dev proxy, which both stream
request bodies through and pass the status back) and by the standalone RAG app in backend/rag/server.py.
"""

import json
from typing import Iterable

CHAT_MAX_BODY_BYTES = 64 * 1024  # a widget request is a few kB: a 2,000-character question plus 4 history turns
CHAT_LIMITED_PATHS = ("/api/chat",)
MAX_DRAIN_BYTES = 16 * 1024 * 1024


class BodySizeLimit:
    def __init__(self, app, max_bytes: int = CHAT_MAX_BODY_BYTES, paths: Iterable[str] = CHAT_LIMITED_PATHS):
        self.app, self.max_bytes, self.paths = app, max_bytes, frozenset(paths)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["path"].rstrip("/") not in self.paths:
            return await self.app(scope, receive, send)
        declared = next((v for k, v in scope.get("headers", []) if k == b"content-length"), None)
        if declared is not None:
            if not declared.strip().isdigit():
                return await _error(send, 400, "Invalid Content-Length header.")
            if int(declared) > MAX_DRAIN_BYTES:
                return await self._too_large(send)
        body, more = bytearray(), True
        while more:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body += message.get("body", b"")
            more = message.get("more_body", False)
            if len(body) > self.max_bytes:
                if await _drain(receive, more, len(body)):
                    await self._too_large(send)
                return

        replayed = False

        async def replay():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()  # later messages (http.disconnect) come from the server

        await self.app(scope, replay, send)

    async def _too_large(self, send):
        await _error(send, 413, f"Request body too large: the chat API accepts at most {self.max_bytes // 1024} KB.")


async def _drain(receive, more: bool, received: int) -> bool:
    """Discards the rest of a refused upload. False if the client went away (nothing to answer)."""
    while more and received <= MAX_DRAIN_BYTES:
        message = await receive()
        if message["type"] == "http.disconnect":
            return False
        received += len(message.get("body", b""))
        more = message.get("more_body", False)
    return True


async def _error(send, status: int, detail: str):
    payload = json.dumps({"detail": detail}).encode("utf-8")
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode()),
                            (b"connection", b"close")]})
    await send({"type": "http.response.body", "body": payload})
