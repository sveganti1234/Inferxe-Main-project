"""A small process-wide budget: at most `limit` calls in any rolling 60 seconds."""

import threading
import time
from collections import deque
from typing import Callable, Deque, Optional


class MinuteBudget:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._calls: Deque[float] = deque()

    def acquire(self, limit: int) -> Optional[int]:
        """Record a call and return None, or return the whole seconds to wait when the budget is used up."""
        now = self._clock()
        with self._lock:
            while self._calls and now - self._calls[0] >= 60:
                self._calls.popleft()
            if len(self._calls) >= limit:
                return max(1, int(60 - (now - self._calls[0])) + 1)
            self._calls.append(now)
            return None

    def reset(self) -> None:
        with self._lock:
            self._calls.clear()
