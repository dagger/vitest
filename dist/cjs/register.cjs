'use strict';

var node_module = require('node:module');
require('node:http');
require('node:https');
var node_util = require('node:util');
var telemetry = require('@dagger.io/telemetry');
var api = require('@opentelemetry/api');
var apiLogs = require('@opentelemetry/api-logs');
var incubating = require('@opentelemetry/semantic-conventions/incubating');
var importInTheMiddle = require('import-in-the-middle');

var _documentCurrentScript = typeof document !== 'undefined' ? document.currentScript : null;
/**
 * Actual hook implementation that intercepts @vitest/runner module.
 * This file is imported AFTER the loader is registered.
 */
// The OTLP HTTP exporter imports node:http(s) lazily, on its first export.
// Building a builtin's ESM facade reads every export it has, and http's lazy
// WebSocket loads undici, which needs globalThis.ReadableStream. A test that
// deletes that global (vuejs/core's webStream.spec.ts does) would then make
// the first export after it fail with an unhandled rejection. Load them now,
// while the globals are intact.
const ATTR_UI_BOUNDARY = "dagger.io/ui.boundary";
const STDIO_STREAM_ATTR = "stdio.stream";
const STDIO_STREAM_STDOUT = 1;
const STDIO_STREAM_STDERR = 2;
__prepareLogExporterEnv();
const sdk = new telemetry.OtelSDK();
const tracer = api.trace.getTracer("dagger.io/vitest");
const logger = apiLogs.logs.getLogger("dagger.io/vitest");
const __filesTelemetry = new WeakMap();
const __suitesTelemetry = new WeakMap();
const __testsTelemetry = new WeakMap();
const __PATCHED_CONSOLE_METHOD = Symbol.for("dagger.io/vitest.console.telemetry");
let __emittingConsoleTelemetry = false;
function __prepareLogExporterEnv() {
    if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
        __setEnvIfUnset("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", __logEndpoint(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT));
    }
    __setEnvIfUnset("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? process.env.OTEL_EXPORTER_OTLP_PROTOCOL);
}
function __setEnvIfUnset(name, value) {
    if (process.env[name] === undefined && value !== undefined) {
        process.env[name] = value;
    }
}
function __logEndpoint(endpoint) {
    const logEndpoint = endpoint?.replace(/\/v1\/traces\/?$/, "/v1/logs");
    return logEndpoint !== endpoint ? logEndpoint : undefined;
}
/**
 * Update the testFn of vitest to execute the function inside
 * the test otel context so any span created inside that test
 * will be linked to the right parent span.
 */
function __recordSpansInTest(testFn, getCurrentTest) {
    return new Proxy(testFn, {
        apply(target, thisArg, args) {
            const [testName, fn, timeout] = args;
            if (typeof fn !== "function") {
                return Reflect.apply(target, thisArg, args);
            }
            const wrappedFn = async function () {
                const currentTest = getCurrentTest();
                const testCtx = __testsTelemetry.get(currentTest)?.ctx ?? api.context.active();
                await api.context.with(testCtx, async () => {
                    await fn.apply(this, arguments);
                });
            };
            return Reflect.apply(target, thisArg, [testName, wrappedFn, timeout]);
        },
    });
}
/**
 * Convert a TestError into an Error object.
 */
function __deserializeError(error) {
    if (error instanceof Error) {
        return error;
    }
    const err = new Error(error.message || "Test failed");
    if (error.stack) {
        err.stack = error.stack;
    }
    if (error.name) {
        err.name = error.name;
    }
    return err;
}
function __formatErrorForLog(error) {
    return `${(error.stack || error.message || String(error)).trimEnd()}\n`;
}
/**
 * If the method exist, use a Proxy to call the given function before
 * the method.
 * Else, simply set the given function as method.
 *
 * @param method The method of VitestRunner to extend.
 * @param fn The function that extends the method.
 * @returns The extended method
 */
