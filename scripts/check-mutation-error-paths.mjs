#!/usr/bin/env node
// Every mutation call in apps/web/src handles its own error. Run: pnpm lint:mutation-error-paths
// The global MutationCache fallback is generic. The calling screen knows what failed.
//
//  - `useMutation` comes from data/mutation.ts, which tells the global fallback a local handler took
//    the error (otherwise the user gets two toasts).
//  - `.mutate(...)` (or an alias of it) passes options with `onError`.
//  - `.mutateAsync(...)` is inside a try/catch in the same function, or chained into `.catch` / `.then(ok, fail)`.
//  - `.mutate` / `.mutateAsync` passed on uncalled fails, except in a hook dependency list.
//
// Exception: `// error-path: <reason>` on the call's line or the line above, when the failure is handled
// elsewhere (e.g. the promise is returned to a caller that catches it).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { isMainModule } from './is-main-module.mjs'

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const WRAPPER = 'apps/web/src/data/mutation.ts'
const MARKER = /\/\/\s*error-path:\s*(\S.{9,})$/

export function webFiles(root = REPO) {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/web/src'],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString('utf8').split('\0')
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && existsSync(join(root, f)))
}

const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)
  || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n)

const literalHasOnError = (o) => ts.isObjectLiteralExpression(o) && o.properties.some((p) => p.name && p.name.getText() === 'onError')

/**
 * Does the options argument carry `onError`? An object literal is read directly. A bare name
 * (`m.mutate(vars, saved)`) is followed to its `const` declarations in the same file, and every one of
 * them must be an object literal with `onError` (a name declared twice with different shapes fails).
 */
function hasOnError(arg, consts) {
  if (!arg) return false
  if (literalHasOnError(arg)) return true
  if (ts.isIdentifier(arg)) {
    const decls = consts.get(arg.text) ?? []
    return decls.length > 0 && decls.every((init) => literalHasOnError(init))
  }
  return false
}

/** Is `node` inside the try block of a try/catch, without crossing a function boundary? */
function insideTry(node) {
  let child = node
  for (let p = node.parent; p; child = p, p = p.parent) {
    if (isFn(p)) return false
    if (ts.isTryStatement(p) && p.tryBlock === child && p.catchClause) return true
  }
  return false
}

/** Walk up from a promise-valued expression through `.then(x)` / `.finally(x)` / `await` / parens to a `.catch(` or `.then(ok, fail)`. */
function chainedCatch(expr) {
  let cur = expr
  for (;;) {
    const p = cur.parent
    if (!p) return false
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) { cur = p; continue }
    if (ts.isPropertyAccessExpression(p) && p.expression === cur && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      const name = p.name.text
      if (name === 'catch') return true
      if (name === 'then' && p.parent.arguments.length >= 2) return true
      if (name === 'then' || name === 'finally') { cur = p.parent; continue }
      return false
    }
    return false
  }
}

/** Is the call's promise awaited (or gathered by Promise.all/allSettled) inside a try/catch? */
function caughtByTry(call) {
  if (insideTry(call)) return true
  return false
}

/**
 * Check one file. Returns { calls, ok, marked, problems: [{ line, why, text }], tanstackImport: boolean }.
 */
