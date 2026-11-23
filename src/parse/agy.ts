import { addModel, eachJson, emptyLog } from './lines.ts';
import type { ParsedLog } from './types.ts';

/** agy --output-format stream-json: `init` names the model, tool steps carry name, parameters and output, `result` the
 *  final text and the turn's total usage. A killed pass has no result and an error result may carry no usage: both fall
 *  back to the per-step sums. */
export async function parseAgyLog(stdoutPath: string): Promise<ParsedLog> {
  const log = emptyLog();
  const steps = { input: 0, output: 0, cacheRead: 0 };
  let total: typeof steps | null = null;
  await eachJson(stdoutPath, log, (ev) => {
    const s = ev.step_update;
    if (ev.event === 'init') addModel(log, ev.init?.model);
    else if (s?.state === 'DONE' && s.step_type === 'tool' && s.tool_info) {
      const p = s.tool_info.parameters ?? {};
      const input = s.tool_name === 'run_command' ? String(p.CommandLine ?? '') : JSON.stringify(p);
      const output = typeof s.tool_info.output === 'string' ? s.tool_info.output : undefined;
      log.toolCalls.push({ at: '', tool: String(s.tool_name), input, output, isError: !!output && /^Command exited with code [1-9]/m.test(output) });
    } else if (s?.state === 'DONE' && s.usage) {
      steps.input += s.usage.input_tokens ?? 0; steps.output += s.usage.output_tokens ?? 0; steps.cacheRead += s.usage.cache_read_tokens ?? 0;
    } else if (ev.event === 'result' && ev.result) {
      const r = ev.result, u = r.usage ?? {};
      total = { input: u.input_tokens ?? steps.input, output: u.output_tokens ?? steps.output, cacheRead: u.cache_read_tokens ?? steps.cacheRead };
      if (typeof r.response === 'string' && r.response) log.finalText = r.response;
      if (r.status !== 'SUCCESS') log.errors.push(String(r.error || r.status || 'agy result error'));
    }
  });
  const t = total ?? steps;
  log.tokens = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: 0 };
  return log;
}
