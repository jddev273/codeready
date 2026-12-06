from abc import ABC, abstractmethod


class Gateway(ABC):
    @abstractmethod
    def charge(self, amount):
        """Charge the order."""


def documented_noop():
    # deliberate: extensions override this hook
    pass


def todo_stub():
    # TODO: implement this
    pass


def empty_but_explained():
    try:
        risky()
    except ValueError:
        # best effort; failures are logged upstream
        pass
