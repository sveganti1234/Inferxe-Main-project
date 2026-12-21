"""Bounded, tenant-isolated server-side conversation memory.

Stores recent conversation turns keyed by server-verified session_id and bound immutably to:
- subject ("user:<id>" or "guest")
- organization_id ("" when absent)
- user_role ("guest", "customer", or "admin")

Bounds:
- LRU cap across active sessions (max_sessions)
- Per-session FIFO turn cap (max_turns pairs = max_turns * 2 messages)
- Absolute expiry + idle expiry (ttl_seconds, idle_ttl_seconds)
- Per-message character limit (max_message_chars)
"""

from collections import OrderedDict, deque
import hmac
import logging
import threading
import time
from typing import Any, Deque, Dict, List, Optional

try:
    from backend.rag.session_token import GUEST, SESSION_ID_RE
except ImportError:
    from rag.session_token import GUEST, SESSION_ID_RE

logger = logging.getLogger("inferxe.rag.memory")


class _SessionRecord:
    __slots__ = (
        "session_id",
        "subject",
        "organization_id",
        "user_role",
        "created_at",
        "last_accessed_at",
        "expires_at",
        "turns",
    )

    def __init__(
        self,
        session_id: str,
        subject: str,
        organization_id: str,
        user_role: str,
        created_at: float,
        expires_at: float,
        max_messages: int,
    ) -> None:
        self.session_id = session_id
        self.subject = subject
        self.organization_id = organization_id
        self.user_role = user_role
        self.created_at = created_at
        self.last_accessed_at = created_at
        self.expires_at = expires_at
        self.turns: Deque[Dict[str, str]] = deque(maxlen=max_messages)


