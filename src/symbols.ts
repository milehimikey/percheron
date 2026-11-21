/**
 * The code a node's change touched, by name: the declarations (classes,
 * objects, functions, properties) whose own lines a diff changed.
 *
 * This reads syntax only (tree-sitter), not types. It needs no build, so it
 * works on a branch that does not compile, and it says nothing about who calls
 * what. A symbol's id follows the SCIP form for its language
 * (`com/toolshed/account/Account#close().`), with one difference: a function
 * carries its parameter types as written (`on(ToolAdded).`) where SCIP numbers
 * overloads. Event handlers are all called `on` or `handle`, and a number that
 * changes when a handler is added above would join nothing. Kotlin only so far.
 * (A full SCIP index was the first choice; its Kotlin indexer does not support
 * Kotlin 2, tried 2026-11-21.)
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type SymbolKind = "class" | "object" | "function" | "property";

export interface Declaration {
  /** The descriptor: package, then each enclosing declaration, then this one. */
  id: string;
  name: string;
  kind: SymbolKind;
  /** First and last line, 1-based, both included. */
  lines: [number, number];
  /** The id of the declaration this one is written inside, when there is one. */
  within?: string;
}

/** A run of lines, 1-based, both ends included. */
export type LineRange = [number, number];

interface SyntaxNode {
  type: string;
  text: string;
  startPosition: { row: number };
  endPosition: { row: number };
  namedChildren: Array<SyntaxNode | null>;
  childForFieldName(name: string): SyntaxNode | null;
}
interface KotlinParser {
  parse(source: string): { rootNode: SyntaxNode; delete?: () => void } | null;
}

let kotlin: Promise<KotlinParser> | undefined;

/** Where the grammar is: `vendor/` beside `src/` or `dist/`. */
function grammarPath(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    const candidate = join(dir, "vendor", "tree-sitter-kotlin.wasm");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error("symbols: vendor/tree-sitter-kotlin.wasm was not found beside percheron's code");
}

async function kotlinParser(): Promise<KotlinParser> {
  return (kotlin ??= (async () => {
    // Loaded by name at run time: the library's own type declarations need a browser-side type this project does not have.
    const library: string = "web-tree-sitter";
    const { Parser, Language } = (await import(library)) as {
      Parser: { init(): Promise<void>; new (): KotlinParser & { setLanguage(language: unknown): void } };
      Language: { load(path: string): Promise<unknown> };
    };
    await Parser.init();
    const parser = new Parser();
    parser.setLanguage(await Language.load(grammarPath()));
    return parser;
  })());
}

/** The languages `declarations` reads, by the name a spec uses and the file endings it covers. */
export const SYMBOL_LANGUAGES: Record<string, string[]> = { kotlin: [".kt"] };

/**
 * The declarations in one Kotlin file. Local declarations (inside a function
 * body or an initializer) are not listed: a change there belongs to the
 * function. `partial` says the parser met something it could not read and
 * recovered; what it lists is still right, and something may be missing.
 */
