// Agy Powertools Subagent Adapter v1 for upstream Pi CLI (`pi --mode rpc`).
// Aligned with https://docs.pi.dev/latest/rpc & Agy Powertools Companion Adapter v1:
// - Strict LF/CRLF JSONL framing (preserves U+2028/U+2029 inside JSON strings)
// - Enforces 4 permission tiers (read-only / workspace-write / workspace-exec / full-access)
// - Persists & validates real multi-turn `.jsonl` session paths inside plugin_data via `get_state`
// - Handles `response` (`success: false` error & `data.disposition === "handled"` fast exit)
// - Waits for `agent_settled` (with legacy `agent_end` fallback) across compaction & retries
// - Sends `clear_queue` before `abort` on cancellation, closes stdin cleanly, and fails fast on blocking `extension_ui_request`.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const PERMISSION_PROFILES = Object.freeze({
  'read-only': Object.freeze({ tools: 'read,grep,find,ls', disableExtensions: true }),
  'workspace-write': Object.freeze({ tools: 'read,grep,find,ls,edit,write', disableExtensions: true }),
  'workspace-exec': Object.freeze({ tools: 'read,grep,find,ls,edit,write,bash', disableExtensions: true }),
  'full-access': Object.freeze({ tools: 'read,grep,find,ls,edit,write,bash', disableExtensions: false })
});