class ConversationMemoryStore:
    """Thread-safe LRU + TTL bounded conversation history store with strict tenant isolation."""

    def __init__(
        self,
        ttl_seconds: int = 86400,
        idle_ttl_seconds: int = 3600,
        max_sessions: int = 2000,
        max_turns: int = 4,
        max_message_chars: int = 4000,
    ) -> None:
        self._lock = threading.RLock()
        self._sessions: "OrderedDict[str, _SessionRecord]" = OrderedDict()
        self.configure(
            ttl_seconds=ttl_seconds,
            idle_ttl_seconds=idle_ttl_seconds,
            max_sessions=max_sessions,
            max_turns=max_turns,
            max_message_chars=max_message_chars,
        )

    def configure(
        self,
        ttl_seconds: Optional[int] = None,
        idle_ttl_seconds: Optional[int] = None,
        max_sessions: Optional[int] = None,
        max_turns: Optional[int] = None,
        max_message_chars: Optional[int] = None,
    ) -> None:
        with self._lock:
            if ttl_seconds is not None:
                self.ttl_seconds = max(60, int(ttl_seconds))
            if idle_ttl_seconds is not None:
                self.idle_ttl_seconds = max(60, int(idle_ttl_seconds))
            if max_sessions is not None:
                self.max_sessions = max(1, int(max_sessions))
            if max_turns is not None:
                self.max_turns = max(1, int(max_turns))
            if max_message_chars is not None:
                self.max_message_chars = max(200, int(max_message_chars))
            while len(self._sessions) > self.max_sessions:
                self._sessions.popitem(last=False)

    def _is_expired(self, rec: _SessionRecord, now: float) -> bool:
        return now >= rec.expires_at or (now - rec.last_accessed_at) >= self.idle_ttl_seconds

    def prune_expired(self, now: Optional[float] = None) -> int:
        ts = float(now if now is not None else time.time())
        with self._lock:
            stale = [sid for sid, rec in self._sessions.items() if self._is_expired(rec, ts)]
            for sid in stale:
                self._sessions.pop(sid, None)
            return len(stale)

    def _owner_matches(self, rec: _SessionRecord, subject: str, organization_id: str, user_role: str) -> bool:
        return (
            hmac.compare_digest(rec.subject, subject or GUEST)
            and hmac.compare_digest(rec.organization_id, organization_id or "")
            and hmac.compare_digest(rec.user_role, user_role or GUEST)
        )

    def get_history(
        self,
        session_id: Optional[str],
        subject: Optional[str],
        organization_id: Optional[str],
        user_role: Optional[str] = None,
        now: Optional[float] = None,
    ) -> List[Dict[str, str]]:
        """Return bounded conversation history only if session exists, is unexpired, and matches owner & tenant."""
        if not session_id or not SESSION_ID_RE.match(session_id):
            return []
        ts = float(now if now is not None else time.time())
        clean_sub = subject or GUEST
        clean_org = organization_id or ""
        clean_role = user_role or GUEST

        with self._lock:
            self.prune_expired(now=ts)
            rec = self._sessions.get(session_id)
            if rec is None:
                return []
            if not self._owner_matches(rec, clean_sub, clean_org, clean_role):
                logger.warning("Blocked cross-identity/cross-tenant conversation memory read for %s.", session_id)
                return []
            rec.last_accessed_at = ts
            self._sessions.move_to_end(session_id)
            return [dict(item) for item in rec.turns]

    def record_turn(
        self,
        session_id: Optional[str],
        subject: Optional[str],
        organization_id: Optional[str],
        user_role: Optional[str],
        user_message: str,
        assistant_message: str,
        expires_at: Optional[float] = None,
        now: Optional[float] = None,
    ) -> bool:
        """Persist one user+assistant exchange safely inside bounded session memory."""
        if not session_id or not SESSION_ID_RE.match(session_id):
            return False
        ts = float(now if now is not None else time.time())
        clean_sub = subject or GUEST
        clean_org = organization_id or ""
        clean_role = user_role or GUEST
        cap_exp = ts + self.ttl_seconds
        eff_exp = min(float(expires_at), cap_exp) if expires_at is not None else cap_exp
        if ts >= eff_exp:
            return False

        u_text = (user_message or "").strip()[: self.max_message_chars]
        a_text = (assistant_message or "").strip()[: self.max_message_chars]
        if not u_text or not a_text:
            return False

        with self._lock:
            self.prune_expired(now=ts)
            rec = self._sessions.get(session_id)
            if rec is not None:
                if not self._owner_matches(rec, clean_sub, clean_org, clean_role):
                    logger.warning("Blocked cross-identity/cross-tenant conversation memory write for %s.", session_id)
                    return False
                if len(rec.turns) > self.max_turns * 2 or rec.turns.maxlen != self.max_turns * 2:
                    rec.turns = deque(rec.turns, maxlen=self.max_turns * 2)
                rec.last_accessed_at = ts
                rec.expires_at = min(rec.expires_at, eff_exp)
                self._sessions.move_to_end(session_id)
            else:
                while len(self._sessions) >= self.max_sessions:
                    self._sessions.popitem(last=False)
                rec = _SessionRecord(
                    session_id=session_id,
                    subject=clean_sub,
                    organization_id=clean_org,
                    user_role=clean_role,
                    created_at=ts,
                    expires_at=eff_exp,
                    max_messages=self.max_turns * 2,
                )
                self._sessions[session_id] = rec

            rec.turns.append({"role": "user", "content": u_text})
            rec.turns.append({"role": "assistant", "content": a_text})
            return True

    def stats(self, now: Optional[float] = None) -> Dict[str, Any]:
        ts = float(now if now is not None else time.time())
        with self._lock:
            self.prune_expired(now=ts)
            return {
                "active_sessions": len(self._sessions),
                "max_sessions": self.max_sessions,
                "max_turns": self.max_turns,
                "max_messages": self.max_turns * 2,
                "ttl_seconds": self.ttl_seconds,
                "idle_ttl_seconds": self.idle_ttl_seconds,
                "max_message_chars": self.max_message_chars,
            }

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()
