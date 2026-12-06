MAX_RETRY = 5


def uses_magic(x):
    # deliberately over-complex so magic-number findings fire (CC > 10)
    total = 0
    if x > 3:
        total += x * 7
    if x > 10:
        total += x * 11
    if x > 20:
        total += x * 13
    if x > 30:
        total += x * 17
    if x > 40:
        total += x * 19
    if x > 50:
        total += x * 23
    if x > 60:
        total += x * 29
    if x > 70:
        total += x * 31
    if x > 80:
        total += x * 37
    if x > 90:
        total += x * 41
    return total if total else MAX_RETRY


def dead_after_return(x):
    return x
    print("never runs")


def _unused_helper():
    return 1


def used():
    return _used_inner()


def _used_inner():
    return 2
