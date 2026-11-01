/**
 * 配置归一化的测试：行配置可以只写一部分，其余必须拿到出厂默认值；
 * 类型不对、越界的取值要被收敛掉，而不是把坏值传进状态机。
 *
 * 运行：node --test --test-isolation=none test/config.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_CONFIG, DEFAULT_IP_CANDIDATES, PUBLIC_CLIENT_ID, normalizeConfig } from '../lib/config.js';

test('空配置拿到全部默认值', () => {
  const config = normalizeConfig(undefined);
  assert.deepEqual(config, { ...DEFAULT_CONFIG, ipCandidates: [...DEFAULT_IP_CANDIDATES] });
  assert.equal(config.clientId, PUBLIC_CLIENT_ID);
  assert.equal(config.flow, 'auto');
  assert.equal(config.refName, 'GITHUB_TOKEN');
});

test('行配置里写过的值被原样保留', () => {
  const config = normalizeConfig({ refName: 'MY_GH', scopes: 'repo', flow: 'callback', clientSecret: 's3cret' });
  assert.equal(config.refName, 'MY_GH');
  assert.equal(config.scopes, 'repo');
  assert.equal(config.flow, 'callback');
  assert.equal(config.clientSecret, 's3cret');
});

test('非法取值回落到默认值', () => {
  const config = normalizeConfig({
    flow: 'telepathy',
    githubProtocol: 'ftp',
    refName: '   ',
    scopes: 42,
    ipCandidates: 'not-an-array',
  });
  assert.equal(config.flow, 'auto');
  assert.equal(config.githubProtocol, 'https');
  assert.equal(config.refName, 'GITHUB_TOKEN');
  assert.equal(config.scopes, DEFAULT_CONFIG.scopes);
  assert.deepEqual(config.ipCandidates, [...DEFAULT_IP_CANDIDATES]);
});

test('数值被夹到合法区间', () => {
  const config = normalizeConfig({ requestTimeoutMs: 5, callbackPort: 70_000, githubPort: -1 });
  assert.equal(config.requestTimeoutMs, 1_000);
  assert.equal(config.callbackPort, 65_535);
  assert.equal(config.githubPort, 0);
});

test('ipCandidates 会把脏元素过滤掉，全脏时回落默认', () => {
  const config = normalizeConfig({ ipCandidates: [' 1.1.1.1 ', '', 7] });
  assert.deepEqual(config.ipCandidates, ['1.1.1.1']);
  assert.deepEqual(normalizeConfig({ ipCandidates: [] }).ipCandidates, [...DEFAULT_IP_CANDIDATES]);
});

test('clientSecret 允许为空（设备流不需要它）', () => {
  assert.equal(normalizeConfig({ clientSecret: '' }).clientSecret, '');
  assert.equal(normalizeConfig({}).clientSecret, '');
});

test('归一化不修改入参，也不共享 ipCandidates 数组', () => {
  const raw = { ipCandidates: ['9.9.9.9'] };
  const config = normalizeConfig(raw);
  config.ipCandidates.push('8.8.8.8');
  assert.deepEqual(raw.ipCandidates, ['9.9.9.9']);
  assert.ok(!Object.is(normalizeConfig(raw).ipCandidates, raw.ipCandidates));
});

test('preferDirect 只有显式 false 才关掉（默认先走 DNS 直连）', () => {
  assert.equal(normalizeConfig({}).preferDirect, true);
  assert.equal(normalizeConfig({ preferDirect: true }).preferDirect, true);
  assert.equal(normalizeConfig({ preferDirect: false }).preferDirect, false);
  assert.equal(normalizeConfig({ preferDirect: 'false' }).preferDirect, true);
});

test('http 协议是显式 opt-in，其它值一律 https', () => {
  assert.equal(normalizeConfig({ githubProtocol: 'http' }).githubProtocol, 'http');
  assert.equal(normalizeConfig({ githubProtocol: 'HTTP' }).githubProtocol, 'https');
});