const EFFORT_TO_THINKING = Object.freeze({
  none: 'off',
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh'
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

function isPathInsideDir(dirPath, candidatePath) {
  try {
    const realDir = realpathSync(dirPath);
    const parentReal = existsSync(candidatePath) ? realpathSync(dirname(candidatePath)) : realpathSync(dirname(resolve(candidatePath)));
    const targetComparable = existsSync(candidatePath)
      ? realpathSync(candidatePath)
      : join(parentReal, relative(dirname(resolve(candidatePath)), resolve(candidatePath)));
    const a = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    const b = process.platform === 'win32' ? targetComparable.toLowerCase() : targetComparable;
    if (a === b) return false;
    const rel = relative(a, b);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function isContainedRegularFile(dirPath, candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  try {
    const st = lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return isPathInsideDir(dirPath, candidatePath);
  } catch {
    return false;
  }
}

function sessionMetaPath(sDir, sid) {
  return join(sDir, `${sid}.meta.json`);
}

function writeSessionMeta(sDir, sid, sessionFile, piSessionId = '') {
  if (!sDir || !sid || !sessionFile) return;
  if (!isPathInsideDir(sDir, sessionFile)) return;
  const metaFile = sessionMetaPath(sDir, sid);
  const tmpFile = `${metaFile}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpFile, JSON.stringify({
      sessionId: sid,
      sessionFile,
      ...(piSessionId ? { piSessionId } : {}),
      updatedAt: Date.now()
    }), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpFile, metaFile);
  } catch {}
}

function resolveExistingSessionFile(sDir, sid) {
  const metaFile = sessionMetaPath(sDir, sid);
  if (isContainedRegularFile(sDir, metaFile)) {
    try {
      const parsed = JSON.parse(readFileSync(metaFile, 'utf8'));
      if (typeof parsed?.sessionFile === 'string' && isContainedRegularFile(sDir, parsed.sessionFile)) {
        return parsed.sessionFile;
      }
    } catch {}
  }
  const directFile = join(sDir, `${sid}.jsonl`);
  if (isContainedRegularFile(sDir, directFile)) {
    return directFile;
  }
  try {
    for (const entry of readdirSync(sDir)) {
      if (!entry.endsWith('.jsonl')) continue;
      if (entry === `${sid}.jsonl` || entry.endsWith(`_${sid}.jsonl`)) {
        const candidate = join(sDir, entry);
        if (isContainedRegularFile(sDir, candidate)) return candidate;
      }
    }
  } catch {}
  return '';
}

function listJsonlFiles(sDir) {
  try {
    return readdirSync(sDir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => join(sDir, name))
      .filter(full => isContainedRegularFile(sDir, full));
  } catch {
    return [];
  }
}

function formatResumeCommand(sessionFile) {
  if (!sessionFile) return '';
  return /\s/.test(sessionFile) ? `pi --session "${sessionFile.replace(/"/g, '\\"')}"` : `pi --session ${sessionFile}`;
}

function runQuickProcess(args, timeoutMs = 2500) {
  return new Promise(resolveRun => {
    let stdout = '';
    let settled = false;
    const finish = val => { if (!settled) { settled = true; resolveRun(val); } };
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

function probeModelsViaRpc(timeoutMs = 2800) {
  return new Promise(resolveProbe => {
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
      resolveProbe({ defaultModel, models });
    };
    try {
      const target = resolvePiSpawn(['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills']);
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
              if (!id || id === 'default') return null;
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
  const ver = await runQuickProcess(['--version'], 2000);
  if (!ver.ok) {
    emit({ available: false, error: ver.error || 'pi CLI not found in PATH' });
    return;
  }
  const version = (ver.stdout.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] || ver.stdout.trim()).slice(0, 40);
  const rpcInfo = await probeModelsViaRpc(2200);
  emit({
    available: true,
    version,
    defaultModel: rpcInfo.defaultModel || 'default',
    models: rpcInfo.models
  });
}

async function handleRun(req) {
  const permissionKey = Object.hasOwn(PERMISSION_PROFILES, req.permission) ? req.permission : 'read-only';
  const profile = PERMISSION_PROFILES[permissionKey];
  const ephemeral = Boolean(req.ephemeral);

  const rawRequestedSid = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  if (!ephemeral && rawRequestedSid && !SESSION_ID_RE.test(rawRequestedSid)) {
    emit({ type: 'error', code: 'invalid-session-id', message: 'Invalid sessionId format' });
    process.exitCode = 1;
    return;
  }

  const sDir = ephemeral ? '' : sessionsDir();
  let resolvedSessionFile = '';
  if (!ephemeral && rawRequestedSid) {
    resolvedSessionFile = resolveExistingSessionFile(sDir, rawRequestedSid);
    if (!resolvedSessionFile) {
      emit({
        type: 'error',
        code: 'session-not-found',
        message: `Pi session not found in plugin_data: ${rawRequestedSid}`
      });
      process.exitCode = 1;
      return;
    }
  }

  const activeSid = ephemeral ? '' : (rawRequestedSid || `pi_${randomBytes(6).toString('hex')}`);
  const preExistingJsonl = (!ephemeral && !resolvedSessionFile) ? new Set(listJsonlFiles(sDir)) : null;

  const args = ['--mode', 'rpc', '--tools', profile.tools];
  if (profile.disableExtensions) {
    args.push('--no-extensions');
  }
  if (ephemeral) {
    args.push('--no-session');
  } else {
    args.push('--session-dir', sDir);
    if (resolvedSessionFile) {
      args.push('--session', resolvedSessionFile);
    }
  }
  if (req.model && req.model !== 'default') {
    args.push('--model', String(req.model));
  }
  const mappedThinking = req.reasoningEffort
    ? (EFFORT_TO_THINKING[String(req.reasoningEffort).trim()] || String(req.reasoningEffort).trim())
    : '';
  if (mappedThinking) {
    args.push('--thinking', mappedThinking);
  }

  let activeModel = req.model || 'default';
  emit({
    type: 'init',
    ...(activeSid ? { sessionId: activeSid } : {}),
    model: activeModel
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
    send({ id: 'clear_1', type: 'clear_queue' });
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
  let piReportedSessionId = '';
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

      if (evType !== 'agent_end' && evType !== 'agent_settled') {
        clearLegacySettleTimer();
      }

      if (evType === 'response') {
        if (ev.id === 'state_init' && ev.success !== false && ev.data && typeof ev.data === 'object') {
          if (typeof ev.data.sessionId === 'string' && SESSION_ID_RE.test(ev.data.sessionId.trim())) {
            piReportedSessionId = ev.data.sessionId.trim();
          }
          if (!ephemeral && typeof ev.data.sessionFile === 'string' && ev.data.sessionFile.trim()) {
            const candidate = ev.data.sessionFile.trim();
            if (isPathInsideDir(sDir, candidate)) {
              resolvedSessionFile = candidate;
              writeSessionMeta(sDir, activeSid, resolvedSessionFile, piReportedSessionId);
            }
          }
          const stateModel = typeof ev.data.model === 'string'
            ? ev.data.model
            : (typeof ev.data.model?.id === 'string' ? ev.data.model.id : '');
          const stateCw = Number(ev.data.model?.contextWindow ?? ev.data.contextWindow);
          if (stateModel && stateModel !== 'default') {
            activeModel = stateModel;
          }
          if ((stateModel && stateModel !== 'default') || (Number.isFinite(stateCw) && stateCw >= 1024)) {
            emit({
              type: 'phase',
              phase: 'thinking',
              ...(activeSid ? { sessionId: activeSid } : {}),
              model: activeModel,
              ...(Number.isFinite(stateCw) && stateCw >= 1024 ? { contextWindow: Math.floor(stateCw) } : {})
            });
          }
          continue;
        }

        if (ev.id === 'prompt_1' || ev.command === 'prompt' || ev.command === 'parse') {
          if (ev.success === false) {
            promptRejectedError = String(ev.error || 'Pi rejected prompt command');
            emit({ type: 'error', code: 'prompt-rejected', message: promptRejectedError });
            shutdownChild();
            continue;
          }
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
          send({ id: 'clear_ui', type: 'clear_queue' });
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
        } else if (!deltaType || deltaType === 'text_delta' || deltaType === 'text') {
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

  if (!ephemeral) {
    send({ id: 'state_init', type: 'get_state' });
  }
  const combinedPrompt = req.systemPrompt
    ? `${req.systemPrompt}\n\n${req.prompt}`
    : String(req.prompt || '');
  send({ id: 'prompt_1', type: 'prompt', message: combinedPrompt });

  await new Promise(resolveRun => {
    child.once('error', err => {
      clearLegacySettleTimer();
      emit({ type: 'error', message: err?.message || String(err) });
      process.exitCode = 1;
      resolveRun();
    });
    child.once('close', code => {
      clearLegacySettleTimer();
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('SIGINT', onSigTerm);

      if (blockedPromptError || promptRejectedError || aborting) {
        process.exitCode = 1;
        resolveRun();
        return;
      }
      if (code !== 0 && !finalText.trim()) {
        emit({ type: 'error', message: errText.trim() || `pi exited with code ${code}` });
        process.exitCode = 1;
        resolveRun();
        return;
      }

      if (!ephemeral && !resolvedSessionFile && preExistingJsonl) {
        const created = listJsonlFiles(sDir).find(f => !preExistingJsonl.has(f));
        if (created) {
          resolvedSessionFile = created;
        }
      }
      if (!ephemeral && activeSid && resolvedSessionFile && isContainedRegularFile(sDir, resolvedSessionFile)) {
        writeSessionMeta(sDir, activeSid, resolvedSessionFile, piReportedSessionId);
      }

      const resumeCmd = (!ephemeral && resolvedSessionFile && isContainedRegularFile(sDir, resolvedSessionFile))
        ? formatResumeCommand(resolvedSessionFile)
        : '';

      emit({
        type: 'done',
        text: finalText.trim(),
        ...(activeSid ? { sessionId: activeSid } : {}),
        model: activeModel,
        ...(resumeCmd ? { resumeCommand: resumeCmd } : {})
      });
      resolveRun();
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
