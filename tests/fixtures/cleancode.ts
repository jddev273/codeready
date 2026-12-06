/** Clean-code fixture: positive and negative cases per check. */

/** Documented. */
export function documentedPublic(): number {
  return 1;
}

export function undocumentedPublic(): number {
  return 2;
}

function internalHelper(): number {
  return 3;
}

/** Documented class. */
export class Documented {
  /** Fine. */
  methodOk(): number {
    return 1;
  }

  methodBare(): number {
    return 2;
  }

  private hidden(): number {
    return 3;
  }
}

export class Bare {
  thing(): number {
    return 1;
  }
}

/** Documented interface. */
export interface DocumentedIface {
  a: number;
}

export interface BareIface {
  b: number;
}

export function withFlag(verbose: boolean, name = "x"): string {
  if (verbose) {
    return name;
  }
  return name;
}

export function manyParams(a: number, b: number, c: number, d: number): number {
  return a;
}

export function okParams(a: number, b: number, c: number): number {
  return a;
}

export function poorNames(): number {
  const x = 1;
  const strName = "a";
  const tmp = 2;
  for (let i = 0; i < 3; i++) {
    console.log(i);
  }
  return x + strName.length + tmp;
}

export function commentedCode(): number {
  // x = 5;
  // just a note about things
  return 1;
}

export function redundant(): number {
  // increment the counter
  let counter = 0;
  counter += 1;
  return counter;
}

export function explained(): number {
  // legacy quirk: the counter starts at zero for the old API
  let counter = 0;
  return counter;
}

export function longWarn(): number {
  const v01 = 1;
  const v02 = 2;
  const v03 = 3;
  const v04 = 4;
  const v05 = 5;
  const v06 = 6;
  const v07 = 7;
  const v08 = 8;
  const v09 = 9;
  const v10 = 10;
  const v11 = 11;
  const v12 = 12;
  const v13 = 13;
  const v14 = 14;
  const v15 = 15;
  const v16 = 16;
  const v17 = 17;
  const v18 = 18;
  const v19 = 19;
  const v20 = 20;
  const v21 = 21;
  const v22 = 22;
  const v23 = 23;
  const v24 = 24;
  return v01;
}

export function longFail(): number {
  const w01 = 1;
  const w02 = 2;
  const w03 = 3;
  const w04 = 4;
  const w05 = 5;
  const w06 = 6;
  const w07 = 7;
  const w08 = 8;
  const w09 = 9;
  const w10 = 10;
  const w11 = 11;
  const w12 = 12;
  const w13 = 13;
  const w14 = 14;
  const w15 = 15;
  const w16 = 16;
  const w17 = 17;
  const w18 = 18;
  const w19 = 19;
  const w20 = 20;
  const w21 = 21;
  const w22 = 22;
  const w23 = 23;
  const w24 = 24;
  const w25 = 25;
  const w26 = 26;
  const w27 = 27;
  const w28 = 28;
  const w29 = 29;
  const w30 = 30;
  const w31 = 31;
  const w32 = 32;
  const w33 = 33;
  const w34 = 34;
  const w35 = 35;
  const w36 = 36;
  const w37 = 37;
  const w38 = 38;
  const w39 = 39;
  const w40 = 40;
  const w41 = 41;
  const w42 = 42;
  const w43 = 43;
  const w44 = 44;
  return w01;
}

export function complexNoComments(a: boolean, b: boolean): number {
  let total = 0;
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (b) { total += 1; }
  return total;
}

// why: the branches mirror the legacy protocol states
export function complexWithComments(a: boolean, b: boolean): number {
  let total = 0;
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (a) { total += 1; }
  if (b) { total += 1; }
  return total;
}

