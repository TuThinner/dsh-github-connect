/**
 * 连接日志的离线测试：落盘、脱敏、增量读取、保留期清理。
 *
 * 运行：node --test --test-isolation=none test/log.test.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createConnectLog, defaultLogDir, redact, scrubText } from '../lib/log.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-github-connect-log-'));
}

const TOKEN = 'gho_SECRET_MUST_NOT_LEAK';

test('写一条就落一行 JSONL，并且内存里能按 seq 增量读', () => {
  const dir = tempDir();
  try {
    const log = createConnectLog({ dir, version: '0.1.2' });
    const first = log.info('arm.ok', '已预取设备码 ABCD-1234', { userCode: 'ABCD-1234' });
    log.warn('open.host', '调用系统浏览器失败', { error: 'EPERM' });

    const recent = log.recent(10);
    assert.equal(recent.length, 2);
    assert.equal(recent[0].event, 'arm.ok');
    assert.equal(recent[1].level, 'warn');

    const tail = log.recent(10, { since: first.seq });
    assert.equal(tail.length, 1, 'since 只能取到之后的');

    const file = log.describe().file;
    assert.ok(existsSync(file), '日志必须真的落盘（用户要能自己去看）');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).version, '0.1.2');
    assert.match(JSON.parse(lines[0]).time, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('令牌 / device_code / clientSecret 永远不写进日志', () => {
  const dir = tempDir();
  try {
    const log = createConnectLog({ dir });
    log.info('token.stored', `写入了 ${TOKEN}`, {
      token: TOKEN,
      device_code: 'device-secret',
      clientSecret: 'shh',
      nested: { access_token: TOKEN, note: `前缀 ${TOKEN} 后缀` },
    });
    const entry = log.recent(1)[0];
    assert.equal(entry.message.includes(TOKEN), false, '消息里的令牌形态必须打码');
    assert.equal('token' in entry.data, false, 'token 字段整值剔除');
    assert.equal('device_code' in entry.data, false);
    assert.equal('clientSecret' in entry.data, false);
    assert.equal('access_token' in entry.data.nested, false);
    assert.match(entry.data.nested.note, /\[redacted\]/);

    const raw = readFileSync(log.describe().file, 'utf8');
    assert.equal(raw.includes(TOKEN), false, '落盘文件里也不能有令牌');
    assert.equal(raw.includes('device-secret'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('脱敏函数：字符串打码，循环/深层对象不会炸', () => {
  assert.match(scrubText(`a ${TOKEN} b`), /\[redacted\]/);
  const loop = { name: 'x' };
  loop.self = loop;
  const clean = redact(loop);
  assert.equal(clean.name, 'x');
  assert.equal(typeof clean.self, 'object');
});

test('保留期清理：只删自己的旧文件，别的东西不碰', () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'connect-2020-01-01.jsonl'), '{"old":true}\n', 'utf8');
    writeFileSync(join(dir, 'keep-me.txt'), 'x', 'utf8');
    createConnectLog({ dir, retentionDays: 7 });
    const names = readdirSync(dir);
    assert.equal(names.includes('connect-2020-01-01.jsonl'), false, '过期日志应被清掉');
    assert.equal(names.includes('keep-me.txt'), true, '别的文件不能被误删');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('日志目录默认落在 DSH_HOME/logs 下（不污染插件目录）', () => {
  const dir = defaultLogDir({ DSH_HOME: 'C:/tmp/dsh-home' });
  assert.match(dir.replaceAll('\\', '/'), /dsh-home\/logs\/dsh-github-connect$/);
});
