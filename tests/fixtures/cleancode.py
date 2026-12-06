"""Clean-code fixture: positive and negative cases per check."""


def documented_public():
    """Does something useful."""
    return 1


def undocumented_public():
    return 2


def _internal_helper():
    return 3


class Documented:
    """A documented class."""

    def method_ok(self):
        """Fine."""
        return 1

    def method_bare(self):
        return 2


class Bare:
    def thing(self):
        return 1


def with_flag(verbose=False, name="x"):
    if verbose:
        print(name)
    return name


def many(a, b, c, d, e):
    return a


def ok_params(a, b, c):
    return a


def short_fn():
    total = 1
    return total


def long_warn_fn():
    v01 = 1
    v02 = 2
    v03 = 3
    v04 = 4
    v05 = 5
    v06 = 6
    v07 = 7
    v08 = 8
    v09 = 9
    v10 = 10
    v11 = 11
    v12 = 12
    v13 = 13
    v14 = 14
    v15 = 15
    v16 = 16
    v17 = 17
    v18 = 18
    v19 = 19
    v20 = 20
    v21 = 21
    v22 = 22
    v23 = 23
    v24 = 24


def long_fail_fn():
    w01 = 1
    w02 = 2
    w03 = 3
    w04 = 4
    w05 = 5
    w06 = 6
    w07 = 7
    w08 = 8
    w09 = 9
    w10 = 10
    w11 = 11
    w12 = 12
    w13 = 13
    w14 = 14
    w15 = 15
    w16 = 16
    w17 = 17
    w18 = 18
    w19 = 19
    w20 = 20
    w21 = 21
    w22 = 22
    w23 = 23
    w24 = 24
    w25 = 25
    w26 = 26
    w27 = 27
    w28 = 28
    w29 = 29
    w30 = 30
    w31 = 31
    w32 = 32
    w33 = 33
    w34 = 34
    w35 = 35
    w36 = 36
    w37 = 37
    w38 = 38
    w39 = 39
    w40 = 40
    w41 = 41
    w42 = 42
    w43 = 43
    w44 = 44


def poor_names():
    x = 1
    strName = "a"
    tmp = 2
    for i in range(3):
        print(i)
    return x


def commented_code_fn():
    # x = 5
    # just a note about things
    return 1


def redundant_fn():
    # increment the counter
    counter = 0
    counter += 1
    return counter


def explained_fn():
    # legacy quirk: the counter starts at zero for the old API
    counter = 0
    return counter


def complex_no_comments(a, b, c):
    total = 0
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    return total


def complex_with_comments(a, b, c):
    # why: the branches mirror the legacy protocol states
    total = 0
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    if b: total += 1
    if c: total += 1
    if a: total += 1
    return total