export function judgeSource(text, file = 'x.tsx') {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const lines = text.split('\n')
  const problems = []
  let calls = 0; let ok = 0; let marked = 0
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const markerAt = (n) => {
    const l = lineOf(n)
    for (const i of [l - 1, l - 2]) {
      const m = (lines[i] ?? '').match(MARKER)
      if (m) return m[1]
    }
    return null
  }

  // Aliases: `const x = m.mutate`, `const { mutate: x } = useFoo()`, `const { mutateAsync } = useFoo()`.
  const alias = new Map() // name -> 'mutate' | 'mutateAsync'
  const consts = new Map() // name -> initializers of every declaration of that name in the file
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name)) consts.set(n.name.text, [...(consts.get(n.name.text) ?? []), n.initializer])
      if (ts.isIdentifier(n.name) && ts.isPropertyAccessExpression(n.initializer) && ['mutate', 'mutateAsync'].includes(n.initializer.name.text)) {
        alias.set(n.name.text, n.initializer.name.text)
      }
      if (ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) {
          const prop = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf)
          if ((prop === 'mutate' || prop === 'mutateAsync') && ts.isIdentifier(el.name)) alias.set(el.name.text, prop)
        }
      }
    }
    ts.forEachChild(n, collect)
  }
  collect(sf)

  let tanstackImport = false
  const judgeCall = (call, which) => {
    calls++
    const m = markerAt(call)
    if (m) { marked++; return }
    if (which === 'mutate') {
      if (hasOnError(call.arguments[1], consts)) { ok++; return }
      problems.push({ line: lineOf(call), why: 'mutate(...) without an onError: pass { onError } (problemToast(t, "<context key>") words it), or mark "// error-path: <reason>"', text: lines[lineOf(call) - 1].trim() })
      return
    }
    if (chainedCatch(call) || caughtByTry(call)) { ok++; return }
    problems.push({ line: lineOf(call), why: 'mutateAsync(...) whose rejection is not caught here: wrap it in try/catch or chain .catch(...), or mark "// error-path: <reason>"', text: lines[lineOf(call) - 1].trim() })
  }

  const visit = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === '@tanstack/react-query') {
      const named = n.importClause?.namedBindings
      if (named && ts.isNamedImports(named) && named.elements.some((e) => (e.propertyName ?? e.name).text === 'useMutation')) tanstackImport = true
    }
    if (ts.isCallExpression(n)) {
      const c = n.expression
      if (ts.isPropertyAccessExpression(c) && ['mutate', 'mutateAsync'].includes(c.name.text)) judgeCall(n, c.name.text)
      else if (ts.isIdentifier(c) && alias.has(c.text)) judgeCall(n, alias.get(c.text))
    } else if (ts.isPropertyAccessExpression(n) && ['mutate', 'mutateAsync'].includes(n.name.text)) {
      const p = n.parent
      const called = ts.isCallExpression(p) && p.expression === n
      const aliased = ts.isVariableDeclaration(p) && p.initializer === n
      const depList = ts.isArrayLiteralExpression(p)
      if (!called && !aliased && !depList) {
        calls++
        if (markerAt(n)) marked++
        else problems.push({ line: lineOf(n), why: `.${n.name.text} handed on uncalled: it cannot carry an error path; wrap it in a call with onError/catch, or mark "// error-path: <reason>"`, text: lines[lineOf(n) - 1].trim() })
      }
    } else if (ts.isIdentifier(n) && alias.has(n.text)) {
      const p = n.parent
      const declared = (ts.isBindingElement(p) && p.name === n) || (ts.isVariableDeclaration(p) && p.name === n)
      const called = ts.isCallExpression(p) && p.expression === n
      const depList = ts.isArrayLiteralExpression(p)
      const propName = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isBindingElement(p) && p.propertyName === n)
      if (!declared && !called && !depList && !propName) {
        calls++
        if (markerAt(n)) marked++
        else problems.push({ line: lineOf(n), why: `${n.text} (a ${alias.get(n.text)} alias) handed on uncalled: it cannot carry an error path; mark "// error-path: <reason>" if its caller handles the failure`, text: lines[lineOf(n) - 1].trim() })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { calls, ok, marked, problems, tanstackImport }
}

/**
 * Files with a known number of flagged calls. The count must match exactly, so an entry can neither go
 * stale nor absorb a new call.
 */
export const PENDING = {}

export function run(root = REPO, pending = PENDING) {
  const files = webFiles(root)
  const problems = []
  const deferred = []
  let calls = 0; let ok = 0; let marked = 0; let wrapperSeen = false
  for (const f of files) {
    const r = judgeSource(readFileSync(join(root, f), 'utf8'), f)
    if (f === WRAPPER) { wrapperSeen = r.tanstackImport; continue } // the wrapper's own mutate/mutateAsync only forward, so they are not counted
    calls += r.calls; ok += r.ok; marked += r.marked
    const owed = pending[f]
    if (owed) {
      if (r.problems.length !== owed.count) problems.push(`${f}: PENDING says ${owed.count} silent call(s), the file has ${r.problems.length}; update or remove the entry (${owed.why})`)
      else { deferred.push(`${f}: ${owed.count} (${owed.why})`); continue }
    }
    for (const p of r.problems) problems.push(`${f}:${p.line}: ${p.why}\n    ${p.text}`)
    if (r.tanstackImport) problems.push(`${f}: imports useMutation from @tanstack/react-query; import it from data/mutation (the claiming wrapper) so a local handler silences the global fallback`)
  }
  for (const f of Object.keys(pending)) if (!files.includes(f)) problems.push(`${f}: listed in PENDING but not in the tree; remove the entry`)
  if (!wrapperSeen) problems.push(`${WRAPPER} no longer wraps TanStack's useMutation, so nothing claims a locally handled error`)
  if (files.length < 200) problems.push(`only ${files.length} apps/web/src file(s) scanned (minimum 200); the file walk is broken`)
  if (calls < 150) problems.push(`only ${calls} mutation call(s) found (minimum 150); the parser is finding nothing`)
  const lines = [`scanned ${files.length} apps/web/src file(s); ${calls} mutation call(s): ${ok} with their own error path, ${marked} marked "error-path:", ${problems.length} problem(s)`,
    ...deferred.map((d) => `pending: ${d}`)]
  return { ok: problems.length === 0, problems, lines, counts: { files: files.length, calls, ok, marked } }
}

if (isMainModule(import.meta.url)) {
  const r = run()
  for (const l of r.lines) console.log(l)
  if (!r.ok) {
    for (const p of r.problems) console.error(`FAIL: ${p}`)
    process.exit(1)
  }
  console.log('OK: every mutation in apps/web/src states its error path.')
}
