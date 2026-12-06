# TODO: fix this later
def stub_one():
    pass


def stub_two():
    ...


def stub_three():
    raise NotImplementedError("todo")


def done(x):
    return x * 2


def risky():
    try:
        work()
    except ValueError:
        pass
