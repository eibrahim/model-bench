// Imported first by tests that spell paths under /Users/you: config.ts and audit.ts read HOME and BENCH_SOURCE_REPO
// when they load, so these tests behave the same on any machine.
process.env.HOME = '/Users/you';
process.env.BENCH_SOURCE_REPO = '/Users/you/src/source-repo';
delete process.env.BENCH_RUNS_DIR;
