'use strict';
// 本地 HTTP 接口的最小集成测试：健康检查、非法 URL 编码、/api/shutdown 的同源 + JSON 校验

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zhanji-api-test-'));
const cacheDir = path.join(tmp, 'cache');
const dataRoot = path.join(tmp, 'data');
fs.mkdirSync(cacheDir, { recursive: true });
fs.mkdirSync(dataRoot, { recursive: true });
fs.writeFileSync(path.join(dataRoot, 'encounters.db'), '');

function freePort() {
  return new Promise(function (resolve, reject) {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', function () {
      const port = srv.address().port;
      srv.close(function () { resolve(port); });
    });
  });
}

function request(port, method, urlPath, headers, body) {
  return new Promise(function (resolve, reject) {
    const req = http.request({ host: '127.0.0.1', port: port, method: method, path: urlPath, headers: headers || {} }, function (res) {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', function (d) { text += d; });
      res.on('end', function () { resolve({ status: res.statusCode, body: text, headers: res.headers }); });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function waitExit(child, ms) {
  return new Promise(function (resolve) {
    let done = false;
    const timer = setTimeout(function () { if (!done) { done = true; resolve(null); } }, ms);
    child.once('exit', function (code, signal) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code, signal: signal });
    });
  });
}

test('本地接口：非法编码返回 400，/api/shutdown 只接受同源 JSON', async function () {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, {
      LOA_PORT: String(port),
      LOA_NO_OPEN: '1',
      LOA_NO_WARM: '1',
      LOA_CACHE_DIR: cacheDir,
      LOA_DATA_ROOT: dataRoot
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', function (d) { output += d; });
  child.stderr.on('data', function (d) { output += d; });

  let actualPort = 0;
  const ready = new Promise(function (resolve, reject) {
    const timer = setTimeout(function () { reject(new Error('服务启动超时：' + output)); }, 10000);
    function check() {
      const m = /地址: http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (m) { clearTimeout(timer); actualPort = Number(m[1]); resolve(); }
    }
    child.stdout.on('data', check);
    child.once('exit', function (code) {
      clearTimeout(timer);
      reject(new Error('服务提前退出（' + code + '）：' + output));
    });
  });

  try {
    await ready;
    assert.ok(actualPort > 0);

    const health = await request(actualPort, 'GET', '/api/health');
    assert.equal(health.status, 200);
    const healthJson = JSON.parse(health.body);
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.app, 'zhanji-huifang');

    const badPath = await request(actualPort, 'GET', '/%E0%A4%A');
    assert.equal(badPath.status, 400);

    const crossSite = await request(actualPort, 'POST', '/api/shutdown', {
      'Origin': 'https://evil.example',
      'Content-Type': 'application/json',
      'Content-Length': '2'
    }, '{}');
    assert.equal(crossSite.status, 403);

    const formPost = await request(actualPort, 'POST', '/api/shutdown', {
      'Origin': 'http://127.0.0.1:' + actualPort,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': '2'
    }, '{}');
    assert.equal(formPost.status, 403);

    // 被拒绝后服务仍然活着
    const health2 = await request(actualPort, 'GET', '/api/health');
    assert.equal(health2.status, 200);

    const ok = await request(actualPort, 'POST', '/api/shutdown', {
      'Origin': 'http://127.0.0.1:' + actualPort,
      'Content-Type': 'application/json',
      'Content-Length': '2'
    }, '{}');
    assert.equal(ok.status, 200);

    const exit = await waitExit(child, 5000);
    assert.ok(exit, '服务应在关闭请求后退出');
    assert.equal(exit.code, 0);
  } finally {
    if (child.exitCode == null) {
      try { child.kill(); } catch (e) {}
    }
  }
});
