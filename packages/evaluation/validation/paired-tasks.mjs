import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { openDatabase } from '@brain/storage';
import { snapshotDatabase } from '../dist/pilot-harness.js';
import { decide, summarizeAB } from './evidence.mjs';

const brainServer = fileURLToPath(new URL('../../mcp/dist/server.js', import.meta.url));
const OUTPUT_LIMIT = 256 * 1024 * 1024;

const relativePath = z.string().min(1).refine(path => !isAbsolute(path) && !path.split(/[\\/]/).includes('..'), 'must stay inside the repository');
export const TasksSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  repo: z.string().refine(isAbsolute, 'must be absolute'),
  base: z.string().min(1),
  solution: z.string().min(1),
  project: z.string().min(1),
  prompt: z.string().min(1),
  setup: z.string().min(1).optional(),
  hiddenFiles: z.array(relativePath).min(1),
  test: z.string().min(1),
  allow: z.array(z.string().min(1)).default([]),
  timeoutMinutes: z.number().positive().default(30),
}).strict()).min(1).refine(tasks => new Set(tasks.map(t => t.id)).size === tasks.length, 'task ids must be unique');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: OUTPUT_LIMIT, windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

const shell = (command, cwd, minutes) =>
  spawnSync(command, { cwd, shell: true, encoding: 'utf8', maxBuffer: OUTPUT_LIMIT, windowsHide: true, timeout: minutes * 60_000 });

/** Exports one commit without its history, so later commits cannot reveal the solution. */
function checkout(task, revision, dir) {
  mkdirSync(dir);
  run('git', ['-C', task.repo, 'archive', '--format=tar', '-o', join(dir, '.export.tar'), revision]);
  run('tar', ['-xf', '.export.tar'], { cwd: dir });
  rmSync(join(dir, '.export.tar'));
  run('git', ['init', '-q'], { cwd: dir });
  run('git', ['add', '-A', '-f'], { cwd: dir });
  run('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'base'], { cwd: dir });
  if (task.setup) {
    const setup = shell(task.setup, dir, task.timeoutMinutes);
    if (setup.status !== 0) throw new Error(`setup failed for ${task.id}: ${setup.stderr || setup.stdout}`);
  }
  return dir;
}

function runHiddenTests(task, dir) {
  for (const path of task.hiddenFiles) {
    const content = spawnSync('git', ['-C', task.repo, 'show', `${task.solution}:${path}`], { maxBuffer: OUTPUT_LIMIT, windowsHide: true });
    if (content.status !== 0) throw new Error(`${path} does not exist in ${task.solution}`);
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content.stdout);
  }
  return shell(task.test, dir, task.timeoutMinutes).status === 0;
}

/** Rewinds a snapshot to what Brain knew when the base commit was made. */
export async function prepareMemory(source, destination, cutoff, repository, checkoutDir) {
  await snapshotDatabase(source, destination);
  const { raw, close } = openDatabase(destination);
  try {
    raw.transaction(() => {
      raw.prepare(`UPDATE memories SET status = 'active' WHERE status = 'archived' AND updated_at > ? AND created_at <= ?`).run(cutoff, cutoff);
      raw.prepare(`UPDATE memories SET status = 'archived', content = 'removed: newer than the task' WHERE created_at > @cutoff
        OR id IN (SELECT memory_id FROM memory_mutation_events WHERE mutation_type = 'update' AND timestamp > @cutoff)`).run({ cutoff });
      raw.prepare('DELETE FROM feedback_events WHERE timestamp > ?').run(cutoff);
      raw.exec('DELETE FROM memory_performance; DELETE FROM memory_proposals');
      raw.prepare('DELETE FROM memory_anchors WHERE repository != ?').run(repository);
      raw.prepare('UPDATE memory_anchors SET repository = ?').run(checkoutDir);
    })();
    return raw.prepare(`SELECT count(*) AS n FROM memories WHERE status = 'active'`).get().n;
  } finally {
    close();
  }
}

/** Reads Claude Code's stream-json output. Throws when the run did not report its own usage. */
export function parseTranscript(output) {
  const events = output.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const result = events.findLast(event => event.type === 'result');
  if (!result?.modelUsage) throw new Error('the agent did not report token usage');
  const tools = events.flatMap(event => event.type === 'assistant' ? event.message.content : []).filter(block => block.type === 'tool_use').map(block => block.name);
  const tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const usage of Object.values(result.modelUsage)) {
    tokens.input += usage.inputTokens;
    tokens.cacheWrite += usage.cacheCreationInputTokens;
    tokens.cacheRead += usage.cacheReadInputTokens;
    tokens.output += usage.outputTokens;
  }
  const brain = events.find(event => event.type === 'system' && event.subtype === 'init')?.mcp_servers?.find(server => server.name === 'brain');
  return { tokens, totalTokens: Object.values(tokens).reduce((a, b) => a + b, 0), toolCalls: tools.length, elapsedMs: result.duration_ms,
    costUsd: result.total_cost_usd, finished: result.subtype === 'success' && !result.is_error, models: Object.keys(result.modelUsage),
    brainConnected: brain?.status === 'connected', usedBrain: tools.some(name => name.startsWith('mcp__brain__')) };
}

