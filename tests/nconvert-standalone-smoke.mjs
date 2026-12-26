import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as agent from '../src/agents/nconvert/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineRoot = path.resolve(repoRoot, '..', 'nConvert');
const suffix = process.platform === 'win32' ? '.exe' : '';
const serviceBinary = path.join(engineRoot, 'target', 'debug', `nconvert-service${suffix}`);
const workerBinary = path.join(engineRoot, 'target', 'debug', `nconvert-worker${suffix}`);
assert.ok(fs.existsSync(serviceBinary), `build ${serviceBinary} first`);
assert.ok(fs.existsSync(workerBinary), `build ${workerBinary} first`);

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nconvert-mcp-e2e-'));
const storageRoot = path.join(temporary, 'storage');
fs.mkdirSync(storageRoot, { recursive: true });
fs.copyFileSync(path.join(engineRoot, 'corpus', 'tika', 'testWORD.docx'), path.join(storageRoot, 'input.docx'));
const ingestDir = path.join(storageRoot, 'ingest');
const port = await freePort();
const serviceConfig = path.join(temporary, 'config.json');
fs.writeFileSync(serviceConfig, JSON.stringify({
  server: { host: '127.0.0.1', port },
  storage: { inputRoot: storageRoot, ingestDir },
  conversion: {
    workerPath: workerBinary,
    pdfiumPath: path.join(engineRoot, 'napi', 'pdfium', 'bin'),
    maxConcurrent: 1,
    timeoutSeconds: 30
  },
  logging: { logsDir: path.join(temporary, 'service-logs'), level: 'info', retentionDays: 1 }
}, null, 2));

let serviceOutput = '';
const service = spawn(serviceBinary, [], {
  env: { ...process.env, NCONVERT_CONFIG: serviceConfig },
  stdio: ['ignore', 'pipe', 'pipe']
});
service.stdout.on('data', chunk => { serviceOutput += chunk.toString(); });
service.stderr.on('data', chunk => { serviceOutput += chunk.toString(); });
const base = `http://127.0.0.1:${port}`;

try {
  await waitForHealth();
  const baseConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config.json'), 'utf8'));
  baseConfig.agents.nconvert.serviceUrl = base;
  baseConfig.agents.storage.root = storageRoot;
  const initialized = await agent.init({ config: baseConfig });
  assert.equal(initialized.status, 'proxying');
  assert.match(initialized.converter, /^nconvert \d/);

  const capabilities = await agent.nconvert_capabilities();
  assert.equal(capabilities.capabilities.engine.name, 'nconvert');
  assert.equal(capabilities.capabilities.storage.database, false);
  assert.equal(capabilities.capabilities.depths.deep, false);

  const converted = await agent.nconvert_convert({ path: 'input.docx', force: true });
  assert.equal(converted.result.format, 'docx');
  assert.equal(converted.manifest.depth, 'mechanical');
  assert.equal(converted.reused, false);
  assert.equal(converted.job, undefined);
  assert.match(converted.content[0].text, /section\(s\)/);
  const itemDir = path.join(ingestDir, converted.result.id);
  assert.ok(fs.existsSync(path.join(itemDir, 'document.md')));
  assert.ok(fs.existsSync(path.join(itemDir, 'original.docx')));
  assert.ok(fs.existsSync(path.join(itemDir, 'item.json')));

  const reused = await agent.nconvert_convert({ path: 'input.docx' });
  assert.equal(reused.result.id, converted.result.id);
  assert.match(reused.content[0].text, /^Already ingested/);

  await assert.rejects(() => agent.nconvert_convert({ path: 'input.docx', depth: 'deep' }), /not available|not_implemented/i);
  await assert.rejects(
    () => agent.nconvert_convert({ path: path.join(engineRoot, 'corpus', 'tika', 'testPDF_Version.11.x.PDFA-1b.pdf') }),
    /OCR|text layer/i
  );
  await assert.rejects(() => agent.nconvert_convert({ path: 'input.docx', verify: true }), /does not accept verify/);
  await assert.rejects(() => agent.nconvert_jobs(), /job history is not persisted/);
  await assert.rejects(() => agent.nconvert_fetch({ item: converted.result.id, layer: 'document' }), /layer reading is not exposed/);

  console.log(`Standalone nConvert MCP smoke passed: ${converted.result.id}`);
} catch (error) {
  console.error(serviceOutput);
  throw error;
} finally {
  await agent.shutdown();
  if (service.exitCode === null && service.signalCode === null) {
    service.kill();
    await Promise.race([
      new Promise(resolve => service.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 5000))
    ]);
  }
  fs.rmSync(temporary, { recursive: true, force: true });
}

async function waitForHealth() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (service.exitCode !== null) throw new Error(`service exited ${service.exitCode}\n${serviceOutput}`);
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`service did not become healthy\n${serviceOutput}`);
}

async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}
