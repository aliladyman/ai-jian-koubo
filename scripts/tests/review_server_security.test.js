'use strict';
// 审核服务的读文件边界与本机访问：越界读取、软链接逃逸、非本机来源都必须被拒绝（SkillHub 审核 S2/S6）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

async function freePort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await new Promise(resolve => probe.once('listening', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

// 原样发送路径（不让客户端把 ../ 规范化掉），可自定义 Host
function rawGet({ host = '127.0.0.1', port, reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: reqPath, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    // 连不上时别一直挂着：3 秒没响应就按超时处理
    req.setTimeout(3000, () => { const e = new Error('timeout'); e.code = 'ETIMEDOUT'; req.destroy(e); });
    req.end();
  });
}

function firstLanIPv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

test('审核服务：只读审核目录、只接受本机访问、只绑定 127.0.0.1', { timeout: 30000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-sec-test-'));
  let child;
  try {
    const review = path.join(root, '剪口播', '3_审核');
    fs.mkdirSync(review, { recursive: true });
    const source = path.join(root, 'source.mp4');
    fs.writeFileSync(source, 'not-a-real-video');
    fs.writeFileSync(path.join(review, 'data.json'), JSON.stringify({ words: [], autoSelected: [] }));
    fs.writeFileSync(path.join(review, 'silence_periods.json'), '[]');
    fs.writeFileSync(path.join(review, 'review.html'), '<html>ok</html>');
    fs.writeFileSync(path.join(review, '中文 source_cut.fcpxml'), '<fcpxml/>');
    // 审核目录外的「机密」文件
    const secret = path.join(root, 'secret.fcpxml');
    fs.writeFileSync(secret, 'TOP-SECRET');
    const secretTxt = path.join(root, 'secret.txt');
    fs.writeFileSync(secretTxt, 'TOP-SECRET');
    // 审核目录里指向外部的软链接
    fs.symlinkSync(secret, path.join(review, 'link_cut.fcpxml'));
    fs.symlinkSync(secretTxt, path.join(review, 'link.html'));

    const port = await freePort();
    child = spawn(process.execPath, [path.resolve(__dirname, '../review_server.js'), String(port), source],
      { cwd: review, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server startup timeout')), 10000);
      child.stdout.on('data', d => { if (String(d).includes('READY_PORT=')) { clearTimeout(timer); resolve(); } });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('server exited')); });
    });

    // 正向：审核目录内的页面和导出产物照常可读（绝对路径和单个文件名都行）
    assert.equal((await rawGet({ port, reqPath: '/' })).body, '<html>ok</html>');
    const inside = path.join(fs.realpathSync(review), '中文 source_cut.fcpxml');
    const okAbs = await rawGet({ port, reqPath: '/api/download/' + encodeURIComponent(inside) });
    assert.equal(okAbs.status, 200);
    assert.equal(okAbs.body, '<fcpxml/>');
    const okName = await rawGet({ port, reqPath: '/api/download/' + encodeURIComponent('中文 source_cut.fcpxml') });
    assert.equal(okName.status, 200);

    // 负向：下载接口越界
    for (const p of [
      secret,                                   // 目录外绝对路径
      '../../secret.fcpxml',                    // 相对路径向上越界
      path.join(review, '..', '..', 'secret.fcpxml'),
      'link_cut.fcpxml',                        // 目录内软链接指向目录外
      '/etc/passwd',                            // 非导出产物扩展名
      'data.json',                              // 目录内但不是导出产物
    ]) {
      const r = await rawGet({ port, reqPath: '/api/download/' + encodeURIComponent(p) });
      assert.equal(r.status, 404, `download should refuse ${p}`);
      assert.ok(!r.body.includes('TOP-SECRET'));
    }
    assert.equal((await rawGet({ port, reqPath: '/api/download/%E0%A4%A' })).status, 400);

    // 负向：静态文件越界（原样发送 ../ 和编码后的 ../）
    for (const reqPath of ['/../../secret.txt', '/..%2F..%2Fsecret.txt', '/%2e%2e/%2e%2e/secret.txt', '/link.html']) {
      const r = await rawGet({ port, reqPath });
      assert.equal(r.status, 404, `static should refuse ${reqPath}`);
      assert.ok(!r.body.includes('TOP-SECRET'));
    }

    // 负向：非本机 Host（DNS 重绑定）和跨源 Origin
    assert.equal((await rawGet({ port, reqPath: '/', headers: { Host: 'evil.example.com' } })).status, 403);
    assert.equal((await rawGet({ port, reqPath: '/api/download/' + encodeURIComponent(inside), headers: { Origin: 'https://evil.example.com' } })).status, 403);

    // 负向：本机其他端口的网页（开发服务器、工作台）也不算审核页来源；同端口的审核页照常可用
    assert.equal((await rawGet({ port, reqPath: '/data.json', headers: { Origin: 'http://localhost:3000' } })).status, 403);
    assert.equal((await rawGet({ port, reqPath: '/data.json', headers: { Origin: `http://127.0.0.1:${port + 1}` } })).status, 403);
    assert.equal((await rawGet({ port, reqPath: '/data.json', headers: { Origin: `http://127.0.0.1:${port}` } })).status, 200);
    assert.equal((await rawGet({ port, reqPath: '/data.json', headers: { Origin: `http://localhost:${port}` } })).status, 200);
    // 不再发 CORS 通配头
    assert.equal((await rawGet({ port, reqPath: '/' })).headers['access-control-allow-origin'], undefined);

    // 非法 Range 回 416，服务不崩；合法 Range 照常 206
    fs.writeFileSync(path.join(review, 'audio.mp3'), '0123456789');
    for (const range of ['bytes=abc', 'bytes=100-', 'bytes=8-3', 'bytes=-0', 'bytes=-']) {
      assert.equal((await rawGet({ port, reqPath: '/video', headers: { Range: range } })).status, 416, `video ${range}`);
      assert.equal((await rawGet({ port, reqPath: '/audio.mp3', headers: { Range: range } })).status, 416, `audio ${range}`);
    }
    const tail = await rawGet({ port, reqPath: '/audio.mp3', headers: { Range: 'bytes=-3' } });
    assert.equal(tail.status, 206);
    assert.equal(tail.body, '789');
    const head = await rawGet({ port, reqPath: '/audio.mp3', headers: { Range: 'bytes=0-999' } });
    assert.equal(head.status, 206);
    assert.equal(head.body, '0123456789');
    assert.equal((await rawGet({ port, reqPath: '/' })).status, 200, '非法 Range 之后服务仍在运行');

    // 负向：从本机的局域网地址连接必须失败（服务只绑定 127.0.0.1）
    const lan = firstLanIPv4();
    if (lan) {
      await assert.rejects(rawGet({ host: lan, port, reqPath: '/' }), err => ['ECONNREFUSED', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(err.code));
    } else {
      t.diagnostic('没有局域网 IPv4 地址，跳过非本机地址连接检查');
    }
  } finally {
    if (child && child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
