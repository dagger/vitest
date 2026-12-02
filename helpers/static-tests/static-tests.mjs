// Static test names: the tests each file's source names, as `vitest list`
// prints them after the file path, read from oxc-parser's AST without running
// Vitest.
//
// Usage: bun static-tests.mjs <root> <files.json> <output.json>
//
// files.json is a JSON array of root-relative paths. The output is a JSON
// array of {file, names}, one per input file in the same order. names lists
// the file's named tests in source order, suites and test joined by " > ",
// then "*" when the file has tests the source does not name, or names none.
//
// A test is named only when its name is a string literal (or a template
// without substitutions) and every scope around it is the file's top level, a
// named suite's callback, or a plain {} block in one of those, with the call
// as its own statement, bare or under await or void. Inside a helper
// function, a callback, an if/else, a loop, try/catch, switch, or a ternary or
// && / || expression, its name and whether it registers at all depend on the
// run. Tests modified by .each, .for or a test.extend fixture, and the tests of
// a suite that is not named, are not named either: such a test adds "*". .skip
// and .todo tests, and the tests of a skipped suite, are not keys; skipIf and
// runIf tests are.
//
// Suites and tests are found under their own names (imported or global),
// under the local names of imports from "vitest" that rename them, and as
// members of a namespace import of "vitest" or of globalThis. Any other
// reference to one of those functions, such as `const t = test` or passing
// `it` to a helper, may register tests the source does not name: it adds
// "*".

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";

const REST = "*";
const SUITES = new Set(["describe", "suite"]);
const TESTS = new Set(["it", "test"]);
const SKIPS = new Set(["skip", "todo"]);
const TABLES = new Set(["each", "for"]);

const LANGS = {
  js: "jsx",
  jsx: "jsx",
  mjs: "jsx",
  cjs: "jsx",
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
};

// Wrappers around an expression that leave its value as it is.
const TRANSPARENT = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

/**
 * The names a file reaches Vitest's suite and test functions by. fns maps a
 * local name to the function it stands for: describe, suite, it and test
 * themselves (imported, or Vitest's globals), and the local names of
 * `import { test as t } from 'vitest'`. namespaces holds the local names of
 * `import * as v from 'vitest'`, whose members v.it and the rest are those
 * functions, and globalThis, for globals reached through it.
 */
function vitestBindings(program) {
  const fns = new Map([...SUITES, ...TESTS].map((n) => [n, n]));
  const namespaces = new Set(["globalThis"]);
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.source.value !== "vitest") continue;
    if (node.importKind === "type") continue;
    for (const spec of node.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier") {
        namespaces.add(spec.local.name);
      } else if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
        const imported = spec.imported.name ?? spec.imported.value;
        if (SUITES.has(imported) || TESTS.has(imported)) fns.set(spec.local.name, imported);
      }
    }
  }
  return { fns, namespaces };
}

/** The Vitest function a namespace member such as v.it names, or null. */
function namespaceMember(node, bindings) {
  if (node.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier") return null;
  if (node.object.type !== "Identifier" || !bindings.namespaces.has(node.object.name)) return null;
  const name = node.property.name;
  return SUITES.has(name) || TESTS.has(name) ? name : null;
}

/**
 * The Vitest call a callee makes, or null: the base function (describe,
 * suite, it or test, under any name bindings gives it) and its modifiers in
 * order, e.g. test.skipIf(cond)(...) gives {fn: "test", mods: ["skipIf"]}.
 * table is set by .each and .for, and by a tagged template table.
 */
function vitestCallee(callee, bindings) {
  const mods = [];
  let table = false;
  let node = callee;
  for (;;) {
    if (node.type === "Identifier") {
      const fn = bindings.fns.get(node.name);
      if (!fn) return null;
      return { fn, mods: mods.reverse(), table };
    }
    const member = namespaceMember(node, bindings);
    if (member) return { fn: member, mods: mods.reverse(), table };
    if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
      mods.push(node.property.name);
      if (TABLES.has(node.property.name)) table = true;
      node = node.object;
    } else if (node.type === "CallExpression") {
      // A modifier that takes arguments before the name: skipIf, runIf,
      // each, for. Its own callee must be a member chain.
      if (node.callee.type !== "MemberExpression") return null;
      node = node.callee;
    } else if (node.type === "TaggedTemplateExpression") {
      // test.each`table`
      table = true;
      node = node.tag;
    } else {
      return null;
    }
  }
}

/** A literal name's value, or null when the name is computed at runtime. */
function literalName(arg) {
  if (!arg) return null;
  if (arg.type === "Literal" && typeof arg.value === "string") return arg.value;
  if (arg.type === "TemplateLiteral" && arg.expressions.length === 0) {
    return arg.quasis[0].value.cooked;
  }
  return null;
}

