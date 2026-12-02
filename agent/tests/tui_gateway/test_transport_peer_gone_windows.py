"""A closed app pipe on Windows raises EINVAL; that is the app going away, not a crash."""

import errno
import os
import threading

import pytest

from tui_gateway.transport import StdioTransport, _raise_unless_peer_gone


class _ClosedPipe:
    def __init__(self, code: int) -> None:
        self.code = code

    def write(self, _line: str) -> None:
        raise OSError(self.code, os.strerror(self.code))

    def flush(self) -> None:
        pass


@pytest.mark.skipif(os.name != "nt", reason="EINVAL means peer-gone only on Windows")
def test_windows_einval_write_means_the_app_closed():
    transport = StdioTransport(lambda: _ClosedPipe(errno.EINVAL), threading.Lock())
    assert transport.write({"jsonrpc": "2.0", "method": "event"}) is False


def test_other_os_errors_still_raise():
    with pytest.raises(OSError):
        _raise_unless_peer_gone(OSError(errno.ENOSPC, "disk full"), "write")
    if os.name != "nt":
        with pytest.raises(OSError):
            _raise_unless_peer_gone(OSError(errno.EINVAL, "bad"), "write")
