import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { modelName, parse } from '../src/antigravity.js';

const varint = (n) => {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return Buffer.from([...out, n]);
};
/** {字段号: 数字 | 字符串 | 嵌套对象} → protobuf */
const encode = (fields) => Buffer.concat(Object.entries(fields).flatMap(([n, v]) => {
  if (typeof v === 'number') return [varint(n * 8), varint(v)];
  const body = typeof v === 'string' ? Buffer.from(v) : encode(v);
  return [varint(n * 8 + 2), varint(body.length), body];
}));

const T = 1_798_000_000;
const usage = (id, over = {}) => ({ 2: 100, 3: 50, 5: 1000, 9: 20, 10: 30, 11: id, ...over });

async function parseFixture({ gen = [], steps = [], raw = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'contrail-ag-'));
  const db = new DatabaseSync(join(dir, 'conv.db'));
  db.exec('CREATE TABLE gen_metadata (idx integer, data blob); CREATE TABLE steps (idx integer, metadata blob)');
  gen.forEach((g, i) => db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(i, encode(g)));
  raw.forEach((g, i) => db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(100 + i, g));
  steps.forEach((s, i) => db.prepare('INSERT INTO steps VALUES (?, ?)').run(i, encode(s)));
  db.close();
  const saved = process.env.CONTRAIL_ANTIGRAVITY_DIRS;
  process.env.CONTRAIL_ANTIGRAVITY_DIRS = dir;
  try {
    return await parse();
  } finally {
    if (saved === undefined) delete process.env.CONTRAIL_ANTIGRAVITY_DIRS;
    else process.env.CONTRAIL_ANTIGRAVITY_DIRS = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

const chat = (id, over = {}) => ({ 1: { 4: usage(id), 9: { 4: { 1: T } }, 19: 'gemini-4-carbon', ...over } });

test('思考 token 从输出里拆出来，不重复计算', async () => {
  const { buckets } = await parseFixture({ gen: [chat('a')] });
  assert.equal(buckets.length, 1);
  const [b] = buckets;
  assert.equal(b.source, 'antigravity');
  assert.equal(b.model, 'gemini-4-carbon');
  assert.deepEqual([b.inputTokens, b.outputTokens, b.reasoningOutputTokens, b.cachedInputTokens], [100, 30, 20, 1000]);
});

test('同一次调用在 gen_metadata 与 steps 里各有一份，只算一次', async () => {
  const { buckets, sessions } = await parseFixture({
    gen: [chat('a'), chat('a')],
    steps: [{ 1: { 1: T }, 3: 4 }, { 1: { 1: T + 5 }, 3: 2, 9: usage('a') }, { 1: { 1: T + 9 }, 3: 2, 9: usage('b') }],
  });
  assert.equal(buckets.reduce((n, b) => n + b.inputTokens, 0), 200);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].userMessageCount, 1);
});

test('没有开始时间时用同序号 step 的时间', async () => {
  const { buckets } = await parseFixture({ gen: [chat('a', { 9: {} })], steps: [{ 1: { 1: T }, 3: 2 }] });
  assert.equal(buckets.length, 1);
});

test('损坏的会话给出警告，不抛异常', async () => {
  const { buckets, warnings } = await parseFixture({ raw: [Buffer.from([0x0a, 0x7f, 0x01])] });
  assert.equal(buckets.length, 0);
  assert.equal(warnings.length, 1);
});

test('模型名符合公开数据的字符约束', () => {
  assert.equal(modelName('claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)'), 'claude-opus-4-6');
  assert.equal(modelName('', 'Gemini 4 Hydrogen (High)'), 'gemini-4-hydrogen');
  assert.equal(modelName('', ''), 'unknown');
});
