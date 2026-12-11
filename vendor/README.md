# vendor

Files percheron ships as they are, not built from this repository.

| File | What | From | Licence |
|---|---|---|---|
| `tree-sitter-kotlin.wasm` | The Kotlin grammar for tree-sitter, built to WebAssembly. `src/symbols.ts` loads it with the `web-tree-sitter` package (0.26.3) to read declarations from Kotlin source. | npm `@tree-sitter-grammars/tree-sitter-kotlin` 1.1.0, the file of the same name in the package. Source: https://github.com/tree-sitter-grammars/tree-sitter-kotlin | MIT, copyright (c) 2024 Amaan Qureshi. The notice is `tree-sitter-kotlin.LICENSE`, copied from the same package. |

It is kept here, not installed from npm, because the npm package runs a native build when
it is installed, which the controller image has no compiler for. To update it: install the
package somewhere with `--ignore-scripts`, copy the file, and run `npm test` (the symbol
tests parse real Kotlin). The grammar and `web-tree-sitter` must agree on the grammar
format, so update them together.
