const USAGE = 'usage: bench <command> [args]\n  kit-check <ID>\n  plan <ID>\n  run <ID> <coder> <rep> [--attempt n]\n  langfuse-push <runId>\n  reaudit <runId> [--dry-run]\n  rescore <runId> [--dry-run]\n  batch init --tickets a,b [--coders x,y] [--reps n]\n  batch run [--only <ticket>]\n  status\n  report [--out <path>]\n  rank prepare\n  rank record <ticket> "<order, best first, e.g. C>A>D>B>" (quoted)\n';

const [cmd, ...args] = process.argv.slice(2);
switch (cmd) {
  case 'kit-check': {
    if (!args[0]) { process.stderr.write(USAGE); process.exit(2); }
    const { kitCheck } = await import('./kitcheck.ts');
    console.log(JSON.stringify(await kitCheck(args[0]), null, 2));
    break;
  }
  case 'plan': {
    if (!args[0]) { process.stderr.write(USAGE); process.exit(2); }
    const { makePlan } = await import('./plan.ts');
    console.log(JSON.stringify(makePlan(args[0]), null, 2));
    break;
  }
  case 'run': {
    const { parseArgs } = await import('node:util');
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { attempt: { type: 'string', default: '1' } } });
    const [id, coder, rep] = positionals;
    if (!id || !coder || !Number(rep) || !Number(values.attempt)) { process.stderr.write(USAGE); process.exit(2); }
    const { runOne } = await import('./run.ts');
    const r = await runOne({ ticket: id, coder: coder as import('./config.ts').CoderId, rep: Number(rep), attempt: Number(values.attempt) });
    console.log(JSON.stringify({ runId: r.runId, outcome: r.outcome, voidReasons: r.voidReasons, hidden: r.hidden && `${r.hidden.passed}/${r.hidden.total}`, rounds: r.rounds, wallMs: r.wallMs, coderMs: r.coderMs }, null, 2));
    break;
  }
  case 'langfuse-push': {
    if (!args[0]) { process.stderr.write(USAGE); process.exit(2); }
    const { pushRun } = await import('./langfuse.ts');
    const { PATHS } = await import('./config.ts');
    console.log(await pushRun(`${PATHS.runsDir}/${args[0]}`));
    break;
  }
  case 'reaudit': {
    const { parseArgs } = await import('node:util');
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { 'dry-run': { type: 'boolean' } } });
    if (!positionals[0]) { process.stderr.write(USAGE); process.exit(2); }
    const { reaudit } = await import('./run.ts');
    const r = await reaudit(positionals[0], { dryRun: values['dry-run'] });
    console.log(r.line);
    if (r.rec.outcome === 'VOID') process.exit(1);
    break;
  }
  case 'rescore': {
    const { parseArgs } = await import('node:util');
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { 'dry-run': { type: 'boolean' } } });
    if (!positionals[0]) { process.stderr.write(USAGE); process.exit(2); }
    const { rescore } = await import('./run.ts');
    console.log((await rescore(positionals[0], { dryRun: values['dry-run'] })).line);
    break;
  }
  case 'batch': {
    const { parseArgs } = await import('node:util');
    const B = await import('./batch.ts');
    const { values } = parseArgs({ args: args.slice(1), options: { tickets: { type: 'string' }, coders: { type: 'string' }, reps: { type: 'string' }, only: { type: 'string' } } });
    if (args[0] === 'init') {
      const tickets = [...new Set((values.tickets ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
      if (!tickets.length) { process.stderr.write(USAGE); process.exit(2); }
      const R = await import('./run.ts');
      let skills: { skillsDigest: string; toolVersions: import('./run.ts').ToolVersions };
      try {
        const dirty = R.skillsDirty();
        if (dirty) throw new Error(`uncommitted pipeline files in the skills repo; commit or restore them first:\n${dirty}`);
        skills = { skillsDigest: R.skillsDigest('HEAD'), toolVersions: R.toolVersions() };
      } catch (e) { console.error((e as Error).message); process.exit(1); }
      const { CODERS } = await import('./config.ts');
      const coders = values.coders !== undefined ? [...new Set(values.coders.split(',').map((s) => s.trim()).filter(Boolean))] as import('./config.ts').CoderId[] : B.DEFAULTS.coders;
      const reps = Number(values.reps ?? B.DEFAULTS.reps);
      const bad = coders.filter((c) => !Object.hasOwn(CODERS, c));
      if (bad.length || !coders.length || !Number.isInteger(reps) || reps < 1) { process.stderr.write(`${bad.length ? `unknown coder: ${bad.join(', ')} (known: ${Object.keys(CODERS).join(', ')})\n` : ''}${USAGE}`); process.exit(2); }
      const fresh = B.initBatch(tickets, coders, reps, B.currentSkillsSha(), skills);
      const { existsSync } = await import('node:fs');
      const b = existsSync(B.batchFile()) ? B.mergeBatch(B.loadBatch(), fresh) : fresh;
      // The shared report relabels tickets case-insensitively, so ids differing only in case would collide there.
      const ids = [...new Set(b.entries.map((e) => e.ticket))], clash = ids.filter((t, i) => ids.findIndex((u) => u.toLowerCase() === t.toLowerCase()) !== i);
      if (clash.length) { console.error(`ticket ids differ only in case: ${clash.join(', ')}; rename them`); process.exit(2); }
      B.saveBatch(b);
      console.log(`${b.entries.length} entries in ${B.batchFile()}`);
    } else if (args[0] === 'run') {
      const { runOne, activeKills } = await import('./run.ts');
      // Kill the run in flight (SIGHUP too: a closed terminal must not orphan Fable), leave its entry `running`: the next `batch run` voids it as interrupted and retries.
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, () => { B.stop.requested = true; void Promise.all([...activeKills].map((k) => k())).finally(() => process.exit(1)); });
      const b = B.loadBatch();
      if (B.ensureDigest(b)) await B.runBatch(b, { runOne, only: values.only });
      if (b.paused) { console.error(b.paused); process.exit(1); }
    } else { process.stderr.write(USAGE); process.exit(2); }
    break;
  }
  case 'status': {
    const B = await import('./batch.ts');
    const { statusText } = await import('./status.ts');
    const { PATHS } = await import('./config.ts');
    const b = B.loadBatch();
    const r = b.entries.find((e) => e.state === 'running');
    console.log(await statusText(b, r && { runDir: `${PATHS.runsDir}/${r.ticket}-${r.coder}-r${r.rep}-a${r.attempts.length + 1}` }));
    break;
  }
  case 'report': {
    const { parseArgs } = await import('node:util');
    const { values } = parseArgs({ args, options: { out: { type: 'string' } } });
    const { buildReport } = await import('./report/build.ts');
    console.log(buildReport(values.out));
    break;
  }
  case 'rank': {
    const { PATHS } = await import('./config.ts');
    const { prepareRanking, recordRanking } = await import('./rank.ts');
    if (args[0] === 'prepare') {
      const fs = await import('node:fs');
      const { loadBatch } = await import('./batch.ts');
      const { collect, readRec } = await import('./report/build.ts');
      const b = loadBatch();
      // Seeded by the batch, so re-running prepare keeps the labels a ranking was made against.
      const { pages, key } = prepareRanking(collect(b, readRec).runs, b.createdAt);
      const dir = `${PATHS.runsDir}/rank`;
      fs.mkdirSync(dir, { recursive: true });
      for (const [t, html] of Object.entries(pages)) { fs.writeFileSync(`${dir}/${t}.html`, html); console.log(`${dir}/${t}.html`); }
      fs.writeFileSync(`${dir}/key.json`, JSON.stringify(key, null, 2) + '\n');
    } else if (args[0] === 'record' && args[1] && args[2]) {
      recordRanking(args[1], args[2]);
      console.log(`recorded ${args[1]} ${args[2]}; run bench report to rebuild`);
    } else { process.stderr.write(USAGE); process.exit(2); }
    break;
  }
  default:
    process.stderr.write(USAGE);
    process.exit(2);
}
