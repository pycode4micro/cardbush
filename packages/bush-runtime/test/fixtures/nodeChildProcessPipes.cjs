const assert = require('node:assert/strict');
const { execFile, fork, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { promisify } = require('node:util');

function result(child) {
  let stdout = '', stderr = '';
  child.stdout?.on('data', data => { stdout += data; });
  child.stderr?.on('data', data => { stderr += data; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function exercise(mode, outside) {
  const node = process.execPath;
  if (mode === 'ipc-child') {
    process.once('message', ({ text }) => process.send({ echoed: text }, () => process.disconnect()));
    return;
  }
  if (mode === 'spawn') {
    const script = 'process.stdin.on("data", data => process.stdout.write(data)); console.error("diagnostic"); process.exitCode=7;';
    const child = spawn(node, ['-e', script], { stdio: 'pipe' });
    const completed = result(child);
    child.stdin.end('payload');
    const receipt = await completed;
    assert.deepEqual({ ...receipt, stderr: receipt.stderr.trim() }, { code: 7, signal: null, stdout: 'payload', stderr: 'diagnostic' });
  } else if (mode === 'sync') {
    const reply = spawnSync(node, ['-e', 'process.stdout.write(require("node:fs").readFileSync(0))'], { input: 'sync-payload', encoding: 'utf8' });
    assert.equal(reply.status, 0, reply.error ?? reply.stderr);
    assert.equal(reply.stdout, 'sync-payload');
  } else if (mode === 'exec') {
    const childScript = 'const fs = require("node:fs"); for (const action of [() => fs.readFileSync(process.argv[1]), () => fs.writeFileSync(process.argv[1], "unexpected")]) { try { action(); process.exit(3); } catch (error) { if (!["EACCES", "EPERM"].includes(error.code)) throw error; } } console.log("scope-retained");';
    const reply = await promisify(execFile)(node, ['-e', childScript, outside]);
    assert.equal(reply.stdout.trim(), 'scope-retained');
  } else if (mode === 'fork') {
    const child = fork('nodeChildProcessPipes.cjs', ['ipc-child'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const completed = result(child);
    let message;
    child.on('message', value => { message = value; });
    child.send({ text: 'private IPC' });
    assert.equal((await completed).code, 0);
    assert.deepEqual(message, { echoed: 'private IPC' });
  } else if (mode === 'extra-descriptors') {
    const script = 'const fs = require("node:fs"); const size = Number(process.argv[1]); const buffer = Buffer.alloc(size); assert.equal(fs.readSync(3, buffer), size); fs.writeSync(4, buffer);';
    const marker = 'fd-payload';
    const child = spawn(node, ['-e', 'const assert = require("node:assert/strict");' + script, String(marker.length)], {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    const completed = result(child);
    let echoed = '';
    child.stdio[4].on('data', value => { echoed += value; });
    child.stdio[3].end(marker);
    const receipt = await completed;
    assert.equal(receipt.code, 0, receipt.stderr);
    assert.equal(echoed, marker);
  } else {
    throw Error(`Unknown fixture mode ${mode}`);
  }
  console.log(`passed ${mode}`);
}

exercise(...process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
