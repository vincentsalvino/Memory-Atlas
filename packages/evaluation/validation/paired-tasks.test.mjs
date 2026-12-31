import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@brain/storage';
import { decide } from './evidence.mjs';
import { parseTranscript, prepareMemory, runPairs, TasksSchema } from './paired-tasks.mjs';

const BASE_DATE = '2026-06-01T00:00:00Z';

function setup(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'brain-pair-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
    { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: BASE_DATE } }).trim();
  const commit = files => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
    git('add', '.'); git('commit', '-q', '-m', 'secret solution message');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const base = commit({ 'value.txt': 'old' });
  const solution = commit({ 'value.txt': 'new', 'check.cjs': "process.exit(require('fs').readFileSync('value.txt','utf8') === 'new' ? 0 : 1)" });

  const source = join(dir, 'source.db');
  const db = openDatabase(source);
  const add = db.raw.prepare(`INSERT INTO memories (id, type, content, scope_kind, scope_id, source_origin, confidence, status, tags, created_at, updated_at)
    VALUES (?, 'fact', ?, 'project', 'p', 'agent', 0.7, ?, '[]', ?, ?)`);
  add.run('known', 'known before', 'active', '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z');
  add.run('later', 'learned from the solution', 'active', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
  add.run('retired', 'archived afterwards', 'archived', '2026-05-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
  add.run('edited', 'rewritten afterwards', 'active', '2026-05-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
  db.raw.prepare(`INSERT INTO memory_mutation_events (id, timestamp, memory_id, mutation_type, actor_origin) VALUES ('m', '2026-07-01T00:00:00.000Z', 'edited', 'update', 'agent')`).run();
  const anchor = db.raw.prepare(`INSERT INTO memory_anchors VALUES ('known', ?, 'value.txt', 'some long quote', 'then')`);
  anchor.run(repo); anchor.run('/another/repo');
  db.close();

  // Stands in for the agent: fixes the task only when Brain is configured, and reports what it could see.
  const agent = join(dir, 'agent.cjs');
  writeFileSync(agent, `
    const fs = require('fs'), args = process.argv.slice(2);
    const brain = 'brain' in JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers;
    const log = require('child_process').execFileSync('git', ['log', '--all', '--format=%s'], { encoding: 'utf8' }).trim();
    if (brain) fs.writeFileSync('value.txt', 'new');
    const out = event => console.log(JSON.stringify(event));
    out({ type: 'system', subtype: 'init', mcp_servers: brain ? [{ name: 'brain', status: 'connected' }] : [], log, prompt: fs.readFileSync(0, 'utf8') });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: brain ? 'mcp__brain__brain_context' : 'Read' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, total_cost_usd: 0.01,
      modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: brain ? 3 : 30, cacheCreationInputTokens: 4 } } });`);
  const task = { id: 'fix-value', repo, base, solution, project: 'p', prompt: 'Set the value', hiddenFiles: ['check.cjs'], test: 'node check.cjs' };
  const options = { source, out: join(dir, 'out'), model: 'm', maxUsd: 1, agent: [process.execPath, agent], order: () => true };
  return { dir, repo, base, source, task, options };
}

test('a pair runs both arms from the same history-free base and scores them with hidden tests', async t => {
  const { task, options } = setup(t);
  const before = readFileSync(options.source);
  const { summary, runs, decision } = await runPairs({ ...options, tasks: [task] });
  assert.deepEqual(runs.map(r => [r.arm, r.testsPassed, r.totalTokens, r.usedBrain, r.memories]), [['with-brain', true, 10, true, 2], ['without-brain', false, 37, false, null]]);
  assert.equal(summary.completePairs, 1);
  assert.equal(summary.withBrainHumanEdits, null);
  assert.equal(decision, 'not-enough-pairs');
  const [init] = readFileSync(join(options.out, 'logs', 'fix-value.without-brain.jsonl'), 'utf8').split('\n').map(line => line && JSON.parse(line));
  assert.equal(init.log, 'base');
  assert.equal(init.prompt, 'Set the value');
  assert.match(readFileSync(join(options.out, 'logs', 'fix-value.with-brain.patch'), 'utf8'), /\+new/);
  assert.deepEqual(readFileSync(options.source), before);
  await assert.rejects(runPairs({ ...options, tasks: [task] }), /must be new/);
});

test('a task whose hidden tests do not separate base from solution never reaches an agent', async t => {
  const { task, options } = setup(t);
  t.mock.method(console, 'error', () => {});
  const { summary, runs } = await runPairs({ ...options, tasks: [{ ...task, test: 'node -e ""' }] });
  assert.match(runs[0].error, /must fail on the base/);
  assert.equal(summary.completePairs, 0);
  assert.equal(existsSync(join(options.out, 'logs', 'fix-value.with-brain.jsonl')), false);
});

test('memory is rewound to the base commit', async t => {
  const { dir, repo, source } = setup(t);
  const copy = join(dir, 'copy.db');
  assert.equal(await prepareMemory(source, copy, '2026-06-01T00:00:00.000Z', repo, '/run'), 2);
  const db = openDatabase(copy);
  assert.deepEqual(db.raw.prepare(`SELECT id FROM memories WHERE status = 'active' ORDER BY id`).pluck().all(), ['known', 'retired']);
  assert.equal(db.raw.prepare(`SELECT count(*) FROM memories WHERE content LIKE '%solution%' OR content LIKE '%rewritten%'`).pluck().get(), 0);
  assert.deepEqual(db.raw.prepare('SELECT repository FROM memory_anchors').pluck().all(), ['/run']);
  db.close();
});

test('missing usage is an error, and unsafe or duplicate tasks are refused', t => {
  assert.throws(() => parseTranscript('{"type":"system"}\n'), /token usage/);
  const { task } = setup(t);
  assert.throws(() => TasksSchema.parse([task, task]), /unique/);
  assert.throws(() => TasksSchema.parse([{ ...task, hiddenFiles: ['../outside'] }]), /inside the repository/);
});

test('the stop rule needs 20 pairs, then more solved tasks or equal results with fewer tokens', () => {
  const summary = (withBrainPassing, withBrainTokens, completePairs = 20) => ({ completePairs, withBrainPassing, withBrainTokens, withoutBrainPassing: 10, withoutBrainTokens: 100 });
  assert.equal(decide(summary(20, 1, 19)), 'not-enough-pairs');
  assert.equal(decide(summary(11, 500)), 'continue');
  assert.equal(decide(summary(10, 99)), 'continue');
  assert.equal(decide(summary(10, 100)), 'freeze');
  assert.equal(decide(summary(9, 1)), 'freeze');
});
