// Language adapter registry keyed by LanguageId.
import { LanguageId } from "../model";
import { LangAdapter } from "./adapter";
import { pythonAdapter } from "./python";
import { typescriptAdapter } from "./typescript";
import { goAdapter } from "./go";
import { rustAdapter } from "./rust";
import { javaAdapter } from "./java";
import { phpAdapter } from "./php";
import { csharpAdapter } from "./csharp";

export const ADAPTERS: Record<LanguageId, LangAdapter> = {
  python: pythonAdapter,
  typescript: typescriptAdapter,
  javascript: typescriptAdapter,
  go: goAdapter,
  rust: rustAdapter,
  java: javaAdapter,
  php: phpAdapter,
  csharp: csharpAdapter,
};