function extendVitestRunnerMethod(method, fn) {
    if (method === undefined) {
        return fn;
    }
    return new Proxy(method, {
        apply(target, thisArgs, args) {
            fn(...args);
            return Reflect.apply(target, thisArgs, args);
        },
    });
}
function __patchConsoleTelemetry() {
    __patchConsoleMethod("debug", "stdout");
    __patchConsoleMethod("info", "stdout");
    __patchConsoleMethod("log", "stdout");
    __patchConsoleMethod("warn", "stderr");
    __patchConsoleMethod("error", "stderr");
}
function __patchConsoleMethod(method, stream) {
    const current = console[method];
    if (current[__PATCHED_CONSOLE_METHOD]) {
        return;
    }
    const original = current.bind(console);
    const patched = ((...args) => {
        __emitConsoleTelemetry(stream, args);
        return original(...args);
    });
    patched[__PATCHED_CONSOLE_METHOD] = true;
    console[method] = patched;
}
function __emitConsoleTelemetry(stream, args) {
    if (__emittingConsoleTelemetry) {
        return;
    }
    __emittingConsoleTelemetry = true;
    try {
        __emitStdioTelemetry(api.context.active(), stream, `${node_util.format(...args)}\n`);
    }
    finally {
        __emittingConsoleTelemetry = false;
    }
}
function __emitStdioTelemetry(logContext, stream, body) {
    const activeSpan = api.trace.getSpan(logContext);
    if (!activeSpan || !api.isSpanContextValid(activeSpan.spanContext())) {
        return;
    }
    try {
        logger.emit({
            timestamp: Date.now(),
            observedTimestamp: Date.now(),
            severityNumber: stream === "stderr" ? apiLogs.SeverityNumber.ERROR : apiLogs.SeverityNumber.INFO,
            severityText: stream === "stderr" ? "ERROR" : "INFO",
            body,
            attributes: {
                [STDIO_STREAM_ATTR]: stream === "stderr" ? STDIO_STREAM_STDERR : STDIO_STREAM_STDOUT,
            },
            context: logContext,
        });
    }
    catch {
        // Do not let telemetry log emission affect the test run.
    }
}
function __testSpanAttributes(test) {
    return {
        [ATTR_UI_BOUNDARY]: true,
        [incubating.ATTR_TEST_CASE_NAME]: __testCaseName(test),
        [incubating.ATTR_TEST_SUITE_NAME]: __testSuiteName(test.suite ?? test.file),
    };
}
function __testSuiteSpanAttributes(suite) {
    return {
        [ATTR_UI_BOUNDARY]: true,
        [incubating.ATTR_TEST_SUITE_NAME]: __testSuiteName(suite),
        [incubating.ATTR_TEST_SUITE_RUN_STATUS]: incubating.TEST_SUITE_RUN_STATUS_VALUE_IN_PROGRESS,
    };
}
function __testCaseName(test) {
    return `${__testSuiteName(test.suite ?? test.file)}::${test.name}`;
}
function __testSuiteName(suite) {
    const file = suite.file;
    const fileName = file?.name ?? suite.name;
    const names = __suiteNames(suite);
    return [fileName, ...names].join("::");
}
function __suiteNames(suite) {
    const names = [];
    let current = suite;
    while (current && current.filepath === undefined) {
        names.unshift(current.name);
        current = current.suite;
    }
    return names;
}
function __willRunTask(test) {
    return test.mode === "run" || test.mode === "queued";
}
function __testCaseResultStatus(state) {
    if (state === "fail") {
        return incubating.TEST_CASE_RESULT_STATUS_VALUE_FAIL;
    }
    if (state === "skip" || state === "todo") {
        // The semconv package only defines pass/fail well-known values; custom values are allowed.
        return "skipped";
    }
    return incubating.TEST_CASE_RESULT_STATUS_VALUE_PASS;
}
function __testSuiteRunStatus(state) {
    if (state === "fail") {
        return incubating.TEST_SUITE_RUN_STATUS_VALUE_FAILURE;
    }
    if (state === "skip" || state === "todo") {
        return incubating.TEST_SUITE_RUN_STATUS_VALUE_SKIPPED;
    }
    return incubating.TEST_SUITE_RUN_STATUS_VALUE_SUCCESS;
}
function addTelemetryToRunner(runner) {
    // Happen before a test file run.
    // Create an otel context for that file and start a span.
    runner.onBeforeRunFiles = extendVitestRunnerMethod(runner.onBeforeRunFiles, ([file]) => {
        __patchConsoleTelemetry();
        if (!file)
            return;
        // The name is the filepath related to the root dir.
        const filename = file.name;
        const parentCtx = api.context.active();
        const fileSpan = tracer.startSpan(filename, { attributes: __testSuiteSpanAttributes(file) }, parentCtx);
        const fileSpanCtx = api.trace.setSpan(parentCtx, fileSpan);
        const telemetry = { span: fileSpan, ctx: fileSpanCtx };
        __filesTelemetry.set(file, telemetry);
    });
    // Happen after a test file ran.
    // Close the file span, eventually set an error if a test failed in that file.
    runner.onAfterRunFiles = extendVitestRunnerMethod(runner.onAfterRunFiles, ([file]) => {
        if (!file)
            return;
        const fileSpan = __filesTelemetry.get(file)?.span;
        if (fileSpan === undefined)
            return;
        fileSpan.setAttribute(incubating.ATTR_TEST_SUITE_RUN_STATUS, __testSuiteRunStatus(file.result?.state));
        if (file.result?.state === "fail") {
            fileSpan.setStatus({ code: api.SpanStatusCode.ERROR });
        }
        else if (file.result?.state === "pass") {
            fileSpan.setStatus({ code: api.SpanStatusCode.OK });
        }
        fileSpan.end();
    });
    // Happen before a test group start.
    // Look for the suite parent's context, either the file span context
    // or a parent suite.
    // Start a span with that context.
    runner.onBeforeRunSuite = extendVitestRunnerMethod(runner.onBeforeRunSuite, (suite) => {
        if (suite.filepath !== undefined) {
            return;
        }
        let parentCtx = __filesTelemetry.get(suite.file)?.ctx;
        if (suite.suite) {
            parentCtx = __suitesTelemetry.get(suite.suite)?.ctx;
        }
        if (!parentCtx) {
            parentCtx = api.context.active();
        }
        const suiteSpan = tracer.startSpan(suite.name, { attributes: __testSuiteSpanAttributes(suite) }, parentCtx);
        const suiteSpanCtx = api.trace.setSpan(parentCtx, suiteSpan);
        const telemetry = {
            span: suiteSpan,
            ctx: suiteSpanCtx,
        };
        __suitesTelemetry.set(suite, telemetry);
    });
    // Happen a test suite complete.
    // Close the group span, eventually set an error if the suite failed.
    runner.onAfterRunSuite = extendVitestRunnerMethod(runner.onAfterRunSuite, (suite) => {
        const suiteSpan = __suitesTelemetry.get(suite)?.span;
        if (suiteSpan === undefined)
            return;
        suiteSpan.setAttribute(incubating.ATTR_TEST_SUITE_RUN_STATUS, __testSuiteRunStatus(suite.result?.state));
        if (suite.result?.state === "fail") {
            suiteSpan.setStatus({
                code: api.SpanStatusCode.ERROR,
            });
        }
        else if (suite.result?.state === "pass") {
            suiteSpan.setStatus({ code: api.SpanStatusCode.OK });
        }
        suiteSpan.end();
    });
    // Happn before test run.
    // Start a span with the test's name.
    runner.onBeforeRunTask = extendVitestRunnerMethod(runner.onBeforeRunTask, (test) => {
        let parentCtx = __filesTelemetry.get(test.file)?.ctx ?? api.context.active();
        if (test.suite) {
            parentCtx = __suitesTelemetry.get(test.suite)?.ctx ?? parentCtx;
        }
        const testSpan = tracer.startSpan(test.name, { attributes: __testSpanAttributes(test) }, parentCtx);
        // A test Vitest will not run -- test.skip, test.todo, or filtered out by
        // --testNamePattern -- never reaches onAfterRunTask: runSuite's runTest
        // returns right after this hook. Close its span here with the status it
        // would have been given, or it stays open with none and is counted as a
        // pass. The condition mirrors that early return.
        if (!__willRunTask(test)) {
            testSpan.setAttribute(incubating.ATTR_TEST_CASE_RESULT_STATUS, __testCaseResultStatus(test.mode));
            testSpan.end();
            return;
        }
        const testSpanCtx = api.trace.setSpan(parentCtx, testSpan);
        const telemetry = { span: testSpan, ctx: testSpanCtx };
        __testsTelemetry.set(test, telemetry);
    });
    // Happen on test completion.
    // Close the span, eventually set an error if the test failed.
    runner.onAfterRunTask = extendVitestRunnerMethod(runner.onAfterRunTask, (test) => {
        const testTelemetry = __testsTelemetry.get(test);
        const testSpan = testTelemetry?.span;
        if (!testSpan || !testTelemetry)
            return;
        testSpan.setAttribute(incubating.ATTR_TEST_CASE_RESULT_STATUS, __testCaseResultStatus(test.result?.state));
        if (test.result?.state === "fail") {
            const errors = test.result.errors;
            if (errors) {
                for (const error of errors) {
                    const err = __deserializeError(error);
                    testSpan.recordException(err);
                    __emitStdioTelemetry(testTelemetry.ctx, "stderr", __formatErrorForLog(err));
                }
            }
            testSpan.setStatus({
                code: api.SpanStatusCode.ERROR,
                message: "test failed",
            });
        }
        else if (test.result?.state === "pass") {
            testSpan.setStatus({ code: api.SpanStatusCode.OK });
        }
        testSpan.end();
    });
    return runner;
}
// Hook into @vitest/runner to wrap test and describe functions
new importInTheMiddle.Hook(["@vitest/runner"], (exported, _name, _baseDir) => {
    const getCurrentTest = exported.getCurrentTest;
    // Hook in test/it to record spans emitted inside the test.
    if (exported.test && typeof exported.test === "function") {
        const originalTest = exported.test;
        const proto = Object.getPrototypeOf(originalTest);
        exported.test = __recordSpansInTest(originalTest, getCurrentTest);
        // Preserve prototype and properties
        Object.setPrototypeOf(exported.test, proto);
    }
    if (exported.it && typeof exported.it === "function") {
        const originalTest = exported.it;
        const proto = Object.getPrototypeOf(originalTest);
        exported.it = __recordSpansInTest(originalTest, getCurrentTest);
        // Preserve prototype and properties
        Object.setPrototypeOf(exported.it, proto);
    }
    // Hook in startTests to modify the given Vitest runner so it can traces
    // group/test and files.
    if (exported.startTests && typeof exported.startTests === "function") {
        const originalStartTests = exported.startTests;
        const proto = Object.getPrototypeOf(originalStartTests);
        exported.startTests = async function (specs, runner) {
            sdk.start();
            __patchConsoleTelemetry();
            try {
                return await originalStartTests.apply(this, [specs, addTelemetryToRunner(runner)]);
            }
            finally {
                // Let Vitest flush console logs scheduled with queueMicrotask before shutting down.
                await new Promise((resolve) => queueMicrotask(resolve));
                // Shutdown SDK after all tests complete
                await sdk.shutdown();
            }
        };
        Object.setPrototypeOf(exported.startTests, proto);
    }
    // Important: Return the modified exports
    return exported;
});

/**
 * Register module that hooks into Vitest's test and describe functions.
 * Load this file using --import flag.
 *
 * This sets up import-in-the-middle BEFORE any modules are loaded,
 * allowing us to intercept @vitest/runner when it's imported.
 */
// Register the import-in-the-middle hook loader
// This MUST happen before any imports of vitest/runner
node_module.register("import-in-the-middle/hook.mjs", (typeof document === 'undefined' ? require('u' + 'rl').pathToFileURL(__filename).href : (_documentCurrentScript && _documentCurrentScript.tagName.toUpperCase() === 'SCRIPT' && _documentCurrentScript.src || new URL('register.cjs', document.baseURI).href)));
//# sourceMappingURL=register.cjs.map
