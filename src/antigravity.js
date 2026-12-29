// Antigravity（Google 的 App 与 `agy` CLI）用量解析器。
//
// 自己写的，不是上游代码。上游 vibe-usage 也有 antigravity parser，没有照搬的原因：
//   - 它对旧式 .pb 会话要连本机语言服务的 RPC，与本项目「不联网」冲突；
//   - 我们锁定的 0.12.0 把思考 token 同时算进 output 和 reasoning（新版已修）；
//   - 它用「Gemini 4 Carbon (Medium)」这种显示名当模型名，过不了 validate_usage.py。
//
// 只读 ~/.gemini/antigravity*/conversations/*.db：每个会话一个 SQLite，用量是裸 protobuf。
// 字段号取自上游 0.15.26 的 antigravity-db.js（它与语言服务的 JSON 交叉验证过）：
//   gen_metadata.data: 1 = chatModel { 4 = usage, 9.4.1 = 开始秒数, 19 = 模型名, 21 = 显示名 }
//   steps.metadata:    1.1 = 秒数, 3 = 来源（4 用户 / 2 模型）, 9 = usage（同一次调用的副本）
//   usage: 2 输入（不含缓存） 3 输出总量（含思考） 4 缓存写 5 缓存读 9 思考 7/11 调用 id

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { aggregateToBuckets, extractSessions } from './upstream/parsers/aggregate.js';
import { queryDbJsonSnapshotOnLock } from './upstream/parsers/sqlite.js';
import { antigravityConversationDirs } from './upstream/extra-roots.js';

const SOURCE = 'antigravity';

/** 解一层 protobuf：Map<字段号, 首个值>。变长整数为 number，长度前缀字段为 Buffer。 */
function decode(buf) {
  const fields = new Map();
  let pos = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (pos >= buf.length) throw new RangeError('protobuf 截断');
      const byte = buf[pos++];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return Number(value);
    }
  };
  while (pos < buf.length) {
    const tag = varint();
    const wire = tag % 8;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 1 || wire === 5) pos += wire === 1 ? 8 : 4;
    else if (wire === 2) {
      const end = varint() + pos;
      if (end > buf.length) throw new RangeError('protobuf 截断');
      value = buf.subarray(pos, end);
      pos = end;
    } else throw new RangeError(`未知的 wire type ${wire}`);
    const field = Math.floor(tag / 8);
    if (value !== undefined && !fields.has(field)) fields.set(field, value);
  }
  return fields;
}

const message = (fields, n) => (Buffer.isBuffer(fields?.get(n)) ? decode(fields.get(n)) : null);
const text = (fields, n) => (Buffer.isBuffer(fields?.get(n)) ? fields.get(n).toString('utf8') : '');
const number = (fields, n) => (typeof fields?.get(n) === 'number' ? fields.get(n) : 0);
const date = (seconds) => (seconds ? new Date(seconds * 1000) : null);

function readUsage(fields) {
  if (!fields) return null;
  const total = number(fields, 3);
  const thinking = Math.min(number(fields, 9), total);
  const usage = {
    inputTokens: number(fields, 2),
    outputTokens: total - thinking,
    reasoningOutputTokens: thinking,
    cachedInputTokens: number(fields, 5),
    cacheCreation5mTokens: number(fields, 4),
  };
  if (!Object.values(usage).some(Boolean)) return null;
  return { id: text(fields, 11) || text(fields, 7), usage };
}

/** 模型名只留小写字母、数字与 . _ -，去掉思考档位，与其他工具的写法一致。 */
export function modelName(responseModel, displayName) {
  return (responseModel || displayName.replace(/\s*\([^)]*\)/g, ''))
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^claude-(.+)-thinking$/, 'claude-$1') || 'unknown';
}

function readConversation(path) {
  const query = (sql) => queryDbJsonSnapshotOnLock(path, sql, { tempPrefix: 'contrail-antigravity-' });
  const calls = [];
  const events = [];
  const seen = new Set();
  const stepTimes = new Map();
  const steps = query('SELECT idx, hex(metadata) AS h FROM steps WHERE metadata IS NOT NULL ORDER BY idx')
    .map((row) => ({ idx: row.idx, fields: decode(Buffer.from(row.h, 'hex')) }));

  for (const { idx, fields } of steps) {
    const timestamp = date(number(message(fields, 1), 1));
    if (!timestamp) continue;
    stepTimes.set(idx, timestamp);
    const role = { 4: 'user', 2: 'assistant' }[number(fields, 3)];
    if (role) events.push({ role, timestamp });
  }

  let model = 'unknown';
  for (const row of query('SELECT idx, hex(data) AS h FROM gen_metadata ORDER BY idx')) {
    const chat = message(decode(Buffer.from(row.h, 'hex')), 1);
    const parsed = readUsage(message(chat, 4));
    if (!parsed) continue;
    if (parsed.id && seen.has(parsed.id)) continue;
    if (parsed.id) seen.add(parsed.id);
    model = modelName(text(chat, 19), text(chat, 21));
    const timestamp = date(number(message(message(chat, 9), 4), 1)) ?? stepTimes.get(row.idx);
    if (timestamp) calls.push({ ...parsed.usage, model, timestamp });
  }

  // 新版本可能只把用量写在 steps 里。有 id 且没见过的才补，避免把同一次调用算两遍。
  for (const { idx, fields } of steps) {
    const parsed = readUsage(message(fields, 9));
    if (!parsed?.id || seen.has(parsed.id) || !stepTimes.has(idx)) continue;
    seen.add(parsed.id);
    calls.push({ ...parsed.usage, model, timestamp: stepTimes.get(idx) });
  }
  return { calls, events };
}

/**
 * `CONTRAIL_ANTIGRAVITY_DIRS` 是替换语义（远程镜像用），`extraRoots` 是追加语义，
 * 与其他 parser 一致。某个会话读不了时跳过它并给出警告，其余照常统计。
 */
export async function parse({ extraRoots = [] } = {}) {
  const override = process.env.CONTRAIL_ANTIGRAVITY_DIRS?.trim();
  const dirs = new Set([
    ...(override ? override.split(delimiter).filter(Boolean) : antigravityConversationDirs(homedir())),
    ...extraRoots.flatMap((root) => antigravityConversationDirs(root)),
  ]);
  const entries = [];
  const events = [];
  const warnings = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.db')).sort()) {
      const sessionId = basename(file, '.db');
      if (seen.has(sessionId)) continue;
      try {
        const { calls, events: turns } = readConversation(join(dir, file));
        seen.add(sessionId);
        // 项目名不进公开数据，这里也就不去读工作区路径。
        for (const call of calls) entries.push({ source: SOURCE, project: 'unknown', ...call });
        for (const turn of turns) events.push({ source: SOURCE, project: 'unknown', sessionId, ...turn });
      } catch (err) {
        warnings.push(`Antigravity: 无法读取会话 ${sessionId}: ${err.message}`);
      }
    }
  }
  return { buckets: aggregateToBuckets(entries), sessions: extractSessions(events), warnings };
}
