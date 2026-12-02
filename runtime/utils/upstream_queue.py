"""One FIFO shared by the studio's worker threads and the ASGI relay (single worker)."""

import asyncio
from collections import deque
from concurrent.futures import Future
from contextlib import asynccontextmanager, contextmanager
from threading import Lock


_waiters = deque()
_lock = Lock()


@contextmanager
def _ticket():
    ready = Future()
    with _lock:
        _waiters.append(ready)
        if len(_waiters) == 1:
            ready.set_result(None)
    try:
        yield ready
    finally:
        with _lock:
            was_first = _waiters[0] is ready
            _waiters.remove(ready)
            if was_first and _waiters:
                _waiters[0].set_result(None)


@contextmanager
def upstream_turn():
    with _ticket() as ready:
        ready.result()
        yield


@asynccontextmanager
async def async_upstream_turn():
    with _ticket() as ready:
        # Cancelling an ASGI request must not cancel the shared wake-up future.
        await asyncio.shield(asyncio.wrap_future(ready))
        yield
