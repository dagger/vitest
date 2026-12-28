// vitest-report gives each selected test check of one shared Vitest run its
// result: a file at <output>/<file index>/<test index>, empty for a pass and
// holding the failure message otherwise. The indices are positions in the
// selection, which the module sorts before writing it, so test names and file
// paths never become file names.
//
// It reads Vitest's JSON report right after the run. When Vitest and every
// check passed it writes the results. Otherwise it prints one bounded report of
// the failures and exits 1: the exec has failed, so the engine does not keep
// the run for another session, and only its output survives. --from-failed
// writes the results from that printed report.
//
// A selected file lists its selected names and its static names (every name
// its source gives a test). The name "*" stands for the file's other tests:
// every test the report shows in the file that is not one of its static
// names.
//
// It runs with node or bun and needs nothing beyond their standard library.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The most kept of one diagnostic.
const diagnosticLimit = 32 << 10;
// The least a diagnostic is cut to before messages are left out altogether.
const minimumCut = 128;
// The engine returns the last 100 KiB of a failed exec's output.
const reportLimit = 90 << 10;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      out[arg.slice(2)] = argv[++i];
    }
  }
  return out;
}

// A text of at most limit bytes of UTF-8, keeping its start or its end, and
// marked when cut. logged says the errors in it are also in a test's log, which
// is never so of Vitest's captured output, the part that keeps its end.
function cut({ text, keep }, limit, logged) {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const where = logged && keep === "start" ? "; the full error is in the test's log in the trace" : "";
  const continuation = (i) => (bytes[i] & 0xc0) === 0x80;
  if (keep === "start") {
    let end = limit;
    while (end > 0 && continuation(end)) end--;
    return `${bytes.subarray(0, end)}\n[rest omitted${where}]`;
  }
  let start = bytes.length - limit;
  while (start < bytes.length && continuation(start)) start++;
  return `[earlier output omitted${where}]\n${bytes.subarray(start)}`;
}

// What a check raises: segments on their own lines. An assertion message keeps
// its start, where it says what failed, and Vitest's output its end. A named
// failure is raised after the check's test name.
function failure(segments, { named = false, logged = false } = {}) {
  return { segments: segments.filter((s) => s.text !== ""), named, logged };
}

const start = (text) => ({ text, keep: "start" });
const end = (text) => ({ text, keep: "end" });

function render(f, limit) {
  return f.segments.map((s) => `${cut(s, limit, f.logged)}\n`).join("");
}

