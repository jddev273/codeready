// FIXME: broken
export function stubTs(): void {}

function impl(): number {
  return 42;
}

export function notImpl(): number {
  throw new Error("not implemented yet");
}