export async function kotlinDeclarations(source: string, path: string): Promise<{ declarations: Declaration[]; partial: boolean }> {
  const parser = await kotlinParser();
  const tree = parser.parse(source);
  if (!tree) return { declarations: [], partial: true };
  const root = tree.rootNode;
  let pkg = "";
  let partial = false;
  const out: Declaration[] = [];
  // Kotlin compiles a file's top-level functions and properties into a class named after the file.
  const fileClass = `${(path.split("/").pop() ?? path).replace(/\.kts?$/, "").replace(/[^\w$]/g, "_")}Kt#`;
  const name = (n: SyntaxNode): string | undefined => {
    const direct = n.childForFieldName("name");
    if (direct) return direct.text;
    if (n.type === "property_declaration") {
      const variable = n.namedChildren.find((c) => c?.type === "variable_declaration");
      return variable?.namedChildren.find((c) => c?.type === "identifier")?.text;
    }
    // Inside a region the parser could not read, a declaration's name is still its first identifier.
    return n.namedChildren.find((c) => c?.type === "identifier" || c?.type === "simple_identifier")?.text;
  };
  /** A function's parameter types as written, without names, defaults or spaces. */
  const parameters = (n: SyntaxNode): string => {
    const list = n.namedChildren.find((c) => c?.type === "function_value_parameters");
    if (!list) return "";
    return list.namedChildren
      .filter((c): c is SyntaxNode => c?.type === "parameter")
      .map((p) => {
        const type = p.namedChildren.filter((c): c is SyntaxNode => !!c && c.type !== "identifier" && c.type !== "simple_identifier" && c.type !== "parameter_modifiers" && c.type !== "modifiers")[0];
        return (type?.text ?? "").replace(/\s+/g, "");
      })
      .join(",");
  };
  const add = (n: SyntaxNode, kind: SymbolKind, label: string, owner: string | undefined): string => {
    const base = owner ?? (kind === "function" || kind === "property" ? `${pkg}${fileClass}` : pkg);
    const id = kind === "function" ? `${base}${label}(${parameters(n)}).` : kind === "property" ? `${base}${label}.` : `${base}${label}#`;
    out.push({ id, name: label, kind, lines: [n.startPosition.row + 1, n.endPosition.row + 1], ...(owner ? { within: owner } : {}) });
    return id;
  };
  const visit = (n: SyntaxNode, owner: string | undefined): void => {
    for (const c of n.namedChildren) {
      if (!c) continue;
      switch (c.type) {
        case "package_header":
          pkg = `${c.namedChildren.find((x) => x?.type === "qualified_identifier" || x?.type === "identifier")?.text.replace(/\s+/g, "").replace(/\./g, "/") ?? ""}/`;
          if (pkg === "/") pkg = "";
          break;
        case "class_declaration":
        case "object_declaration":
        case "companion_object": {
          const label = name(c) ?? (c.type === "companion_object" ? "Companion" : undefined);
          if (!label) { visit(c, owner); break; }
          visit(c, add(c, c.type === "class_declaration" ? "class" : "object", label, owner));
          break;
        }
        case "function_declaration": {
          const label = name(c);
          if (label) add(c, "function", label, owner);
          break; // what is declared inside a function is the function's
        }
        case "property_declaration": {
          const label = name(c);
          if (label) add(c, "property", label, owner);
          break;
        }
        case "ERROR":
          partial = true;
          visit(c, owner);
          break;
        case "class_body":
        case "enum_class_body":
          visit(c, owner);
          break;
        default:
          break; // an initializer, a constructor, an import: nothing declared by name here
      }
    }
  };
  visit(root, undefined);
  tree.delete?.();
  return { declarations: out, partial };
}

/**
 * The lines a diff added or changed, per file, as they stand after the
 * change. Reads `git diff --unified=0`. A hunk that only removed lines counts
 * as the line it was removed at and the one after, so the declaration it was
 * removed from is still found. A deleted file has no lines and is left out.
 */
export function changedLines(diff: string): Map<string, LineRange[]> {
  const files = new Map<string, LineRange[]>();
  let current: LineRange[] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim();
      current = undefined;
      if (path !== "/dev/null") {
        const clean = path.replace(/^"?b\//, "").replace(/"$/, "");
        current = files.get(clean) ?? [];
        files.set(clean, current);
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !current) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    current.push(count === 0 ? [Math.max(start, 1), start + 1] : [start, start + count - 1]);
  }
  return files;
}

/**
 * The declarations a change touched: those with a changed line that is theirs
 * and not a declaration's written inside them. A changed function body is the
 * function's change, not also its class's; a changed class header, or a new
 * member, is the class's.
 */
export function touchedDeclarations(declarations: Declaration[], changed: LineRange[]): Declaration[] {
  if (changed.length === 0) return [];
  const children = new Map<string, Declaration[]>();
  for (const d of declarations) if (d.within) children.set(d.within, [...(children.get(d.within) ?? []), d]);
  const hits = (from: number, to: number) => changed.some(([a, b]) => a <= to && b >= from);
  return declarations.filter((d) => {
    // Its own lines: its range with each child's range taken out.
    let from = d.lines[0];
    for (const c of (children.get(d.id) ?? []).slice().sort((x, y) => x.lines[0] - y.lines[0])) {
      if (c.lines[0] > from && hits(from, c.lines[0] - 1)) return true;
      from = Math.max(from, c.lines[1] + 1);
    }
    return from <= d.lines[1] && hits(from, d.lines[1]);
  });
}
