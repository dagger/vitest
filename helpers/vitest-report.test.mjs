// Run with `node --test helpers/vitest-report.test.mjs`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compact, expand, summarize } from "./vitest-report.mjs";

const root = "/src/";

// A selection of one file, t.test.js, holding the named tests.
const selectionOf = (names) => [{ file: "t.test.js", names, statics: names }];

const names = (count) => Array.from({ length: count }, (_, i) => `t${String(i).padStart(5, "0")}`);

// The summary of a run of t.test.js in which message(name) is what each test
// failed with, or null for a pass.
function run(tests, message, extra = {}) {
  const assertionResults = tests.map((title) => {
    const failed = message(title);
    return { ancestorTitles: [], title, status: failed === null ? "passed" : "failed", failureMessages: failed === null ? [] : [failed] };
  });
  const status = assertionResults.some((a) => a.status === "failed") ? "failed" : "passed";
  const selection = selectionOf(tests);
  const summary = summarize({
    report: { testResults: [{ name: `${root}t.test.js`, status, message: "", assertionResults }] },
    selection,
    root,
    exitCode: status === "failed" ? 1 : 0,
    stdout: "",
    stderr: "",
    bail: false,
    ...extra,
  });
  return { selection, summary };
}

// Every check's message after a failed run's report is read back, in rank order.
function readBack({ selection, summary }, limit) {
  const text = compact(summary, limit);
  if (limit !== undefined) assert.ok(Buffer.byteLength(text) <= limit, `report of ${Buffer.byteLength(text)} bytes`);
  const messages = expand({ text, selection, exitCode: 1, stderr: "" });
  return { text, messages: summary.map((check) => messages.get(check.key)) };
}

test("each check reads back its own result", () => {
  const ran = run(["a", "b", "c", "d"], (name) => (name === "b" || name === "d" ? `boom ${name}` : null));
  assert.deepEqual(readBack(ran).messages, ["", "b failed\nboom b\n", "", "d failed\nboom d\n"]);
});

test("a message many checks share is written once", () => {
  const tests = names(100);
  const { text, messages } = readBack(run(tests, () => "x".repeat(1000)));
  assert.ok(Buffer.byteLength(text) < 1500, `report of ${Buffer.byteLength(text)} bytes`);
  assert.equal(messages[99], `t00099 failed\n${"x".repeat(1000)}\n`);
});

test("a failure outside the tests reaches every check", () => {
  const selection = selectionOf(["a", "b"]);
  const summary = summarize({ report: null, selection, root, exitCode: 137, stdout: "", stderr: "killed", bail: false });
  assert.deepEqual(readBack({ selection, summary }).messages, Array(2).fill("vitest wrote no report (exit 137)\nkilled\n"));
});

