import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTER_PATH = join(ROOT_DIR, 'adapter.mjs');
const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/u;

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

test('repository manifests and docs contain zero forbidden middle dots', () => {
  for (const rel of ['plugin.json', 'subagent-adapter.json', 'package.json', 'adapter.mjs', 'README.md', 'README_EN.md']) {
    const content = readFileSync(join(ROOT_DIR, rel), 'utf8');
    assert.equal(FORBIDDEN_DOT_RE.test(content), false, `${rel} must contain zero forbidden middle dots`);
  }
});

test('probe discovers version and models via pi --mode rpc --no-session --no-extensions --no-skills', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mod-probe-'));
  try {
    const fakePi = join(dir, 'fake-pi.mjs');
    writeFileSync(fakePi, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.7.0'); process.exit(0); }
const hasSafeFlags = args.includes('--no-session') && args.includes('--no-extensions') && args.includes('--no-skills');
let buf = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'get_available_models') {
      console.log(JSON.stringify({
        type: 'response',
        id: msg.id,
        success: true,
        data: {
          defaultModel: hasSafeFlags ? 'claude-sonnet-4' : 'missing-flags',
          models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200000 }]
        }
      }));
    }
  }
});
`, 'utf8');
    chmodSync(fakePi, 0o755);

    const res = await runAdapter('probe', { protocolVersion: 1, action: 'probe' }, { PI_CLI_BIN: fakePi });
    assert.equal(res.code, 0);
    assert.equal(res.events[0].available, true);
    assert.equal(res.events[0].version, '1.7.0');
    assert.equal(res.events[0].defaultModel, 'claude-sonnet-4');
    assert.equal(res.events[0].models[0].model, 'claude-sonnet-4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run enforces 4 permission tiers, waits for agent_settled across retries, handles prompt dispositions, and fails fast on blocking extension_ui_request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mod-run-'));
  try {
    const fakePi = join(dir, 'fake-pi-run.mjs');
    writeFileSync(fakePi, `#!${process.execPath}
