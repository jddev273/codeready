// tree-sitter loading. web-tree-sitter@0.21.0 is CJS: module.exports = Parser.
import Parser = require("web-tree-sitter");
import * as path from "path";
import { LanguageId } from "./model";

type TSParser = any;
type TSLanguage = any;

const WASM_DIR = path.join(
  path.dirname(require.resolve("tree-sitter-wasms/package.json")),
  "out"
);

const WASM_FILES: Record<LanguageId, string> = {
  python: "tree-sitter-python.wasm",
  typescript: "tree-sitter-typescript.wasm",
  javascript: "tree-sitter-javascript.wasm",
  go: "tree-sitter-go.wasm",
  rust: "tree-sitter-rust.wasm",
  java: "tree-sitter-java.wasm",
  php: "tree-sitter-php.wasm",
  csharp: "tree-sitter-c_sharp.wasm",
};

const EXT_TO_LANG: Record<string, LanguageId> = {
  ".py": "python",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".php": "php",
  ".cs": "csharp",
};

let inited = false;
const parsers = new Map<string, TSParser>();
const languages = new Map<string, TSLanguage>();

/** Grammar variants that share a LanguageId but load a different wasm. */
export type GrammarVariant = "tsx";

const VARIANT_WASM: Record<GrammarVariant, string> = {
  tsx: "tree-sitter-tsx.wasm",
};

/** Map a file path's extension to its supported LanguageId, or null. */
export function languageForFile(filePath: string): LanguageId | null {
  return EXT_TO_LANG[path.extname(filePath).toLowerCase()] ?? null;
}

async function ensureInit(): Promise<void> {
  if (!inited) {
    await Parser.init();
    inited = true;
  }
}

/** Parse source text; returns the tree-sitter Tree (caller disposes via tree.delete()). */
export async function parseSource(
  language: LanguageId,
  source: string,
  variant?: GrammarVariant
): Promise<any> {
  await ensureInit();
  const key = variant ? `${language}:${variant}` : language;
  let parser = parsers.get(key);
  if (!parser) {
    const lang = await Parser.Language.load(
      path.join(WASM_DIR, variant ? VARIANT_WASM[variant] : WASM_FILES[language])
    );
    languages.set(key, lang);
    parser = new Parser();
    parser.setLanguage(lang);
    parsers.set(key, parser);
  }
  return parser.parse(source);
}

/** Return a previously loaded tree-sitter language instance. */
export function getLanguage(language: LanguageId): TSLanguage {
  const lang = languages.get(language);
  if (!lang) throw new Error(`language not loaded: ${language}`);
  return lang;
}
