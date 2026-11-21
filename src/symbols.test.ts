import assert from "node:assert/strict";
import { test } from "node:test";

import { changedLines, kotlinDeclarations, touchedDeclarations } from "./symbols.js";

const SOURCE = `package com.toolshed.account

import java.util.UUID

const val LIMIT = 3

fun String.shout(): String = uppercase()

interface Closable {
    fun close()
}

class Account(val id: UUID) : Closable {
    val loans = mutableListOf<String>()

    override fun close() {
        val local = 1
        fun inner() {}
        loans.clear()
    }

    class Statement {
        fun total(): Int = 0
    }

    companion object {
        fun open(): Account = Account(UUID.randomUUID())
    }
}

object Registry {
    fun find(id: UUID): Account? = null
}
`;

test("kotlinDeclarations: classes, objects, functions and properties by their SCIP-form id; nothing local", async () => {
  const { declarations, partial } = await kotlinDeclarations(SOURCE, "src/main/kotlin/com/toolshed/account/Account.kt");
  assert.equal(partial, false);
  assert.deepEqual(declarations.map((d) => d.id), [
    "com/toolshed/account/AccountKt#LIMIT.",
    "com/toolshed/account/AccountKt#shout().",
    "com/toolshed/account/Closable#",
    "com/toolshed/account/Closable#close().",
    "com/toolshed/account/Account#",
    "com/toolshed/account/Account#loans.",
    "com/toolshed/account/Account#close().",
    "com/toolshed/account/Account#Statement#",
    "com/toolshed/account/Account#Statement#total().",
    "com/toolshed/account/Account#Companion#",
    "com/toolshed/account/Account#Companion#open().",
    "com/toolshed/account/Registry#",
    "com/toolshed/account/Registry#find(UUID).",
  ]);
  const handlers = await kotlinDeclarations("package p\nclass P {\n  fun on(event: ToolAdded) {}\n  fun on(event: ToolRetired, at: Map<String, Instant> = emptyMap()) {}\n}\n", "P.kt");
  assert.deepEqual(handlers.declarations.map((d) => d.id), ["p/P#", "p/P#on(ToolAdded).", "p/P#on(ToolRetired,Map<String,Instant>)."], "overloads are told apart by their parameter types");
  const close = declarations.find((d) => d.id === "com/toolshed/account/Account#close().")!;
  assert.deepEqual(close, { id: close.id, name: "close", kind: "function", lines: [16, 20], within: "com/toolshed/account/Account#" });
  assert.equal(declarations.find((d) => d.name === "Registry")!.kind, "object");
});

test("kotlinDeclarations: a file the parser cannot fully read still gives what it can, marked partial", async () => {
  const { declarations, partial } = await kotlinDeclarations("package a\nclass A {\n  fun ok() {}\n  fun broken( {\n}\nfun after() {}\n", "A.kt");
  assert.equal(partial, true);
  assert.ok(declarations.some((d) => d.id === "a/A#ok()."));
});

test("changedLines: the new side of each hunk; a pure removal keeps its place; a deleted file is left out", () => {
  const diff = [
    "diff --git a/src/A.kt b/src/A.kt",
    "--- a/src/A.kt",
    "+++ b/src/A.kt",
    "@@ -3 +3,2 @@ class A",
    "@@ -10,2 +11,0 @@",
    "@@ -20,0 +20 @@",
    "diff --git a/src/Gone.kt b/src/Gone.kt",
    "--- a/src/Gone.kt",
    "+++ /dev/null",
    "@@ -1,5 +0,0 @@",
  ].join("\n");
  assert.deepEqual([...changedLines(diff)], [["src/A.kt", [[3, 4], [11, 12], [20, 20]]]]);
});

test("touchedDeclarations: a changed body is the function's; a changed header or a new member is the class's", async () => {
  const { declarations } = await kotlinDeclarations(SOURCE, "Account.kt");
  const ids = (ranges: Array<[number, number]>) => touchedDeclarations(declarations, ranges).map((d) => d.id);
  assert.deepEqual(ids([[19, 19]]), ["com/toolshed/account/Account#close()."]);
  assert.deepEqual(ids([[13, 13]]), ["com/toolshed/account/Account#"]);
  assert.deepEqual(ids([[23, 23], [32, 32]]), ["com/toolshed/account/Account#Statement#total().", "com/toolshed/account/Registry#find(UUID)."]);
  assert.deepEqual(ids([[3, 3]]), [], "an import is nobody's");
  assert.equal(ids([[1, 40]]).length, declarations.length, "a new file touches everything in it");
});