const args = process.argv.slice(2);
const toolsIdx = args.indexOf('--tools');
const toolsVal = toolsIdx >= 0 ? args[toolsIdx + 1] : '';
const noExt = args.includes('--no-extensions');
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
      console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', delta: '{"path":"README.md","limit":80}' } }));
      console.log(JSON.stringify({ type: 'tool_execution_update', toolCallId: 't1', toolName: 'read' }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, result: 'ok' }));
      console.log(JSON.stringify({ type: 'agent_end', usage: { input: 50, output: 5, cacheRead: 0, totalTokens: 55 } }));
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'tools=' + toolsVal + ';noExt=' + noExt } }));
        console.log(JSON.stringify({ type: 'agent_settled', usage: { input: 100, output: 20, cacheRead: 10, totalTokens: 120 } }));
      }, 60);
    } else if (msg.type === 'abort') {
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');
    chmodSync(fakePi, 0o755);

    const nonExistentSessionsDir = join(dir, 'ephemeral-must-not-exist');

    const tiers = [
      ['read-only', 'tools=read,grep,find,ls;noExt=true'],
      ['workspace-write', 'tools=read,grep,find,ls,edit,write;noExt=true'],
      ['workspace-exec', 'tools=read,grep,find,ls,edit,write,bash;noExt=true'],
      ['full-access', 'tools=read,grep,find,ls,edit,write,bash;noExt=false']
    ];

    for (const [permission, expected] of tiers) {
      const okRes = await runAdapter('run', {
        protocolVersion: 1,
        action: 'run',
        prompt: 'Check readme',
        cwd: dir,
        permission,
        ephemeral: true
      }, { PI_CLI_BIN: fakePi, AGY_PI_SESSIONS_DIR: nonExistentSessionsDir });

      assert.equal(okRes.code, 0);
      assert.equal(okRes.events.find(e => e.type === 'done')?.text, expected);
    }

    // Ephemeral mode creates zero session folders/files on disk
    assert.equal(existsSync(nonExistentSessionsDir), false);

    // Prompt rejected (`success: false`) exits immediately with error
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

    // `data.disposition === "handled"` exits cleanly without waiting for agent_settled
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

    // Blocking extension_ui_request fails fast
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

test('multi-turn session persistence binds Pi get_state sessionFile on Turn 1, resumes via --session on Turn 2, and rejects invalid/missing sessionIds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mod-session-'));
  const sDir = join(dir, 'sessions');
  try {
    const fakePi = join(dir, 'fake-pi-session.mjs');
    writeFileSync(fakePi, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const sDirIdx = args.indexOf('--session-dir');
const sessionDir = sDirIdx >= 0 ? args[sDirIdx + 1] : '';
const sIdx = args.indexOf('--session');
let sessionFile = sIdx >= 0 ? args[sIdx + 1] : '';

if (sessionFile && !existsSync(sessionFile)) {
  console.error('No session found matching ' + sessionFile);
  process.exit(2);
}
if (!sessionFile && sessionDir) {
  sessionFile = join(sessionDir, '2026-12-08T06-00-00_uuid123.jsonl');
  writeFileSync(sessionFile, '', 'utf8');
}

let buf = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'get_state') {
      console.log(JSON.stringify({
        type: 'response',
        id: msg.id,
        success: true,
        data: {
          sessionId: 'uuid123',
          sessionFile,
          model: { id: 'claude-sonnet-4', contextWindow: 200000 }
        }
      }));
    } else if (msg.type === 'prompt') {
      const priorLines = sessionFile && existsSync(sessionFile)
        ? readFileSync(sessionFile, 'utf8').split('\\n').filter(Boolean).length
        : 0;
      if (sessionFile) {
        appendFileSync(sessionFile, JSON.stringify({ prompt: msg.message }) + '\\n', 'utf8');
      }
      console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'started' } }));
      console.log(JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'priorTurns=' + priorLines }
      }));
      console.log(JSON.stringify({ type: 'agent_settled', usage: { input: 20, output: 10, totalTokens: 30 } }));
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');
    chmodSync(fakePi, 0o755);

    // 1. Invalid sessionId fails fast without spawning
    const badSid = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'hi',
      cwd: dir,
      sessionId: '../escape',
      ephemeral: false
    }, { PI_CLI_BIN: fakePi, AGY_PI_SESSIONS_DIR: sDir });
    assert.notEqual(badSid.code, 0);
    assert.equal(badSid.events[0].code, 'invalid-session-id');

    // 2. Missing sessionId fails fast with session-not-found
    const missingSid = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'hi',
      cwd: dir,
      sessionId: 'pi_nonexistent999',
      ephemeral: false
    }, { PI_CLI_BIN: fakePi, AGY_PI_SESSIONS_DIR: sDir });
    assert.notEqual(missingSid.code, 0);
    assert.equal(missingSid.events[0].code, 'session-not-found');

    // 3. Turn 1 creates persistent session and binds Pi's actual JSONL file
    const turn1 = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'Turn one',
      cwd: dir,
      permission: 'read-only',
      ephemeral: false
    }, { PI_CLI_BIN: fakePi, AGY_PI_SESSIONS_DIR: sDir });
    assert.equal(turn1.code, 0);
    const init1 = turn1.events.find(e => e.type === 'init');
    const done1 = turn1.events.find(e => e.type === 'done');
    assert.ok(init1?.sessionId);
    assert.equal(done1?.sessionId, init1.sessionId);
    assert.equal(done1?.text, 'priorTurns=0');
    assert.equal(done1?.model, 'claude-sonnet-4');
    assert.match(done1?.resumeCommand || '', /pi --session .*2026-12-08T06-00-00_uuid123\.jsonl/);

    // 4. Turn 2 resumes the exact JSONL file via `--session` using Turn 1's sessionId
    const turn2 = await runAdapter('run', {
      protocolVersion: 1,
      action: 'run',
      prompt: 'Turn two',
      cwd: dir,
      permission: 'read-only',
      sessionId: done1.sessionId,
      ephemeral: false
    }, { PI_CLI_BIN: fakePi, AGY_PI_SESSIONS_DIR: sDir });
    assert.equal(turn2.code, 0);
    const done2 = turn2.events.find(e => e.type === 'done');
    assert.equal(done2?.sessionId, done1.sessionId);
    assert.equal(done2?.text, 'priorTurns=1');
    assert.ok(readdirSync(sDir).some(f => f === `${done1.sessionId}.meta.json`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
