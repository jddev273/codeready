export function simple(a: number, b: number): number {
  if (a && b) {
    return 1;
  }
  return 0;
}

export function nested(x: number): boolean {
  if (x > 0) {
    if (x < 100) {
      return true;
    }
  }
  return false;
}

export function elifChain(x: number): string {
  if (x === 1) {
    return "one";
  } else if (x === 2) {
    return "two";
  } else {
    return "other";
  }
}

export function boolMix(a: boolean, b: boolean, c: boolean): boolean {
  return a && b || c;
}

export function looped(items: number[]): number {
  let total = 0;
  for (const i of items) {
    if (i > 0) {
      total += i;
    }
  }
  return total;
}

export function withSwitch(n: number): string {
  switch (n) {
    case 1:
      return "one";
    case 2:
      return "two";
    default:
      return "other";
  }
}