function runAgent(task, arm, dir, scratch, options) {
  const withBrain = arm === 'with-brain';
  const servers = withBrain ? { brain: { command: process.execPath, args: [brainServer, options.database] } } : {};
  const config = join(scratch, `${arm}.mcp.json`);
  writeFileSync(config, JSON.stringify({ mcpServers: servers }));
  const tools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', ...task.allow, ...(withBrain ? ['mcp__brain'] : [])];
  // Both arms skip personal settings, plugins and other servers. Commands not listed in the task are denied.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', 'project',
    '--strict-mcp-config', '--mcp-config', config, '--model', options.model, '--max-budget-usd', String(options.maxUsd), '--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--allowedTools', tools.join(','),
    ...(withBrain ? ['--append-system-prompt', `Shared project memory is available through the brain tools. Its project scope id is "${task.project}".`] : [])];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(BRAIN_|CLAUDECODE$|CLAUDE_CODE_)/.test(key) || key === 'CLAUDE_CODE_OAUTH_TOKEN' || key === 'CLAUDE_CODE_GIT_BASH_PATH'));
  const [command, ...prefix] = options.agent;
  const result = spawnSync(command, [...prefix, ...args], { cwd: dir, env, input: task.prompt, encoding: 'utf8', maxBuffer: OUTPUT_LIMIT, windowsHide: true, timeout: task.timeoutMinutes * 60_000 });
  if (result.error && result.error.code !== 'ETIMEDOUT') throw result.error;
  writeFileSync(join(options.logs, `${task.id}.${arm}.jsonl`), result.stdout ?? '');
  const transcript = parseTranscript(result.stdout ?? '');
  if (withBrain && !transcript.brainConnected) throw new Error('the brain server did not connect');
  return transcript;
}

export async function runPairs({ tasks: input, source, out, model, maxUsd, agent = ['claude'], order = () => randomInt(2) === 0 }) {
  const tasks = TasksSchema.parse(input);
  if (existsSync(out)) throw new Error('Results directory must be new');
  mkdirSync(join(out, 'logs'), { recursive: true });
  const rows = [];
  const runs = [];
  for (const task of tasks) {
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'brain-pair-')));
    try {
      for (const [revision, expected] of [[task.base, false], [task.solution, true]]) {
        if (runHiddenTests(task, checkout(task, revision, join(scratch, `check-${expected}`))) !== expected) {
          throw new Error(`invalid task: hidden tests must ${expected ? 'pass on the solution' : 'fail on the base'} commit`);
        }
      }
      const cutoff = new Date(run('git', ['-C', task.repo, 'show', '-s', '--format=%cI', `${task.base}^{commit}`]).trim()).toISOString();
      const arms = order() ? ['with-brain', 'without-brain'] : ['without-brain', 'with-brain'];
      const pair = [];
      for (const [position, arm] of arms.entries()) {
        const dir = checkout(task, task.base, join(scratch, arm));
        const database = join(scratch, `${arm}.db`);
        const memories = arm === 'with-brain' ? await prepareMemory(source, database, cutoff, realpathSync.native(task.repo), dir) : null;
        const result = runAgent(task, arm, dir, scratch, { database, model, maxUsd, agent, logs: join(out, 'logs') });
        run('git', ['add', '-A'], { cwd: dir });
        writeFileSync(join(out, 'logs', `${task.id}.${arm}.patch`), run('git', ['diff', '--cached', 'HEAD'], { cwd: dir }));
        const testsPassed = runHiddenTests(task, dir);
        pair.push({ taskId: task.id, arm, tokenBasis: 'model-reported', totalTokens: result.totalTokens, toolCalls: result.toolCalls, testsPassed, humanEdits: null, elapsedMs: result.elapsedMs });
        runs.push({ taskId: task.id, arm, position, memories, testsPassed, ...result });
      }
      rows.push(...pair);
      appendFileSync(join(out, 'task-ab.jsonl'), pair.map(row => `${JSON.stringify(row)}\n`).join(''));
    } catch (error) {
      runs.push({ taskId: task.id, error: error.message });
      console.error(`${task.id}: ${error.message}`);
    } finally {
      try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
      catch (error) { console.error(`could not remove ${scratch}: ${error.message}`); }
      const summary = summarizeAB(rows);
      writeFileSync(join(out, 'summary.json'), JSON.stringify({ decision: decide(summary), summary, runs }, null, 2));
    }
  }
  return JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = 'Usage: node paired-tasks.mjs --tasks <tasks.json> --db <source database> --out <new directory> --model <model> --max-usd <limit per run>';
  const values = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    const name = /^--(tasks|db|out|model|max-usd)$/.exec(process.argv[i])?.[1];
    if (!name || values[name] !== undefined || !process.argv[i + 1]) throw new Error(usage);
    values[name] = process.argv[i + 1];
  }
  const maxUsd = Number(values['max-usd']);
  if (!values.tasks || !values.db || !values.out || !values.model || !(maxUsd > 0)) throw new Error(usage);
  const result = await runPairs({ tasks: JSON.parse(readFileSync(values.tasks, 'utf8')), source: resolve(values.db), out: resolve(values.out), model: values.model, maxUsd });
  console.log(JSON.stringify({ decision: result.decision, summary: result.summary }, null, 2));
  if (result.runs.some(entry => entry.error)) process.exitCode = 1;
}
