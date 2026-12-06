def simple(a, b):
    if a and b:
        return 1
    return 0


def nested(x):
    if x > 0:
        if x < 100:
            return True
    return False


def loop_fn(items):
    total = 0
    for i in items:
        if i > 0:
            total += i
    return total


def fact(n):
    if n <= 1:
        return 1
    return n * fact(n - 1)


def flat_elif(x):
    if x == 1:
        return "one"
    elif x == 2:
        return "two"
    else:
        return "other"