test("an assertion message keeps its start and vitest's output its end", () => {
  const long = `STARTS ${"é".repeat(40_000)} ENDS`;
  const [failed] = readBack(run(["a"], () => long)).messages;
  assert.match(failed, /^a failed\nSTARTS é/);
  assert.match(failed, /é\n\[rest omitted; the full error is in the test's log in the trace\]\n$/);
  assert.doesNotMatch(failed, /ENDS|\ufffd/);

  const selection = selectionOf(["a"]);
  const summary = summarize({ report: null, selection, root, exitCode: 1, stdout: long, stderr: "", bail: false });
  const [global] = readBack({ selection, summary }).messages;
  assert.match(global, /^vitest wrote no report \(exit 1\)\n\[earlier output omitted\]\né/);
  assert.match(global, / ENDS\n$/);
  assert.doesNotMatch(global, /STARTS|\ufffd|test's log/);
});

test("many different messages are cut to fit, and every failure stays", () => {
  const tests = names(300);
  const ran = run(tests, (name) => (name.endsWith("7") ? null : `${name} broke: ${"y".repeat(2000)}`));
  const { messages } = readBack(ran, 90 << 10);
  for (const [rank, name] of tests.entries()) {
    if (name.endsWith("7")) assert.equal(messages[rank], "");
    else assert.ok(messages[rank].startsWith(`${name} failed\n${name} broke: yyy`), messages[rank].slice(0, 80));
  }
  assert.match(messages[0], /test's log in the trace\]\n$/);
});

test("messages that cannot fit are left out, saying where to find them", () => {
  const tests = names(2000);
  const { messages } = readBack(run(tests, (name) => `${name} ${"z".repeat(500)}`), 90 << 10);
  assert.equal(messages[1999], "t01999 failed; the full error is in the test's log in the trace\n");

  // A file that did not load has no test log to point at.
  const selection = tests.map((name) => ({ file: `${name}.test.js`, names: [name], statics: [name] }));
  const summary = summarize({
    report: {
      testResults: tests.map((name) => ({ name: `${root}${name}.test.js`, status: "failed", message: `cannot load ${name} ${"w".repeat(500)}`, assertionResults: [] })),
    },
    selection,
    root,
    exitCode: 1,
    stdout: "",
    stderr: "",
    bail: false,
  });
  const unloaded = readBack({ selection, summary }, 90 << 10).messages[0];
  assert.equal(unloaded, "failed; its message was left out: too much failed to report\n");
});

test("a report too large for even its ranks fails every check", () => {
  const ran = run(names(100), (name) => (Number(name.slice(1)) % 2 ? "no" : null));
  const { messages } = readBack(ran, 200);
  assert.deepEqual(messages, Array(100).fill("too many failed tests to report\n"));
});

// Runs the shared run's script as the module does, with a command standing in
// for Vitest that writes report and exits with code, and reads the results as
// the module does: from the run's files, or from what a failed one printed.
function script(selection, assertionResults, code) {
  const dir = mkdtempSync(join(tmpdir(), "vitest-run-"));
  const path = (name) => join(dir, name);
  for (const name of ["vitest-run.sh", "vitest-report.mjs"]) {
    copyFileSync(new URL(name, import.meta.url), path(name));
  }
  const status = assertionResults.some((a) => a.status === "failed") ? "failed" : "passed";
  writeFileSync(path("selection.json"), JSON.stringify(selection));
  writeFileSync(path("fake.json"), JSON.stringify({ testResults: [{ name: `${root}t.test.js`, status, message: "", assertionResults }] }));
  mkdirSync(path("out"));
  const fake = ["sh", "-c", `cp "$1" "$2"; exit ${code}`, "sh", path("fake.json"), path("out/report.json")];
  const ran = spawnSync("sh", [path("vitest-run.sh"), root, "false", path("out"), ...fake], { encoding: "utf8" });
  let results = path("out/results");
  if (ran.status !== 0) {
    results = path("read");
    writeFileSync(path("failed.json"), ran.stdout);
    const read = spawnSync(
      process.execPath,
      [path("vitest-report.mjs"), "--from-failed", path("failed.json"), "--selection", path("selection.json"), "--exit-code", String(ran.status), "--output", results],
      { encoding: "utf8" },
    );
    assert.equal(read.status, 0, read.stderr);
  }
  const messages = selection.flatMap((s, file) => s.names.map((_, test) => readFileSync(join(results, `${file}/${test}`), "utf8")));
  return { status: ran.status, messages };
}

test("a run that failed with every selected check passing passes them", () => {
  // Vitest exits non-zero when a test the selection's name pattern also
  // matched fails, though it has no check in this run.
  const selection = [{ file: "t.test.js", names: ["a"], statics: ["a", "other"] }];
  const passed = { ancestorTitles: [], title: "a", status: "passed" };
  const other = { ancestorTitles: [], title: "other", status: "failed", failureMessages: ["no"] };
  assert.deepEqual(script(selection, [passed, other], 1), { status: 1, messages: [""] });
  assert.deepEqual(script(selection, [passed], 0), { status: 0, messages: [""] });
});

test("a report that is not whole fails every check", () => {
  const ran = run(["a", "b"], (name) => (name === "a" ? "no" : null));
  const text = compact(ran.summary);
  const broken = [
    "",
    text.slice(0, -1),
    "... output truncated ..." + text.slice(10),
    JSON.stringify({ ...JSON.parse(text), tests: 3 }),
    JSON.stringify({ ...JSON.parse(text), failed: 2 }),
    JSON.stringify({ ...JSON.parse(text), texts: [] }),
    JSON.stringify({ ...JSON.parse(text), runs: [[1, 2, 0, 1]] }),
  ];
  for (const report of broken) {
    const messages = expand({ text: report, selection: ran.selection, exitCode: 1, stderr: "helper crashed" });
    assert.deepEqual([...messages.values()], Array(2).fill("vitest failed (exit 1) and its report could not be read\nhelper crashed\n"), report);
  }
});
