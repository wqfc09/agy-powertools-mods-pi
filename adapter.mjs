// Agy Powertools Subagent Adapter v1 for upstream Pi CLI (`pi --mode rpc`).
// Aligned with https://docs.pi.dev/latest/rpc:
// - Strict LF/CRLF JSONL framing (preserves U+2028/U+2029 inside JSON strings)
// - Handles `response` (`success: false` error & `data.disposition === "handled"` fast exit)
// - Waits for `agent_settled` (not `agent_end`) so retries, overflow compaction, and follow-ups complete cleanly
// - Orderly stdin EOF shutdown before SIGTERM escalation, and fail-fast on blocking `extension_ui_request`.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PERMISSION_TOOLS = Object.freeze({
  'read-only': 'read,grep,find,ls',
  'workspace-write': 'read,grep,find,ls,edit,write',
  'workspace-exec': 'read,grep,find,ls,edit,write,bash'
});

const BLOCKING_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const SHUTDOWN_SIGTERM_DELAY_MS = 500;
const LEGACY_AGENT_END_FALLBACK_MS = 350;

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n');

function splitJsonlBuffer(buf) {
  const parts = buf.split('\n');
  const rest = parts.pop() ?? '';
  const lines = parts.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return { lines, rest };
}

async function readStdinJson() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw.trim() || '{}');
}

function resolvePiSpawn(args) {
  const bin = (process.env.PI_CLI_BIN || '').trim() || 'pi';
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) {
    return { cmd: process.execPath, args: [bin, ...args] };
  }
  return { cmd: bin, args };
}

function sessionsDir() {
  const dir = (process.env.AGY_PI_SESSIONS_DIR || '').trim()
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools-mods-pi', 'sessions');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function runQuickProcess(bin, args, timeoutMs = 2500) {
  return new Promise(resolve => {
    let stdout = '';
    let settled = false;
    const finish = val => { if (!settled) { settled = true; resolve(val); } };
    let child;
    try {
      const target = resolvePiSpawn(args);
      child = spawn(target.cmd, target.args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ ok: false, stdout: '', error: err?.message || String(err) });
      return;
    }
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} finish({ ok: false, stdout, error: 'timeout' }); }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8').on('data', d => { if (stdout.length < 32768) stdout += d; });
    child.once('error', err => { clearTimeout(timer); finish({ ok: false, stdout, error: err?.message || String(err) }); });
    child.once('close', code => { clearTimeout(timer); finish({ ok: code === 0, stdout }); });
  });
}

function probeModelsViaRpc(bin, timeoutMs = 2800) {
  return new Promise(resolve => {
    let settled = false;
    let buf = '';
    let models = [];
    let defaultModel = 'default';
    let child;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { child?.stdin?.end(); } catch {}
      setTimeout(() => { try { child?.kill('SIGTERM'); } catch {} }, 200).unref?.();
      resolve({ defaultModel, models });
    };
    try {
      const target = resolvePiSpawn(['--mode', 'rpc', '--no-session']);
      child = spawn(target.cmd, target.args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    const send = obj => {
      try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
    };
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      const framed = splitJsonlBuffer(buf);
      buf = framed.rest;
      for (const raw of framed.lines) {
        if (!raw.trim()) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.type === 'response' && msg.id === 'probe_models') {
          const list = Array.isArray(msg.data?.models) ? msg.data.models : (Array.isArray(msg.data) ? msg.data : []);
          models = list
            .map(m => {
              const id = typeof m === 'string' ? m : (m?.id || m?.model || '');
              if (!id) return null;
              return {
                model: String(id),
                ...(m?.name ? { displayName: String(m.name) } : {}),
                ...(Number.isFinite(Number(m?.contextWindow)) ? { contextWindow: Math.floor(Number(m.contextWindow)) } : {})
              };
            })
            .filter(Boolean)
            .slice(0, 64);
          if (msg.data?.defaultModel) defaultModel = String(msg.data.defaultModel);
          clearTimeout(timer);
          finish();
        }
      }
    });
    child.once('error', () => { clearTimeout(timer); finish(); });
    child.once('close', () => { clearTimeout(timer); finish(); });
    send({ id: 'probe_models', type: 'get_available_models' });
  });
}

async function handleProbe() {
  const ver = await runQuickProcess('', ['--version'], 2000);
  if (!ver.ok) {
    emit({ available: false, error: ver.error || 'pi CLI not found in PATH' });
    return;
  }
  const version = (ver.stdout.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] || ver.stdout.trim()).slice(0, 40);
  const rpcInfo = await probeModelsViaRpc('', 2200);
  emit({
    available: true,
    version,
    defaultModel: rpcInfo.defaultModel || 'default',
    models: rpcInfo.models
  });
}

