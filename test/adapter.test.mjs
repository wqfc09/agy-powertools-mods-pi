import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'adapter.mjs');

function runAdapter(action, payload, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ADAPTER_PATH, action], {
      env: { ...process.env, ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.once('error', reject);
    child.once('close', code => {
      const events = stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      resolve({ code, events, stderr });
    });
    child.stdin.end(JSON.stringify(payload) + '\n');
  });
}

test('probe discovers version and models via pi --mode rpc', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mod-probe-'));
  try {
    const fakePi = join(dir, 'fake-pi.mjs');
    writeFileSync(fakePi, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.4.2'); process.exit(0); }
let buf = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'get_available_models') {
      console.log(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { defaultModel: 'claude-sonnet-4', models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200000 }] } }));
    }
  }
});
`, 'utf8');
    chmodSync(fakePi, 0o755);

    const res = await runAdapter('probe', { protocolVersion: 1, action: 'probe' }, { PI_CLI_BIN: fakePi });
    assert.equal(res.code, 0);
    assert.equal(res.events[0].available, true);
    assert.equal(res.events[0].version, '1.4.2');
    assert.equal(res.events[0].models[0].model, 'claude-sonnet-4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run enforces --tools whitelist, waits for agent_settled across post-agent_end retries, handles prompt response errors/dispositions, and fails fast on blocking extension_ui_request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mod-run-'));
  try {
    const fakePi = join(dir, 'fake-pi-run.mjs');
    writeFileSync(fakePi, `#!${process.execPath}
const args = process.argv.slice(2);
const toolsIdx = args.indexOf('--tools');
const toolsVal = toolsIdx >= 0 ? args[toolsIdx + 1] : '';
let buf = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'prompt') {
      if (msg.message.includes('REJECT_PROMPT')) {
        console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: false, error: 'Model not found: bad/model' }));
        return;
      }
      if (msg.message.includes('HANDLED_DISPOSITION')) {
        console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'handled', message: 'Slash handled' } }));
        return;
      }
      console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'started' } }));
      if (msg.message.includes('TRIGGER_UI_BLOCK')) {
        console.log(JSON.stringify({ type: 'extension_ui_request', id: 'ui_1', method: 'confirm', title: 'Approve deploy?' }));
        return;
      }
      console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'README.md' } }));
      console.log(JSON.stringify({ type: 'tool_execution_update', toolCallId: 't1', toolName: 'read' }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, result: 'ok' }));
      // Emit low-level agent_end first, then simulate post-compaction retry before agent_settled!
      console.log(JSON.stringify({ type: 'agent_end', usage: { input: 50, output: 5, cacheRead: 0, totalTokens: 55 } }));
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'tools=' + toolsVal } }));
        console.log(JSON.stringify({ type: 'agent_settled', usage: { input: 100, output: 20, cacheRead: 10, totalTokens: 120 } }));
      }, 80);
    } else if (msg.type === 'abort') {
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');
    chmodSync(fakePi, 0o755);

    // 1. Waits past agent_end for post-compaction retry until agent_settled
    const okRes = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'Check readme',
      cwd: dir,
      permission: 'read-only',
      ephemeral: true
    }, { PI_CLI_BIN: fakePi });

    assert.equal(okRes.code, 0);
    assert.ok(okRes.events.some(e => e.type === 'tool_start' && e.name === 'read'));
    const done = okRes.events.find(e => e.type === 'done');
    assert.equal(done.text, 'tools=read,grep,find,ls');

    // 2. Prompt rejected (`success: false`) exits immediately with error
    const rejRes = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'REJECT_PROMPT',
      cwd: dir,
      permission: 'read-only',
      ephemeral: true
    }, { PI_CLI_BIN: fakePi });
    assert.notEqual(rejRes.code, 0);
    assert.ok(rejRes.events.some(e => e.type === 'error' && e.code === 'prompt-rejected'));

    // 3. `data.disposition === "handled"` exits cleanly without waiting for agent_settled
    const handledRes = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'HANDLED_DISPOSITION',
      cwd: dir,
      permission: 'read-only',
      ephemeral: true
    }, { PI_CLI_BIN: fakePi });
    assert.equal(handledRes.code, 0);
    assert.equal(handledRes.events.find(e => e.type === 'done')?.text, 'Slash handled');

    // 4. Blocking extension_ui_request fails fast
    const blockedRes = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'TRIGGER_UI_BLOCK',
      cwd: dir,
      permission: 'read-only',
      ephemeral: true
    }, { PI_CLI_BIN: fakePi });

    assert.notEqual(blockedRes.code, 0);
    assert.ok(blockedRes.events.some(e => e.type === 'error' && e.code === 'needs-input'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