function readOptional(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function joinOutput(stdout, stderr) {
  return [stdout, stderr]
    .map((s) => (s ?? "").trim())
    .filter((s) => s !== "")
    .join("\n");
}

const rest = "*";

// A test's key, built from its parts as the module builds keys from the
// source: its suites' titles and its own, joined by " > ". Vitest before 2
// lists the file's own suite, named "", first; it is no part of the key.
function testName(assertion) {
  const ancestors = [...(assertion.ancestorTitles ?? [])];
  if (ancestors[0] === "") ancestors.shift();
  return [...ancestors, assertion.title].join(" > ");
}

function failureOf(assertion) {
  return `${testName(assertion)} failed\n${(assertion.failureMessages ?? []).join("\n")}`;
}

// The selected checks in rank order: file by file, test by test.
function checks(selection) {
  return selection.flatMap((s, fileIndex) =>
    s.names.map((name, testIndex) => ({ key: `${fileIndex}/${testIndex}`, file: s.file, name })),
  );
}

// summarize returns every selected check in rank order, with its failure, or
// null for a pass.
export function summarize({ report, selection, root, exitCode, stdout, stderr, bail }) {
  const output = end(joinOutput(stdout, stderr));
  const files = new Map();
  for (const s of selection) {
    if (typeof s.file !== "string" || s.file === "") {
      throw new Error(`invalid selected test file ${JSON.stringify(s.file)}`);
    }
    if (files.has(s.file)) throw new Error(`duplicate selected test file ${s.file}`);
    const tests = new Map();
    for (const name of s.names) {
      if (typeof name !== "string" || name === "") {
        throw new Error(`invalid selected test ${JSON.stringify(name)} in ${s.file}`);
      }
      if (tests.has(name)) throw new Error(`duplicate selected test ${name} in ${s.file}`);
      tests.set(name, { failed: false, observed: false, log: [] });
    }
    files.set(s.file, {
      tests,
      statics: new Set(s.statics ?? []),
      seen: false,
      failed: false,
      namedFailure: false,
      messages: [],
      // Failures of the file's unnamed tests when "*" is not selected.
      restFailures: [],
    });
  }

  let anyFailure = false;
  const uncheckedFiles = new Map();
  // Whether every error of the unchecked files is a test's, and so is logged.
  let uncheckedLogged = true;
  for (const result of report?.testResults ?? []) {
    const name = String(result.name ?? "");
    const file = name.startsWith(root) ? name.slice(root.length) : name;
    const assertions = result.assertionResults ?? [];
    const fileFailed = result.status === "failed";
    const failed = assertions.filter((a) => a.status === "failed");
    anyFailure = anyFailure || fileFailed || failed.length > 0;
    const f = files.get(file);
    if (f === undefined) {
      if (fileFailed || failed.length > 0) {
        const messages = uncheckedFiles.get(file) ?? [];
        if (result.message) messages.push(result.message);
        messages.push(...failed.map(failureOf));
        uncheckedLogged = uncheckedLogged && !result.message && failed.length > 0;
        uncheckedFiles.set(file, messages);
      }
      continue;
    }
    // A file runs once per Vitest project that includes it, so it can
    // appear more than once; its results are merged.
    f.seen = true;
    f.failed = f.failed || fileFailed;
    f.namedFailure = f.namedFailure || failed.length > 0;
    if (result.message) f.messages.push(result.message);
    for (const a of assertions) {
      const key = testName(a);
      const isStatic = f.statics.has(key);
      const t = f.tests.get(isStatic ? key : rest);
      if (t === undefined) {
        // A static test that is not selected ran only because the name
        // pattern also matched it: its own check covers it. An unnamed test
        // whose "*" is not selected fails the file's selected checks.
        if (!isStatic && a.status === "failed") f.restFailures.push(failureOf(a));
        continue;
      }
      // Any state counts as observed: a test Vitest skipped (.only elsewhere
      // in the file, skipIf, ctx.skip()) was registered, and passes.
      t.observed = true;
      if (a.status === "failed") {
        t.failed = true;
        t.log.push(isStatic ? (a.failureMessages ?? []).join("\n") : failureOf(a));
      }
    }
  }

  let globalFailure = null;
  if (report === null) {
    globalFailure = failure([start(`vitest wrote no report (exit ${exitCode})`), output]);
  } else if (uncheckedFiles.size > 0) {
    const names = [...uncheckedFiles.keys()].sort();
    const details = names.map((f) => `${f}:\n${uncheckedFiles.get(f).join("\n")}`).join("\n");
    globalFailure = failure(
      [start(`failures in test files without selected test checks: ${names.join(", ")}`), start(details), output],
      { logged: uncheckedLogged },
    );
  } else if (exitCode !== 0 && !anyFailure) {
    // Unhandled errors, a config that fails to load, or no test files found:
    // Vitest exits non-zero with no failing test or file in the report.
    globalFailure = failure([start(`shared vitest command failed (exit ${exitCode})`), output]);
  }

  return checks(selection).map((check) => {
    const { file, name } = check;
    const f = files.get(file);
    const t = f.tests.get(name);
    // Checks that fail the same way share one failure.
    let failed = globalFailure;
    if (failed === null) {
      if (t.failed) {
        failed = failure([start("failed"), start(t.log.join("\n"))], { named: true, logged: true });
      } else if (f.failed && (f.messages.length > 0 || !f.namedFailure)) {
        // The file failed outside its tests: it did not load, or a hook
        // such as afterAll threw.
        f.outside = f.outside ?? failure([
          start(`test file failed outside a selected test check (vitest exit ${exitCode})`),
          start(f.messages.join("\n")),
        ]);
        failed = f.outside;
      } else if (f.restFailures.length > 0) {
        f.unselected = f.unselected ?? failure(
          [
            start(`a test the source does not name failed, and "*" is not selected (vitest exit ${exitCode})`),
            start(f.restFailures.join("\n")),
          ],
          { logged: true },
        );
        failed = f.unselected;
      } else if (t.observed) {
        // passed
      } else if (bail && anyFailure) {
        // --bail stops the run at a reported failure, so later tests do not
        // start. That failure is reported on its own check, not on theirs.
      } else if (!f.seen) {
        failed = failure([start(`did not run: vitest did not run ${file} (exit ${exitCode})`), output], { named: true });
      } else if (name === rest) {
        // "*" passes when no unnamed test failed, even with none observed.
      } else {
        failed = failure([start(`did not run: vitest ran ${file} without it`)], { named: true });
      }
    }
    return { ...check, failure: failed };
  });
}

// compact returns the report of a summary with failures, of at most limit
// bytes. Each distinct message is written once, and runs of failed ranks
// [first, length, message, named] refer to it. Messages are cut to one common
// length until the report fits, then left out, so that every failed check
// stays failed. overflow says even the ranks do not fit.
export function compact(summary, limit = reportLimit) {
  const failed = summary.filter((check) => check.failure !== null).length;
  const build = (textOf) => {
    const rendered = new Map();
    const indexes = new Map();
    const runs = [];
    let size = 0;
    for (let rank = 0; rank < summary.length; rank++) {
      const f = summary[rank].failure;
      if (f === null) continue;
      let text = rendered.get(f);
      if (text === undefined) rendered.set(f, (text = textOf(f)));
      let index = indexes.get(text);
      if (index === undefined) {
        indexes.set(text, (index = indexes.size));
        size += Buffer.byteLength(text);
        if (size > limit) return null;
      }
      const named = f.named ? 1 : 0;
      const last = runs[runs.length - 1];
      if (last && last[0] + last[1] === rank && last[2] === index && last[3] === named) last[1]++;
      else runs.push([rank, 1, index, named]);
    }
    const text = JSON.stringify({ tests: summary.length, failed, texts: [...indexes.keys()], runs });
    return Buffer.byteLength(text) <= limit ? text : null;
  };

  let best = build((f) => render(f, diagnosticLimit));
  let low = minimumCut;
  let high = best === null ? diagnosticLimit - 1 : 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const report = build((f) => render(f, middle));
    if (report === null) {
      high = middle - 1;
    } else {
      best = report;
      low = middle + 1;
    }
  }
  return (
    best ??
    build((f) =>
      f.logged
        ? "failed; the full error is in the test's log in the trace\n"
        : "failed; its message was left out: too much failed to report\n",
    ) ??
    JSON.stringify({ tests: summary.length, overflow: true })
  );
}