async function handleRun(req) {
  const permission = Object.hasOwn(PERMISSION_TOOLS, req.permission) ? req.permission : 'read-only';
  const toolsList = PERMISSION_TOOLS[permission];
  const ephemeral = Boolean(req.ephemeral);
  const requestedSid = typeof req.sessionId === 'string' && SESSION_ID_RE.test(req.sessionId.trim())
    ? req.sessionId.trim()
    : '';
  const activeSid = ephemeral ? '' : (requestedSid || `pi_${randomBytes(6).toString('hex')}`);
  const sDir = ephemeral ? '' : sessionsDir();
  const sessionFile = (!ephemeral && activeSid) ? join(sDir, `${activeSid}.jsonl`) : '';

  const args = ['--mode', 'rpc', '--tools', toolsList];
  if (ephemeral) {
    args.push('--no-session');
  } else {
    args.push('--session-dir', sDir);
    if (sessionFile && existsSync(sessionFile)) {
      args.push('--session', sessionFile);
    }
  }
  if (req.model && req.model !== 'default') {
    args.push('--model', String(req.model));
  }
  if (req.reasoningEffort) {
    args.push('--thinking', String(req.reasoningEffort));
  }

  emit({
    type: 'init',
    ...(activeSid ? { sessionId: activeSid } : {}),
    model: req.model || 'default'
  });

  const target = resolvePiSpawn(args);
  const child = spawn(target.cmd, target.args, {
    cwd: req.cwd || process.cwd(),
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const send = obj => {
    try {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(JSON.stringify(obj) + '\n');
      }
    } catch {}
  };

  let aborting = false;
  let shuttingDown = false;
  let legacySettleTimer = null;
  const clearLegacySettleTimer = () => {
    if (legacySettleTimer) {
      clearTimeout(legacySettleTimer);
      legacySettleTimer = null;
    }
  };

  const shutdownChild = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearLegacySettleTimer();
    try { child.stdin.end(); } catch {}
    setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, SHUTDOWN_SIGTERM_DELAY_MS).unref?.();
  };

  const onSigTerm = () => {
    if (aborting) return;
    aborting = true;
    clearLegacySettleTimer();
    send({ id: 'abort_1', type: 'abort' });
    setTimeout(() => { shutdownChild(); }, 250).unref?.();
  };
  process.once('SIGTERM', onSigTerm);
  process.once('SIGINT', onSigTerm);

  let buf = '';
  let errText = '';
  let finalText = '';
  let blockedPromptError = '';
  let promptRejectedError = '';
  let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };

  child.stdout.setEncoding('utf8').on('data', chunk => {
    buf += chunk;
    const framed = splitJsonlBuffer(buf);
    buf = framed.rest;
    for (const raw of framed.lines) {
      if (!raw.trim()) continue;
      let ev;
      try { ev = JSON.parse(raw); } catch { continue; }
      const evType = String(ev.type || '');

      // Any new run/retry/compaction activity after a low-level `agent_end` cancels legacy fallback close
      if (evType !== 'agent_end' && evType !== 'agent_settled') {
        clearLegacySettleTimer();
      }

      if (evType === 'response') {
        if (ev.id === 'prompt_1' || ev.command === 'prompt' || ev.command === 'parse') {
          if (ev.success === false) {
            promptRejectedError = String(ev.error || 'Pi rejected prompt command');
            emit({ type: 'error', code: 'prompt-rejected', message: promptRejectedError });
            shutdownChild();
            continue;
          }
          // Official Pi RPC contract: if disposition === 'handled', no run started so agent_settled won't fire
          if (ev.data?.disposition === 'handled') {
            if (typeof ev.data?.message === 'string' && ev.data.message && !finalText) {
              finalText = ev.data.message;
            }
            shutdownChild();
          }
        }
        continue;
      }

      if (evType === 'extension_ui_request') {
        const method = String(ev.method || '');
        if (BLOCKING_UI_METHODS.has(method)) {
          send({
            type: 'extension_ui_response',
            id: ev.id,
            ...(ev.requestGeneration !== undefined ? { requestGeneration: ev.requestGeneration } : {}),
            cancelled: true
          });
          const title = String(ev.title || ev.message || method).slice(0, 180);
          blockedPromptError = `Pi 扩展请求交互确认（无头模式已快速中止）：${title}`;
          emit({ type: 'error', code: 'needs-input', message: blockedPromptError });
          send({ id: 'abort_ui', type: 'abort' });
          shutdownChild();
        }
        continue;
      }

      if (evType === 'message_update') {
        const deltaType = String(ev.assistantMessageEvent?.type || ev.deltaType || '');
        const text = String(ev.assistantMessageEvent?.delta ?? ev.delta ?? ev.text ?? '');
        if (!text) continue;
        if (deltaType === 'thinking_delta' || deltaType === 'thinking') {
          emit({ type: 'thinking', text });
        } else {
          finalText += text;
          emit({ type: 'delta', text });
        }
        continue;
      }

      if (evType === 'tool_execution_start') {
        emit({
          type: 'tool_start',
          id: String(ev.toolCallId || ev.id || ''),
          name: String(ev.toolName || ev.name || 'tool'),
          ...(ev.args?.path ? { path: String(ev.args.path) } : {})
        });
        continue;
      }

      if (evType === 'tool_execution_update') {
        emit({ type: 'phase', phase: 'tool' });
        continue;
      }

      if (evType === 'tool_execution_end') {
        emit({
          type: 'tool_end',
          id: String(ev.toolCallId || ev.id || ''),
          name: String(ev.toolName || ev.name || 'tool'),
          ok: ev.isError !== true && ev.ok !== false,
          ...(ev.args?.path ? { path: String(ev.args.path) } : {}),
          ...(typeof ev.result === 'string' ? { output: ev.result.slice(0, 2000) } : {})
        });
        continue;
      }

      if (evType === 'message_end' || evType === 'agent_end' || evType === 'agent_settled') {
        const msgUsage = ev.message?.usage || ev.usage;
        if (msgUsage && typeof msgUsage === 'object') {
          usage = {
            inputTokens: Math.max(0, Number(msgUsage.input ?? msgUsage.inputTokens ?? 0) || 0),
            outputTokens: Math.max(0, Number(msgUsage.output ?? msgUsage.outputTokens ?? 0) || 0),
            cachedInputTokens: Math.max(0, Number(msgUsage.cacheRead ?? msgUsage.cachedInputTokens ?? 0) || 0),
            totalTokens: Math.max(0, Number(msgUsage.totalTokens ?? 0) || 0)
          };
          if (!usage.totalTokens) usage.totalTokens = usage.inputTokens + usage.outputTokens;
          emit({ type: 'usage', ...usage });
        }
        if (evType === 'message_end' && typeof ev.message?.text === 'string' && ev.message.text) {
          finalText = ev.message.text;
        }
        if (evType === 'agent_settled') {
          shutdownChild();
        } else if (evType === 'agent_end') {
          // Wait for `agent_settled` so automatic retries / overflow compaction aren't killed prematurely,
          // while providing a graceful fallback for older Pi versions that only emit `agent_end`.
          clearLegacySettleTimer();
          legacySettleTimer = setTimeout(() => {
            legacySettleTimer = null;
            shutdownChild();
          }, LEGACY_AGENT_END_FALLBACK_MS);
          legacySettleTimer.unref?.();
        }
      }
    }
  });

  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (errText.length < 4096) errText += chunk;
  });

  const combinedPrompt = req.systemPrompt
    ? `${req.systemPrompt}\n\n${req.prompt}`
    : String(req.prompt || '');
  send({ id: 'prompt_1', type: 'prompt', message: combinedPrompt });

  await new Promise(resolve => {
    child.once('error', err => {
      clearLegacySettleTimer();
      emit({ type: 'error', message: err?.message || String(err) });
      process.exitCode = 1;
      resolve();
    });
    child.once('close', code => {
      clearLegacySettleTimer();
      if (blockedPromptError || promptRejectedError || aborting) {
        process.exitCode = 1;
        resolve();
        return;
      }
      if (code !== 0 && !finalText.trim()) {
        emit({ type: 'error', message: errText.trim() || `pi exited with code ${code}` });
        process.exitCode = 1;
        resolve();
        return;
      }
      emit({
        type: 'done',
        text: finalText.trim(),
        ...(activeSid ? { sessionId: activeSid } : {}),
        model: req.model || 'default',
        ...(!ephemeral && sessionFile ? { resumeCommand: `pi --session ${sessionFile}` } : {})
      });
      resolve();
    });
  });
}

const req = await readStdinJson();
const action = process.argv[2] || req.action || 'probe';
if (action === 'probe') {
  await handleProbe();
} else if (action === 'run') {
  await handleRun(req);
} else {
  emit({ type: 'error', message: `Unsupported action: ${action}` });
  process.exit(1);
}