function isFunction(node) {
  return node && (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression");
}

function staticTests(source, lang) {
  const parsed = parseSync(`file.${lang}`, source, { lang, sourceType: "module", preserveParens: false });
  if (parsed.errors.length > 0) return [REST];
  const bindings = vitestBindings(parsed.program);

  const names = [];
  let rest = false;

  // A Vitest call. scope.ok says whether its position is static.
  function call(node, info, scope) {
    const name = info.table ? null : literalName(node.arguments[0]);
    const named = scope.ok && name !== null && !info.mods.includes("extend");
    const skip = scope.skip || info.mods.some((m) => SKIPS.has(m));

    if (SUITES.has(info.fn)) {
      if (info.table) rest = true;
      const inner = {
        ok: named && !info.table,
        skip,
        path: [...scope.path, name ?? ""],
      };
      for (const arg of node.arguments) {
        if (isFunction(arg)) body(arg, inner);
        else visit(arg, dynamic(scope));
      }
      return;
    }

    if (!named) rest = true;
    else if (!skip) names.push([...scope.path, name].join(" > "));
    // A test inside a test registers at runtime, if at all.
    for (const arg of node.arguments) visit(arg, dynamic(scope));
  }

  function dynamic(scope) {
    return { ok: false, skip: scope.skip, path: scope.path };
  }

  // A function whose body is a suite's callback.
  function body(fn, scope) {
    if (fn.body.type === "BlockStatement") statements(fn.body.body, scope);
    else statement({ type: "ExpressionStatement", expression: fn.body }, scope);
  }

  function statements(list, scope) {
    for (const s of list) statement(s, scope);
  }

  function statement(node, scope) {
    if (node.type === "BlockStatement") {
      statements(node.body, scope);
      return;
    }
    if (node.type === "ExpressionStatement") {
      // `await it(...)` and `void it(...)` (which lint rules against
      // floating promises ask for) still register the call as a statement,
      // as do TypeScript's `it(...) as T`, `satisfies T` and `it(...)!`.
      let expr = node.expression;
      for (;;) {
        if (expr.type === "AwaitExpression") expr = expr.argument;
        else if (expr.type === "UnaryExpression" && expr.operator === "void") expr = expr.argument;
        else if (TRANSPARENT.has(expr.type)) expr = expr.expression;
        else break;
      }
      if (expr.type === "CallExpression") {
        const info = vitestCallee(expr.callee, bindings);
        if (info) {
          call(expr, info, scope);
          return;
        }
      }
    }
    visit(node, dynamic(scope));
  }

  // Any other node: a Vitest call anywhere below it is dynamic.
  function visit(node, scope) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, scope);
      return;
    }
    // Imports are read by vitestBindings, and name nothing that runs.
    if (node.type === "ImportDeclaration") return;
    if (node.type === "CallExpression") {
      const info = vitestCallee(node.callee, bindings);
      if (info) {
        call(node, info, { ...scope, ok: false });
        return;
      }
    }
    if (node.type === "TaggedTemplateExpression" && vitestCallee(node.tag, bindings)) {
      // A tagged template table whose call is not applied here.
      rest = true;
    }
    // A suite or test function referenced other than as the callee of a call
    // read above (const t = test, fn(it), v.test passed along) may register
    // tests under any name, through any binding: they run under "*".
    if (node.type === "Identifier" && (bindings.fns.has(node.name) || bindings.namespaces.has(node.name))) {
      if (node.name !== "globalThis") rest = true;
      return;
    }
    if (node.type === "MemberExpression" && !node.computed) {
      if (namespaceMember(node, bindings)) rest = true;
      // v.expect and the like are not suites or tests; a property name such
      // as obj.test is not a reference to one.
      else if (!(node.object.type === "Identifier" && bindings.namespaces.has(node.object.name))) {
        visit(node.object, scope);
      }
      return;
    }
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end" || key === "range") continue;
      // A non-computed key ({ test: 1 }, class members) names a property.
      if (key === "key" && !node.computed && !node.shorthand) continue;
      visit(node[key], scope);
    }
  }

  statements(parsed.program.body, { ok: true, skip: false, path: [] });

  const unique = [...new Set(names)];
  return rest || unique.length === 0 ? [...unique, REST] : unique;
}

const [root, filesPath, outputPath] = process.argv.slice(2);
const files = JSON.parse(readFileSync(filesPath, "utf8"));
const results = files.map((file) => {
  const lang = LANGS[file.split(".").pop()];
  let names = [REST];
  if (lang) {
    try {
      names = staticTests(readFileSync(join(root, file), "utf8"), lang);
    } catch {
      // Unreadable or unparseable: the whole file runs under the rest key.
    }
  }
  return { file, names };
});
writeFileSync(outputPath, JSON.stringify(results));