// The message of every check from a printed report, or null when the report
// is not a whole and consistent one.
function messagesOf(report, selected) {
  if (report?.tests !== selected.length) return null;
  if (report.overflow === true) return selected.map(() => "too many failed tests to report\n");
  const { failed, texts, runs } = report;
  if (!Array.isArray(texts) || !Array.isArray(runs)) return null;
  const messages = selected.map(() => "");
  let next = 0;
  let count = 0;
  for (const run of runs) {
    if (!Array.isArray(run)) return null;
    const [first, length, index, named] = run;
    if (!Number.isInteger(first) || !Number.isInteger(length) || first < next || length < 1) return null;
    next = first + length;
    if (next > selected.length || typeof texts[index] !== "string") return null;
    count += length;
    for (let rank = first; rank < next; rank++) {
      messages[rank] = named ? `${selected[rank].name} ${texts[index]}` : texts[index];
    }
  }
  return count === failed ? messages : null;
}

// expand returns the message of every selected check, keyed by
// "<file index>/<test index>", from the report a failed run printed. A run
// that printed no usable report fails every check.
export function expand({ text, selection, exitCode, stderr }) {
  const selected = checks(selection);
  let report = null;
  try {
    report = JSON.parse(text);
  } catch {
    report = null;
  }
  let messages = messagesOf(report, selected);
  if (messages === null) {
    const unreadable = render(
      failure([start(`vitest failed (exit ${exitCode}) and its report could not be read`), end((stderr ?? "").trim())]),
      diagnosticLimit,
    );
    messages = selected.map(() => unreadable);
  }
  return new Map(selected.map((check, rank) => [check.key, messages[rank]]));
}

function write(output, results) {
  for (const [key, message] of results) {
    const file = join(output, key);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, message);
  }
}

function main() {
  const opts = args(process.argv.slice(2));
  const selection = JSON.parse(readFileSync(opts.selection, "utf8"));
  const exitCode = Number(opts["exit-code"] ?? 0);
  const stderr = readOptional(opts.stderr);
  if (opts["from-failed"] !== undefined) {
    const text = readFileSync(opts["from-failed"], "utf8");
    write(opts.output, expand({ text, selection, exitCode, stderr }));
    return;
  }
  const text = readOptional(opts.report);
  let report = null;
  if (text !== null) {
    try {
      report = JSON.parse(text);
    } catch {
      report = null;
    }
  }
  const summary = summarize({
    report,
    selection,
    root: opts.root ?? "",
    exitCode,
    stdout: readOptional(opts.stdout),
    stderr,
    bail: opts.bail === "true",
  });
  // Vitest can fail with every selected check passing, as when a test their
  // name pattern also matched fails. The exec fails then too, so those passes
  // travel in the report.
  if (exitCode === 0 && summary.every((check) => check.failure === null)) {
    write(opts.output, summary.map((check) => [check.key, ""]));
  } else {
    process.stdout.write(compact(summary));
    // Not process.exit(), which can drop output still being written.
    process.exitCode = 1;
  }
}

if ((process.argv[1] ?? "").endsWith("vitest-report.mjs")) {
  main();
}
