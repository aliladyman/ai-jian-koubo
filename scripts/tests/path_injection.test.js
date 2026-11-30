'use strict';
// 文件夹名、文件名里带 $()、反引号、引号、& 这类字符时：不能被当成命令执行，流程也不能因此出错。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPTS = path.resolve(__dirname, '..');

// 在 root 下递归找注入留下的标记文件
function findMarkers(root) {
  const hits = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.name.startsWith('INJECTED')) hits.push(p);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return hits;
}

test('启动脚本：怪路径原样传给 node，不执行路径里的命令', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inj-launcher-'));
  try {
    const piece = path.join(root, 'piece$(touch INJECTED_DIR)`touch INJECTED_BT`"q $HOME');
    const review = path.join(piece, '剪口播', '3_审核');
    fs.mkdirSync(review, { recursive: true });
    const video = path.join(piece, "v$(touch INJECTED_FILE) 'x'.mp4");
    fs.writeFileSync(video, 'x');
    // 假 node：只把收到的参数逐行写出来，不真的起服务
    const fakeBin = path.join(root, 'bin');
    fs.mkdirSync(fakeBin);
    const argsOut = path.join(root, 'args.txt');
    fs.writeFileSync(path.join(fakeBin, 'node'), `#!/bin/bash\nprintf '%s\\n' "$PWD" "$@" > ${JSON.stringify(argsOut)}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, SERVE_REVIEW_NO_SPAWN: '1' };
    execFileSync('bash', [path.join(SCRIPTS, 'serve_review.sh'), review, video, path.join(SCRIPTS, 'review_server.js'), '18999'],
      { cwd: root, env, stdio: 'pipe' });
    const launcher = fs.readdirSync(review).find(n => n.startsWith('启动审核服务'));
    assert.ok(launcher, '应生成启动脚本');
    execFileSync('bash', [path.join(review, launcher)], { cwd: root, env, stdio: 'pipe' });
    const lines = fs.readFileSync(argsOut, 'utf8').split('\n');
    assert.equal(fs.realpathSync(lines[0]), fs.realpathSync(review));
    assert.equal(lines[1], path.join(SCRIPTS, 'review_server.js'));
    assert.equal(lines[2], '18999');
    assert.equal(lines[3], video);
    assert.deepEqual(findMarkers(root), []);
    // 端口不是数字时拒绝生成
    assert.throws(() => execFileSync('bash', [path.join(SCRIPTS, 'serve_review.sh'), review, video, path.join(SCRIPTS, 'review_server.js'), '1;touch INJECTED_PORT'],
      { cwd: root, env, stdio: 'pipe' }));
    assert.deepEqual(findMarkers(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('声学边界：音频路径带特殊字符也能解码，且不执行命令', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inj-audio-'));
  try {
    const dir = path.join(root, 'p$(touch INJECTED_AUDIO)`touch INJECTED_AUDIO_BT`"q');
    fs.mkdirSync(dir);
    const audio = path.join(dir, 'audio.mp3');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', 'file:' + audio]);
    const { decodeEnvelope } = require('../lib/refine_boundaries');
    const env = decodeEnvelope(audio, 8000, 10);
    assert.ok(env.length > 50, '应解出包络');
    assert.deepEqual(findMarkers(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('FCPXML：文件名里的 & < " 会被转义，工程文件是合法 XML', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inj-fcpxml-'));
  const cwd = process.cwd();
  try {
    const video = path.join(root, 'Q&A "实测" <1>.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64:r=30:d=1', '-f', 'lavfi', '-i', 'sine=duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', 'file:' + video]);
    process.chdir(root);
    const { buildFcpxml } = require('../lib/fcpxml');
    const { xml } = buildFcpxml({ videoFile: video, deleteList: [], silencePeriods: [], cutOpts: { preserveNaturalPauses: true } });
    assert.ok(xml.includes('name="Q&amp;A &quot;实测&quot; &lt;1&gt;"'));
    const xmlFile = path.join(root, 'out.fcpxml');
    fs.writeFileSync(xmlFile, xml);
    execFileSync('python3', ['-I', '-c', 'import sys, xml.dom.minidom; xml.dom.minidom.parse(sys.argv[1])', xmlFile]);
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
