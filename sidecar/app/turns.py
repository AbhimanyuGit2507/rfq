"""Who goes first on the processor: a quote or a search that somebody waits for, before items read ahead of time."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from threading import Condition

_changed = Condition()
_waiting = 0


@contextmanager
def somebody_waits() -> Iterator[None]:
    global _waiting
    with _changed:
        _waiting += 1
    try:
        yield
    finally:
        with _changed:
            _waiting -= 1
            _changed.notify_all()


def give_way(at_most: float = 1.0) -> None:
    """Returns once nobody waits. On a busy day it goes on after a while, so that new items are read too."""
    with _changed:
        _changed.wait_for(lambda: _waiting == 0, at_most)
