/**
 * 系统浏览器打开器的离线测试：URL 白名单、平台命令、spawn 成败。
 *
 * 运行：node --test --test-isolation=none test/opener.test.mjs
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createOpener, openCommand, validateOpenUrl } from '../lib/opener.js';

test('只放行 http/https、不带账号密码、主机在白名单里', () => {
  assert.equal(validateOpenUrl('https://github.com/login/device?user_code=AB-12').ok, true);
  assert.equal(validateOpenUrl('http://127.0.0.1:8919/callback').ok, true);
  assert.equal(validateOpenUrl('file:///C:/Windows/System32/calc.exe').ok, false);
  assert.equal(validateOpenUrl('javascript:alert(1)').ok, false);
  assert.equal(validateOpenUrl('https://user:pass@github.com/').ok, false);
  assert.equal(validateOpenUrl('不是地址').ok, false);
  assert.equal(validateOpenUrl('').ok, false);
  assert.equal(validateOpenUrl('https://evil.example/x', { allowedHosts: ['github.com'] }).ok, false);
  assert.equal(validateOpenUrl('https://github.com/x', { allowedHosts: ['github.com'] }).ok, true);
});

test('各平台用各自的「默认浏览器」命令（URL 作为单个 argv，不经过 shell）', () => {
  const win = openCommand('https://github.com/a?b=1&c=2', 'win32');
  assert.equal(win.command, 'rundll32.exe');
  assert.deepEqual(win.args, ['url.dll,FileProtocolHandler', 'https://github.com/a?b=1&c=2']);

  const mac = openCommand('https://github.com/', 'darwin');
  assert.equal(mac.command, 'open');
  assert.deepEqual(mac.args, ['https://github.com/']);

  const linux = openCommand('https://github.com/', 'linux');
  assert.equal(linux.command, 'xdg-open');
  assert.deepEqual(linux.args, ['https://github.com/']);
});

function fakeSpawn(behaviour = 'spawn') {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    // 用微任务模拟 child_process 的事件，保证测试能等到。
    queueMicrotask(() => {
      if (behaviour === 'error') child.emit('error', new Error('EPERM'));
      else if (behaviour === 'spawn') child.emit('spawn');
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('打开成功：把 URL 交给系统浏览器，并报告用的哪条命令', async () => {
  const { calls, spawnImpl } = fakeSpawn('spawn');
  const opener = createOpener({ platform: 'win32', spawnImpl, allowedHosts: ['github.com'] });
  const result = await opener.open('https://github.com/login/device?user_code=AB-12');
  assert.equal(result.ok, true);
  assert.equal(result.method, 'rundll32');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'rundll32.exe');
  assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', 'https://github.com/login/device?user_code=AB-12']);
  assert.equal(calls[0].options.stdio, 'ignore', '不能把浏览器输出接回宿主');
  assert.equal(calls[0].options.detached, true);
});

test('打开失败：spawn 报错时返回 ok=false 和原因（不抛、不假装成功）', async () => {
  const { spawnImpl } = fakeSpawn('error');
  const opener = createOpener({ platform: 'win32', spawnImpl, allowedHosts: ['github.com'] });
  const result = await opener.open('https://github.com/login/device');
  assert.equal(result.ok, false);
  assert.match(result.error, /EPERM/);
});

test('不允许的主机/协议直接拒绝，连 spawn 都不做', async () => {
  const { calls, spawnImpl } = fakeSpawn('spawn');
  const opener = createOpener({ platform: 'win32', spawnImpl, allowedHosts: ['github.com'] });
  const result = await opener.open('https://evil.example/steal');
  assert.equal(result.ok, false);
  assert.match(result.error, /github\.com/);
  assert.equal(calls.length, 0);
});
