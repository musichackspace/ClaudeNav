#!/usr/bin/env node
'use strict';

/*
 * ClaudeNav — a local navigator for your Claude Code sessions.
 *
 * Reads ~/.claude/projects, groups sessions by project, marks which ones are
 * backed by a currently-running `claude` terminal, and can open a terminal to
 * resume a session or start a new one.
 *
 * No dependencies. Binds to 127.0.0.1 only.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 4317;
const HOST = '127.0.0.1';
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = path.join(os.homedir(), '.claude', 'claudenav-uploads');
try { fs.mkdirSync(UPLOADS_DIR, { recursive: true }); } catch {}
// Headless turns are spawned detached, with stdout/stderr redirected here, so a
// turn keeps running (and its output keeps landing on disk) even if the server
// restarts mid-turn — the way a terminal session would. RUNS_FILE/QUEUE_FILE
// persist enough to rediscover an in-flight turn and its backlog on the next
// boot (see reconcileOnBoot).
// Keyed by PORT so two ClaudeNav instances (e.g. a second one on another port)
// never share turn state and try to reattach to each other's turns.
const TURNS_DIR = path.join(os.homedir(), '.claude', `claudenav-turns-${PORT}`);
try { fs.mkdirSync(TURNS_DIR, { recursive: true }); } catch {}
const RUNS_FILE = path.join(os.homedir(), '.claude', `claudenav-runs-${PORT}.json`);
const QUEUE_FILE = path.join(os.homedir(), '.claude', `claudenav-queue-${PORT}.json`);

// ---------------------------------------------------------------------------
// Context window resolution
//
// The 1M window is a request-time choice — the model variant `…[1m]`. Transcripts
// DON'T persist it: they log the plain model id (`claude-opus-4-8`) whether the
// turn ran on a 200K or 1M window. So we infer each session's window from two
// real signals, never a guess:
//   1. Proof — any turn whose context exceeded 200K could only have fit in a 1M
//      window (output isn't counted, so the input side is a true lower bound on
//      capacity). This pins heavy sessions exactly.
//   2. The configured default model variant, for sessions that never crossed
//      200K (where #1 can't decide). Precedence mirrors the CLI: ANTHROPIC_MODEL
//      env, then project `.claude/settings.json`, then `~/.claude/settings.json`.
// The only residual blind spot: a 1M session still under 200K whose config we
// can't see (e.g. picked via `/model` mid-session) — it reads as 200K until it
// grows past 200K, then #1 corrects it. Acceptable: it's low-usage either way.
const STD_WINDOW = 200000, BIG_WINDOW = 1000000;

// Generic mtime-keyed JSON loader (settings files).
const _jsonCache = new Map(); // path -> { mtimeMs, json }
function readJson(file) {
  try {
    const st = fs.statSync(file);
    const c = _jsonCache.get(file);
    if (c && c.mtimeMs === st.mtimeMs) return c.json;
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    _jsonCache.set(file, { mtimeMs: st.mtimeMs, json });
    return json;
  } catch { return null; }
}
function settingsModel(file) {
  const j = readJson(file);
  return (j && j.model) || '';
}
function defaultWindowFor(cwd) {
  // Configured default model variant. We deliberately DON'T read Claude Code's
  // internal `~/.claude.json` (lastModelUsage) here — its schema isn't a public
  // contract. The cost is mild: a 1M session still under 200K reads as 200K and
  // nudges a little early, then proof-by-usage (see contextWindowFor) corrects it
  // the instant it crosses 200K. The dangerous direction is never config-dependent.
  const model = process.env.ANTHROPIC_MODEL
    || (cwd && settingsModel(path.join(cwd, '.claude', 'settings.json')))
    || settingsModel(path.join(os.homedir(), '.claude', 'settings.json'));
  return /\[1m\]/.test(model || '') ? BIG_WINDOW : STD_WINDOW;
}
// A session's effective window: proven-1M if any turn exceeded 200K, else the
// configured default for its repo (try the session's own cwd first — a worktree
// may carry its own .claude/settings.json — then the folded parent project).
function contextWindowFor(s, parentCwd) {
  if ((s.peakContextTokens || 0) > STD_WINDOW) return BIG_WINDOW;
  if (s.cwd && defaultWindowFor(s.cwd) === BIG_WINDOW) return BIG_WINDOW;
  return defaultWindowFor(parentCwd);
}

// ---------------------------------------------------------------------------
// Session parsing (with mtime-keyed cache so repeat scans are cheap)
// ---------------------------------------------------------------------------

const cache = new Map(); // filePath -> { mtimeMs, size, offset, acc, data }

// A fresh, empty parse accumulator. Everything parseSessionFile derives lives
// here so a growing transcript can be folded incrementally (see below) rather
// than re-read whole on every poll.
function freshAcc() {
  return {
    title: null, lastPrompt: null, firstUserPrompt: null,
    firstTs: null, lastTs: null, cwd: null, firstCwd: null,
    gitBranch: null, version: null, sessionId: null,
    userMsgCount: 0, assistantTurns: 0, models: new Set(),
    tokens: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
    contextTokens: 0, peakContextTokens: 0,
    lastEventType: null, lastStopReason: null, permissionMode: null,
    lastModel: null, lastUserText: null, lastAssistantText: null,
  };
}

// Claude Code injects machine-generated blocks into `user` records — background
// task updates (`<task-notification>`) and injected context (`<system-reminder>`).
// They're type:"user" with plain-string content and no isMeta flag, so anything
// that treats "user record with text" as "a human said this" shows them verbatim.
// Crucially they aren't always their own message: a notification is often
// *appended to* real prose the user typed ("Why do I keep seeing this? <task-
// notification>…"), so this strips the blocks in place rather than dropping the
// whole message — the caller decides what an empty remainder means.
const INJECTED_BLOCK_RE = /<(task-notification|system-reminder)>[\s\S]*?<\/\1>/g;
function stripInjectedBlocks(text) {
  if (typeof text !== 'string' || text.indexOf('<') === -1) return text;
  return text.replace(INJECTED_BLOCK_RE, '').trim();
}

// Fold one transcript line into the accumulator. Order-dependent (later records
// overwrite earlier ones), which is exactly why the incremental path may only
// append newer lines — never re-fold or skip out of order.
function foldLine(a, line) {
  if (!line) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }

  if (o.sessionId && !a.sessionId) a.sessionId = o.sessionId;
  if (o.permissionMode) a.permissionMode = o.permissionMode;
  if (o.cwd) { a.cwd = o.cwd; if (!a.firstCwd) a.firstCwd = o.cwd; }
  if (o.gitBranch) a.gitBranch = o.gitBranch;
  if (o.version) a.version = o.version;
  if (o.timestamp) {
    if (!a.firstTs) a.firstTs = o.timestamp;
    a.lastTs = o.timestamp;
  }

  switch (o.type) {
    case 'ai-title':
      if (o.aiTitle) a.title = o.aiTitle;
      break;
    case 'last-prompt':
      if (o.lastPrompt) a.lastPrompt = o.lastPrompt;
      break;
    case 'user': {
      a.userMsgCount++;
      const c = o.message && o.message.content;
      const text = stripInjectedBlocks(typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c.filter(p => p && p.type === 'text').map(p => p.text).join(' ')
          : null);
      const isToolResult = Array.isArray(c) && c.length
        && c.every(p => p && p.type === 'tool_result');
      // Many "user" records aren't a human taking a turn: tool results, hook
      // output, and slash-command machinery (`<local-command-stdout>Bye!`,
      // `<task-notification>…`, `<command-name>…`). Counting these as the last
      // conversational event makes a wrapped session look mid-turn ("you said
      // bye" → flagged interrupted). Only genuine prose moves the turn pointer.
      const synthetic = o.isMeta || isToolResult || !text || !text.trim()
        || /^<\/?(local-command-stdout|local-command-stderr|command-name|command-message|command-args|task-notification|system-reminder|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)\b/.test(text.trim());
      if (synthetic) break;
      a.lastEventType = 'user';
      if (!a.firstUserPrompt) a.firstUserPrompt = text.trim();
      a.lastUserText = text.trim(); // latest real user message — for the sign-off ack check
      break;
    }
    case 'assistant': {
      a.lastEventType = 'assistant';
      const m = o.message || {};
      if (m.model && m.model !== '<synthetic>') { a.models.add(m.model); a.lastModel = m.model; }
      if (m.stop_reason !== undefined) a.lastStopReason = m.stop_reason;
      // Keep the text of the latest assistant message that actually said
      // something (tool-only turns carry no text) — used to tell "I'm asking
      // you something" apart from "work delivered, nothing pending".
      const at = Array.isArray(m.content)
        ? m.content.filter(p => p && p.type === 'text').map(p => p.text).join('\n')
        : (typeof m.content === 'string' ? m.content : '');
      if (at && at.trim()) a.lastAssistantText = at.trim();
      const u = m.usage;
      if (u) {
        a.assistantTurns++;
        a.tokens.input += u.input_tokens || 0;
        a.tokens.output += u.output_tokens || 0;
        a.tokens.cacheCreation += u.cache_creation_input_tokens || 0;
        a.tokens.cacheRead += u.cache_read_input_tokens || 0;
        // Most recent turn's context = everything fed in for that turn.
        a.contextTokens = (u.input_tokens || 0)
          + (u.cache_read_input_tokens || 0)
          + (u.cache_creation_input_tokens || 0);
        if (a.contextTokens > a.peakContextTokens) a.peakContextTokens = a.contextTokens;
      }
      break;
    }
  }
}

// Project the accumulator into the shape callers consume.
function accToData(a, stat, filePath) {
  return {
    sessionId: a.sessionId || path.basename(filePath, '.jsonl'),
    title: a.title || a.firstUserPrompt || '(untitled)',
    lastPrompt: a.lastPrompt || a.firstUserPrompt || '',
    firstUserPrompt: a.firstUserPrompt || '',
    cwd: a.cwd || '',
    firstCwd: a.firstCwd || a.cwd || '',
    gitBranch: a.gitBranch || '',
    version: a.version || '',
    userMsgCount: a.userMsgCount,
    assistantTurns: a.assistantTurns,
    models: [...a.models],
    lastModel: a.lastModel,
    lastModelChoice: modelChoice(a.lastModel),
    tokens: a.tokens,
    contextTokens: a.contextTokens,
    peakContextTokens: a.peakContextTokens,
    lastEventType: a.lastEventType,
    lastStopReason: a.lastStopReason,
    permissionMode: a.permissionMode,
    lastUserText: a.lastUserText,
    lastAssistantText: a.lastAssistantText,
    firstTs: a.firstTs,
    lastTs: a.lastTs,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    filePath,
  };
}

// Read a byte range [start, end) from a file without slurping the whole thing —
// the incremental path reads only the bytes appended since the last parse.
function readRange(filePath, start, end) {
  const len = end - start;
  if (len <= 0) return Buffer.alloc(0);
  const fd = fs.openSync(filePath, 'r');
  try {
    const out = Buffer.allocUnsafe(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, out, got, len - got, start + got);
      if (n === 0) break;
      got += n;
    }
    return got === len ? out : out.subarray(0, got);
  } finally { fs.closeSync(fd); }
}

function parseSessionFile(filePath, stat) {
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.data;

  // Incremental append: transcripts only ever grow (Claude Code appends
  // newline-delimited records). When we've parsed this file before and it has
  // only grown, fold just the new bytes into the cached accumulator instead of
  // re-reading megabytes on every poll. Anything else (first sight, file
  // shrank/rewound, or a torn read last time) falls back to a full parse.
  let acc, offset;
  if (cached && cached.acc && stat.size > cached.size) {
    acc = cached.acc;
    // Only fold complete lines; stop at the last newline so a record still
    // being written isn't parsed half-formed. Bytes after it are re-read next
    // time (offset advances only past the final newline).
    const chunk = readRange(filePath, cached.offset, stat.size);
    const nl = chunk.lastIndexOf(0x0a);
    if (nl >= 0) {
      const text = chunk.subarray(0, nl).toString('utf8');
      for (const line of text.split('\n')) foldLine(acc, line);
      offset = cached.offset + nl + 1;
    } else {
      offset = cached.offset; // no complete line yet — leave the tail for later
    }
  } else {
    acc = freshAcc();
    const content = fs.readFileSync(filePath, 'utf8');
    const nl = content.lastIndexOf('\n');
    const complete = nl >= 0 ? content.slice(0, nl) : content;
    for (const line of complete.split('\n')) foldLine(acc, line);
    // Byte offset of the parsed prefix (utf8 length, not string length).
    offset = nl >= 0 ? Buffer.byteLength(content.slice(0, nl + 1), 'utf8') : Buffer.byteLength(content, 'utf8');
  }

  const data = accToData(acc, stat, filePath);
  cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, offset, acc, data });
  return data;
}

// ---------------------------------------------------------------------------
// Live terminal detection — running `claude` CLI processes and their cwds
// ---------------------------------------------------------------------------

// Returns { byCwd: Map<cwd, [tty,...]>, ttys: Set<tty> } for running claude CLIs.
function getLiveTerminals() {
  const byCwd = new Map();
  const pidsByCwd = new Map();
  const ttys = new Set();
  let psOut = '';
  try {
    psOut = execFileSync('ps', ['-axo', 'pid=,tty=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  } catch { return { byCwd, ttys, pidsByCwd }; }

  const procs = [];
  for (const line of psOut.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, tty, cmd] = m;
    const isCli = /(^|\/)claude(\s|$)/.test(cmd)
      && !cmd.includes('Claude.app')
      && !cmd.includes('chrome-native-host')
      && !cmd.includes('shell-snapshots');
    if (isCli && tty && tty !== '??') procs.push({ pid, tty });
  }

  for (const { pid, tty } of procs) {
    try {
      const out = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
      const nline = out.split('\n').find(l => l.startsWith('n'));
      if (!nline) continue;
      const cwd = nline.slice(1);
      const devTty = '/dev/' + tty;
      if (!byCwd.has(cwd)) byCwd.set(cwd, []);
      byCwd.get(cwd).push(devTty);
      if (!pidsByCwd.has(cwd)) pidsByCwd.set(cwd, []);
      pidsByCwd.get(cwd).push(Number(pid));
      ttys.add(devTty);
    } catch { /* process may have exited */ }
  }
  return { byCwd, ttys, pidsByCwd };
}

// Liveness detection spawns `ps` plus one `lsof` per live `claude` process —
// hundreds of ms when `lsof` is slow (network mounts, many fds). The server is
// single-threaded, so doing it inline on every 5s /api/sessions poll can stall
// the event loop long enough for the watchdog's health probe to time out and
// hard-kill us. Cache it briefly: the poll reuses a recent scan instead of
// re-spawning every time. Callers that need ground truth (closeSession, about
// to kill pids) call getLiveTerminals() directly.
let _liveCache = { at: 0, data: null };
const LIVE_TTL = Number(process.env.CLAUDENAV_LIVE_TTL_MS) || 4000;
function liveTerminals() {
  const now = Date.now();
  if (_liveCache.data && now - _liveCache.at < LIVE_TTL) return _liveCache.data;
  _liveCache = { at: now, data: getLiveTerminals() };
  return _liveCache.data;
}

// ---------------------------------------------------------------------------
// Build the full session list grouped by project
// ---------------------------------------------------------------------------

// A short closing acknowledgement from the user ("thanks", "perfect", "👍") — the
// "satisfactory user response" that signals the thread actually concluded. Kept
// deliberately tight: it must be a brief sign-off, not "thanks, now also do X"
// (which is still unfinished work). Anything longer than a one-liner fails.
function looksLikeClosingAck(text) {
  if (!text) return false;
  // Normalise: drop punctuation/whitespace, keep letters + the few emoji we allow.
  const t = text.trim().toLowerCase();
  if (t.length > 40) return false;                 // a real instruction, not a sign-off
  const stripped = t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const ACK = /^(thanks|thank you|thanks a lot|thanks so much|thank you so much|thx|ty|cheers|perfect|great|great stuff|awesome|nice|nice one|brilliant|lovely|excellent|lgtm|looks good|looks great|ship it|all good|that works|works|done|sorted|sweet|fab|wonderful)( now)?$/;
  if (ACK.test(stripped)) return true;
  // Pure emoji sign-offs (👍 🙏 🎉 ✅ 🙌 etc.) with no other words.
  if (!stripped && /[\u{1F44D}\u{1F64F}\u{1F389}✅\u{1F64C}\u{1F525}❤\u{1F60A}]/u.test(t)) return true;
  return false;
}

// Does the assistant's final message actually put the ball in your court? An
// end_turn alone doesn't mean "your turn" — most completed work ends with a
// statement ("Done.", "Pushed PR #10."), which expects nothing back. We only
// call it your turn when the closing message *ends on a question*.
//
// We require the question mark to TERMINATE the message (or its last line), not
// just appear somewhere in it. Sign-offs routinely contain "want me to" / "do
// you want" used conditionally ("Flag me if you want me to…", "Want me to X?
// Otherwise we're done.") — keying off those phrases lit finished work up as
// "your turn", which was the main false-positive source. A genuine open question
// ends with "?"; a sign-off ends with a period.
function awaitsUserReply(text) {
  if (!text) return false;
  const trimmed = text.trim();
  // Closing line, ignoring a short trailing parenthetical aside such as
  // "Want me to commit? (takes a second)".
  const lastLine = (trimmed.split('\n').map(l => l.trim()).filter(Boolean).pop() || '')
    .replace(/\s*\([^()]{0,80}\)[.!\s]*$/, '');
  const endsInQ = /[?？]["'’”)\]*_`~\s]*$/;
  return endsInQ.test(trimmed) || endsInQ.test(lastLine);
}

// Classify a session's state from its tail records + liveness.
//   working      — mid-turn and actively producing output: the transcript was
//                  written to in the last 90s, or the server is running a headless
//                  turn for it. NOT based on terminal liveness — that's detected
//                  per-directory and can't tell an exited session from a sibling.
//   waiting      — "Your turn": the assistant genuinely handed a decision back to
//                  you (its closing message asks a question / offers a choice), or
//                  a turn was left parked unanswered. Independent of age — an open
//                  question doesn't answer itself with time.
//   idle         — done/parked: a finished turn that expects nothing back (work
//                  delivered, wrap confirmed, a sign-off), or a user sign-off ack.
//                  Most completed sessions land here.
//   interrupted  — a turn that was cut off mid-flight *recently* (last 30 min):
//                  worth jumping back into now. An old mid-turn isn't "interrupted",
//                  it's just abandoned → idle. (Alarming on hours/days-old cut-offs
//                  was the main interrupted false-positive source.)
function computeStatus(s) {
  // A turn this server is running (or has queued) for the session counts as live,
  // even when ps+lsof can't see a terminal for it (headless / IDE / remote).
  const serverActive = runningChats.has(s.sessionId)
    || (chatQueues.get(s.sessionId) || []).length > 0;
  if (serverActive) return 'working';

  const recentMs = Date.now() - (s.mtimeMs || 0);
  const activelyWriting = recentMs < 90 * 1000;     // transcript written in last 90s
  const recentlyCutOff = recentMs < 30 * 60 * 1000; // mid-turn within the last 30 min
  // end_turn / stop_sequence are clean turn endings; tool_use / null mean the turn
  // was cut off mid-flight (a tool call with no follow-up recorded).
  const cleanlyEnded = s.lastStopReason === 'end_turn' || s.lastStopReason === 'stop_sequence';
  const lastWasUser = s.lastEventType === 'user';
  const midTurn = lastWasUser || (s.lastStopReason && !cleanlyEnded);

  // A satisfactory sign-off from the user marks a thread done outright.
  if (lastWasUser && looksLikeClosingAck(s.lastUserText)) return 'idle';

  if (midTurn) {
    // "working" must mean actually producing output. We deliberately do NOT trust
    // s.likelyLive here: liveness is detected per working-directory, so a session
    // you've exited still looks "live" whenever a sibling terminal runs in the same
    // dir — which made exited mid-turn sessions show amber "working" indefinitely.
    // A real in-progress turn writes blocks continuously, so a recent transcript
    // write is the only trustworthy signal. (serverActive, above, covers headless.)
    if (activelyWriting) return 'working';
    // Cut off in the last half hour → still warm, flag it to resume. Older than
    // that, it's just parked — don't keep raising a red flag for days.
    if (recentlyCutOff) return 'interrupted';
    return 'idle';
  }
  // Assistant finished cleanly. Your turn ONLY if it actually asked you something;
  // otherwise the work is delivered and nothing's pending → done.
  if (cleanlyEnded) return awaitsUserReply(s.lastAssistantText) ? 'waiting' : 'idle';
  return 'idle';
}

function buildData() {
  const { byCwd: liveByCwd } = liveTerminals();
  const projects = new Map(); // cwd -> { cwd, name, liveTerminals, liveTtys, sessions: [] }

  let projectDirs = [];
  try { projectDirs = fs.readdirSync(PROJECTS_DIR); } catch { projectDirs = []; }

  for (const dir of projectDirs) {
    const dirPath = path.join(PROJECTS_DIR, dir);
    let dirStat;
    try { dirStat = fs.statSync(dirPath); } catch { continue; }
    if (!dirStat.isDirectory()) continue;

    let files = [];
    try { files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl')); } catch { continue; }

    for (const file of files) {
      const fp = path.join(dirPath, file);
      let st;
      try { st = fs.statSync(fp); } catch { continue; }
      let s;
      try { s = parseSessionFile(fp, st); } catch { continue; }

      // Group by the *launch* dir, not the latest record's cwd: Claude can `cd`
      // into a subfolder mid-session, and grouping on that made the session
      // vanish from its project into a phantom one (e.g. "vitals/out").
      const sessionCwd = s.firstCwd || s.cwd || dir;
      // Worktree sessions live at <parent>/.claude/worktrees/<leaf>. Fold them
      // back under their parent project so they appear at the top of that
      // project's session list rather than as a separate top-level folder.
      const wt = sessionCwd.match(/^(.*)\/\.claude\/worktrees\/[^/]+$/);
      const projCwd = wt ? wt[1] : sessionCwd;
      s.isWorktree = !!wt;
      if (!projects.has(projCwd)) {
        const ttys = liveByCwd.get(projCwd) || [];
        projects.set(projCwd, {
          cwd: projCwd,
          name: projCwd.split('/').filter(Boolean).slice(-2).join('/') || projCwd,
          liveTerminals: ttys.length,
          liveTtys: ttys,
          sessions: [],
        });
      }
      projects.get(projCwd).sessions.push(s);
    }
  }

  // Sort sessions within each project (newest first) and flag the live one.
  const result = [];
  for (const p of projects.values()) {
    // Newest *conversation* first. File mtime alone gets bumped by background
    // writes (an old open terminal appending a summary line) and buried
    // genuinely new sessions under weeks-old ones.
    const lastAt = s => Date.parse(s.lastTs) || s.mtimeMs || 0;
    p.sessions.sort((a, b) => lastAt(b) - lastAt(a));
    // Heuristic: if the project has live terminals, the most-recently-touched
    // sessions are the ones likely open right now.
    p.sessions.forEach((s, i) => {
      s.likelyLive = p.liveTerminals > 0 && i < p.liveTerminals;
      s.status = computeStatus(s);
      // Effective context window (200K vs proven/configured 1M) for fill %.
      s.contextWindow = contextWindowFor(s, p.cwd);
      // Permission mode: what the next ClaudeNav turn will run under, and
      // whether the user pinned it (vs. inherited from the transcript).
      s.modeOverride = sessionModes.get(s.sessionId) || null;
      s.mode = s.modeOverride || s.permissionMode || 'bypassPermissions';
      // Model: what the next ClaudeNav turn will run under. modelOverride is the
      // pinned model id (null = inherit); model is the effective choice for the
      // picker (override, else the last-used model, else 'default').
      s.modelOverride = sessionModels.get(s.sessionId) || null;
      s.model = s.modelOverride || s.lastModelChoice || 'default';
      s.archived = archivedSessions.has(s.sessionId);
      // Confident tab mapping only when the folder has a single live terminal.
      s.inputTty = (p.liveTerminals === 1 && i === 0) ? p.liveTtys[0] : null;
    });
    p.lastActivity = p.sessions.length ? p.sessions[0].mtimeMs : 0;
    result.push(p);
  }
  // Projects with live terminals first, then by most recent activity.
  result.sort((a, b) => (b.liveTerminals - a.liveTerminals) || (b.lastActivity - a.lastActivity));
  return { projects: result, generatedAt: Date.now() };
}

// ---------------------------------------------------------------------------
// Opening terminals via AppleScript
// ---------------------------------------------------------------------------

function shQuote(str) {
  return "'" + String(str).replace(/'/g, `'\\''`) + "'";
}

function osaQuote(str) {
  return '"' + String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function buildShellCommand({ cwd, sessionId }) {
  let cmd = `cd ${shQuote(cwd)} && claude`;
  if (sessionId) cmd += ` --resume ${shQuote(sessionId)}`;
  return cmd;
}

// Re-login can't be headless (the OAuth flow is interactive-only), but we can
// open a terminal with `claude /login` already running — the CLI executes a
// slash command passed as the initial prompt. The echo is a fallback hint in
// case a CLI version treats it as plain text instead.
function buildLoginCommand() {
  return `cd ${shQuote(os.homedir())} && echo 'Re-authenticating Claude — if login does not start automatically, type /login' && claude /login`;
}

// `claude setup-token` mints the long-lived token ClaudeNav keeps as a backup
// sign-in (see shouldUseBackup). It's a browser flow that prints the token at
// the end, so the user pastes it back into ClaudeNav.
function buildSetupTokenCommand() {
  return `cd ${shQuote(os.homedir())} && echo 'Creating a long-lived Claude token — approve in the browser, then copy the sk-ant-oat… token it prints and paste it into ClaudeNav.' && claude setup-token`;
}

// Connecting a GitHub account (for the website wizard) is also interactive-only
// — `gh auth login` runs its own browser/device flow — so we open a terminal
// with it already running, same pattern as the Claude re-login above.
function buildGhLoginCommand() {
  return `cd ${shQuote(os.homedir())} && echo 'Connecting to GitHub — choose GitHub.com, then "Login with a web browser" and follow the prompts.' && gh auth login`;
}

function appleScriptFor(appName, shellCmd) {
  const q = osaQuote(shellCmd);
  if (appName === 'iTerm') {
    return [
      'tell application "iTerm"',
      '  activate',
      '  create window with default profile',
      `  tell current session of current window to write text ${q}`,
      'end tell',
    ].join('\n');
  }
  // Default: Terminal.app
  return [
    'tell application "Terminal"',
    '  activate',
    `  do script ${q}`,
    'end tell',
  ].join('\n');
}

// Open a URL in the system default browser. The chat routes web-link clicks
// through here so they land in the user's real browser rather than navigating
// the ClaudeNav tab/webview itself. http/https only.
function openUrl(rawUrl, cb) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { return cb(new Error('bad url')); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return cb(new Error('unsupported scheme'));
  const cmd = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'cmd'
    : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', u.href] : [u.href];
  execFile(cmd, args, (err) => err ? cb(new Error(err.message)) : cb(null, { opened: u.href }));
}

// Windows: open a fresh console window running `command` and keep it open
// (`cmd /k`). We keep `command` free of embedded paths/quotes — the login flows
// only need the bare binary (`gh`/`claude`, resolved via the new shell's PATH),
// and session-resume sets the window's cwd via the spawn option instead of a
// `cd` — so there's nothing to quote and no injection surface. `start`'s first
// argument is the window title.
function openTerminalWindows({ cwd, sessionId, login, ghLogin, setupToken }, cb) {
  let command, startCwd;
  if (ghLogin) command = 'gh auth login';
  else if (setupToken) command = 'claude setup-token';
  else if (login) command = 'claude /login';
  else {
    if (sessionId && !/^[\w-]+$/.test(sessionId)) return cb(new Error('bad session id'));
    command = 'claude' + (sessionId ? ' --resume ' + sessionId : '');
    startCwd = cwd;
  }
  let done = false;
  const finish = (err) => { if (done) return; done = true; err ? cb(err) : cb(null, { ran: command }); };
  try {
    const child = spawn('cmd', ['/c', 'start', 'ClaudeNav', 'cmd', '/k', command], {
      cwd: startCwd || os.homedir(), detached: true, stdio: 'ignore', windowsHide: false,
    });
    child.on('error', (e) => finish(new Error(e.message)));
    child.unref();
    // `start` returns at once; if cmd itself couldn't spawn, the error event
    // fires within a tick, so treat "no error shortly after" as success.
    setTimeout(() => finish(null), 150);
  } catch (e) { finish(new Error(e.message)); }
}

// Linux: no single blessed terminal, so try the common emulators in order and
// fall through on ENOENT. The command is the same bash string the macOS path
// builds; `; exec bash` keeps the window open after it finishes so the user can
// read the result. bash + args go through the spawn array (no shell re-quoting).
// `-e` is honored by most; gnome-terminal wants `--`, xfce4-terminal wants `-x`.
function openTerminalLinux({ cwd, sessionId, login, ghLogin, setupToken }, cb) {
  const shellCmd = ghLogin ? buildGhLoginCommand()
    : setupToken ? buildSetupTokenCommand()
    : login ? buildLoginCommand()
    : buildShellCommand({ cwd, sessionId });
  const inner = `${shellCmd}; exec bash`;
  const attempts = [
    ['x-terminal-emulator', ['-e', 'bash', '-c', inner]],
    ['gnome-terminal', ['--', 'bash', '-c', inner]],
    ['konsole', ['-e', 'bash', '-c', inner]],
    ['xfce4-terminal', ['-x', 'bash', '-c', inner]],
    ['xterm', ['-e', 'bash', '-c', inner]],
  ];
  let i = 0;
  const tryNext = () => {
    if (i >= attempts.length) {
      return cb(new Error('no terminal emulator found (tried x-terminal-emulator, gnome-terminal, '
        + 'konsole, xfce4-terminal, xterm) — '
        + (ghLogin ? 'run `gh auth login`' : setupToken ? 'run `claude setup-token`' : login ? 'run `claude /login`' : 'resume from a terminal') + ' yourself'));
    }
    const [bin, args] = attempts[i++];
    let settled = false;
    try {
      const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => { if (!settled) { settled = true; tryNext(); } });
      child.unref();
      // No error within a tick → the emulator launched.
      setTimeout(() => { if (!settled) { settled = true; cb(null, { ran: shellCmd }); } }, 150);
    } catch { tryNext(); }
  };
  tryNext();
}

function openTerminal({ cwd, sessionId, app, login, ghLogin, setupToken }, cb) {
  if (!login && !ghLogin && !setupToken && !cwd) return cb(new Error('missing cwd'));

  if (process.platform === 'win32') return openTerminalWindows({ cwd, sessionId, login, ghLogin, setupToken }, cb);
  if (process.platform !== 'darwin') return openTerminalLinux({ cwd, sessionId, login, ghLogin, setupToken }, cb);

  const shellCmd = ghLogin ? buildGhLoginCommand()
    : setupToken ? buildSetupTokenCommand()
    : login ? buildLoginCommand()
    : buildShellCommand({ cwd, sessionId });
  const script = appleScriptFor(app === 'iTerm' ? 'iTerm' : 'Terminal', shellCmd);
  execFile('osascript', ['-e', script], (err, stdout, stderr) => {
    if (err) return cb(new Error(stderr || err.message));
    cb(null, { ran: shellCmd });
  });
}

// ---------------------------------------------------------------------------
// Transcript reading (for the in-browser conversation view)
// ---------------------------------------------------------------------------

function findSessionFile(sessionId) {
  if (!/^[\w-]+$/.test(sessionId)) return null;
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR); } catch { return null; }
  for (const dir of dirs) {
    const fp = path.join(PROJECTS_DIR, dir, sessionId + '.jsonl');
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}

// Tool detail/output strings are folded into the transcript payload so the UI
// can expand each tool call. Cap them so a huge file read or `find /` dump can't
// bloat the JSON (and the browser) — the on-disk transcript stays authoritative.
const TOOL_CAP = 6000;
function clip(s) {
  s = typeof s === 'string' ? s : (s == null ? '' : String(s));
  return s.length > TOOL_CAP ? s.slice(0, TOOL_CAP) + `\n… (${s.length - TOOL_CAP} more chars)` : s;
}

// One-line summary shown on the collapsed tool row (command, path, pattern…).
function toolDetail(name, input) {
  if (!input || typeof input !== 'object') return '';
  switch (name) {
    case 'Bash': return input.command || input.description || '';
    case 'Read': case 'Write': case 'Edit': case 'NotebookEdit': return input.file_path || input.notebook_path || '';
    case 'Grep': return input.pattern || '';
    case 'Glob': return input.pattern || '';
    case 'Task': case 'Agent': return input.description || '';
    case 'WebFetch': return input.url || '';
    case 'WebSearch': return input.query || '';
    case 'Skill': return input.skill || '';
    default: {
      const v = Object.values(input).find(x => typeof x === 'string');
      return v || '';
    }
  }
}

// Full input rendering for the expanded view.
function toolBody(name, input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  if (name === 'Bash') return String(input.command || '');
  if (name === 'Edit') return `${input.file_path || ''}\n\n--- replace ---\n${input.old_string || ''}\n\n--- with ---\n${input.new_string || ''}`;
  if (name === 'Write') return `${input.file_path || ''}\n\n${input.content || ''}`;
  try { return JSON.stringify(input, null, 2); } catch { return ''; }
}

// tool_result content is a string or an array of {type:'text',text} blocks.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(p => p && p.type === 'text').map(p => p.text).join('\n');
  return '';
}

function parseTranscript(filePath) {
  const messages = [];
  const toolUseById = new Map(); // tool_use id -> tool object, so results can attach
  const content = fs.readFileSync(filePath, 'utf8');
  for (const line of content.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue; // skip subagent chatter
    const m = o.message;
    if (o.type === 'user' && m) {
      const c = m.content;
      let text = stripInjectedBlocks(typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c.filter(p => p && p.type === 'text').map(p => p.text).join('\n')
          : '');
      // Tool results ride in on (otherwise skipped) user messages — attach each
      // back to the tool_use that produced it so the UI can show the output.
      if (Array.isArray(c)) {
        for (const p of c) {
          if (p && p.type === 'tool_result' && p.tool_use_id) {
            const tool = toolUseById.get(p.tool_use_id);
            if (tool) {
              tool.output = clip(resultText(p.content));
              if (p.is_error) tool.error = true;
            }
          }
        }
      }
      // Skip messages that are purely tool results (no human text).
      const onlyToolResult = Array.isArray(c) && c.every(p => p && p.type === 'tool_result');
      if (text.trim() && !onlyToolResult) {
        messages.push({ role: 'user', text: text.trim(), ts: o.timestamp || null });
      }
    } else if (o.type === 'assistant' && m) {
      const c = m.content;
      let text = '';
      const tools = [];
      let ask = null;
      if (Array.isArray(c)) {
        for (const p of c) {
          if (!p) continue;
          if (p.type === 'text') text += (text ? '\n' : '') + p.text;
          else if (p.type === 'tool_use') {
            const tool = { name: p.name, detail: clip(toolDetail(p.name, p.input)), body: clip(toolBody(p.name, p.input)) };
            tools.push(tool);
            if (p.id) toolUseById.set(p.id, tool);
            // Surface the structured choices behind an interactive question so the
            // browser can render clickable options. The turn was stopped the moment
            // it asked (see pauseForQuestion), so the question is the terminal block;
            // the UI turns these options into buttons and a click becomes the next
            // resumed turn. (See README/CLAUDE notes on headless AskUserQuestion.)
            if (p.name === 'AskUserQuestion' && p.input && Array.isArray(p.input.questions)) {
              ask = { questions: p.input.questions };
            }
          }
        }
      } else if (typeof c === 'string') text = c;
      if (text.trim() || tools.length) {
        const msg = { role: 'assistant', text: text.trim(), tools, ts: o.timestamp || null };
        if (ask) msg.ask = ask;
        messages.push(msg);
      }
    }
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Browser-driven chat — run a turn headlessly against an existing session.
// `claude --resume <id> -p "<text>"` continues the same session and appends to
// the same transcript, which the /api/transcript tailer then surfaces.
// ---------------------------------------------------------------------------

// Resolve the `claude` binary robustly. Under a bare shell it's on PATH, but
// when ClaudeNav is launched by launchd / systemd / a double-click the inherited
// PATH is minimal and a plain 'claude' spawn fails with ENOENT. So: honor an
// explicit CLAUDE_BIN, else trust PATH if it resolves, else probe the known
// install locations before giving up. Platform-aware: Windows has no `/bin/sh`
// and installs to different paths, so it uses `where` + Windows candidates.
const IS_WIN = process.platform === 'win32';
let CLAUDE_BIN_OK = true; // false when we fell through to a bare 'claude' guess
function resolveClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  // Trust PATH first (respects nvm / custom installs).
  try {
    const probe = IS_WIN
      ? execFileSync('where', ['claude'], { encoding: 'utf8' })       // Windows: `where`
      : execFileSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
    const hits = probe.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (hits.length) {
      // `where` can return several shims (claude, claude.cmd, claude.ps1). Node
      // can't spawn a .cmd/.ps1 directly, so prefer a real .exe when present.
      const pick = IS_WIN ? (hits.find(h => /\.exe$/i.test(h)) || hits[0]) : hits[0];
      return pick;
    }
  } catch { /* not on PATH; fall through to probing */ }
  const home = os.homedir();
  const candidates = IS_WIN ? [
    // Native installer, then npm-global shims (%APPDATA%\npm), then ~/.local.
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'claude', 'claude.exe'),
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm', 'claude.exe'),
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm', 'claude.cmd'),
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(home, '.local', 'bin', 'claude.cmd'),
  ] : [
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    '/usr/bin/claude',
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  CLAUDE_BIN_OK = false;
  console.warn('[claudenav] WARNING: could not locate the `claude` binary — headless turns will fail with ENOENT. Set CLAUDE_BIN to its path.');
  return 'claude'; // last resort; will ENOENT, but with the warning above to explain it
}
const CLAUDE_BIN = resolveClaudeBin();
console.log(`[claudenav] using claude binary: ${CLAUDE_BIN}${CLAUDE_BIN_OK ? '' : ' (NOT FOUND — set CLAUDE_BIN)'}`);

// Plain-language, platform-aware guidance for when the `claude` binary can't be
// found or spawned (ENOENT). Powers the chat error message and /api/setup-help.
const MISSING_BIN_MSG =
  "ClaudeNav can't find the `claude` command, so it can't run this turn. "
  + "Make sure Claude Code is installed, then set the CLAUDE_BIN environment "
  + "variable to its full path and restart the server.";
function claudeSetupHelp() {
  // Each step is { text, cmd? } — the UI renders `cmd` as a click-to-copy code
  // chip, so keep prose in `text` and the exact command in `cmd`.
  const steps = IS_WIN ? [
    { text: 'Confirm Claude Code is installed — in PowerShell or cmd, run:', cmd: 'claude --version' },
    { text: "If that fails, install it (see the docs below) — the native installer gives you a spawnable claude.exe." },
    { text: 'Find the full path to the binary:', cmd: 'where claude' },
    { text: "Set CLAUDE_BIN to that path (prefer a claude.exe over a .cmd shim — Node can't launch .cmd directly). In cmd:", cmd: 'setx CLAUDE_BIN "C:\\path\\to\\claude.exe"' },
    { text: 'Restart ClaudeNav so it picks up CLAUDE_BIN (close and reopen the terminal/service), then retry your message.' },
  ] : [
    { text: 'Confirm Claude Code is installed:', cmd: 'claude --version' },
    { text: 'Find its path:', cmd: 'command -v claude' },
    { text: 'Set CLAUDE_BIN to that path and restart the server, e.g.:', cmd: 'CLAUDE_BIN=/path/to/claude node server.js' },
    { text: 'Retry your message.' },
  ];
  return {
    platform: process.platform, resolved: CLAUDE_BIN_OK, claudeBin: CLAUDE_BIN,
    message: MISSING_BIN_MSG, docs: 'https://docs.anthropic.com/en/docs/claude-code/setup', steps,
  };
}
// Sessions run with skipped permissions so the assistant can actually use tools
// (matches how these terminal sessions were started). Set CLAUDE_SAFE=1 to omit.
const SKIP_PERMS = process.env.CLAUDE_SAFE !== '1';

// Permission modes the `claude` CLI accepts via --permission-mode. ClaudeNav
// lets you pick one per session; the next headless turn runs under it (and the
// transcript then records it, so the choice "sticks" even without the override).
const PERMISSION_MODES = ['default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'];

// User-chosen mode overrides, sessionId -> mode. Persisted so a chosen mode
// survives a restart. When unset, a turn falls back to the transcript's last
// recorded mode, else 'bypassPermissions' (ClaudeNav's historical default).
const MODES_FILE = path.join(os.homedir(), '.claude', 'claudenav-modes.json');
const sessionModes = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(MODES_FILE, 'utf8'));
  for (const [k, v] of Object.entries(raw)) if (PERMISSION_MODES.includes(v)) sessionModes.set(k, v);
} catch { /* no file yet */ }
function persistModes() {
  try { fs.writeFileSync(MODES_FILE, JSON.stringify(Object.fromEntries(sessionModes))); } catch {}
}

// Archived sessions: explicitly tucked away by the user, hidden from the default
// list regardless of recency/status (they stay searchable and resumable). Just a
// set of session IDs persisted alongside the modes file.
const ARCHIVE_FILE = path.join(os.homedir(), '.claude', 'claudenav-archived.json');
const archivedSessions = new Set();
try {
  const raw = JSON.parse(fs.readFileSync(ARCHIVE_FILE, 'utf8'));
  if (Array.isArray(raw)) for (const id of raw) if (typeof id === 'string') archivedSessions.add(id);
} catch { /* no file yet */ }
function setArchived(sessionId, archived) {
  if (!/^[\w-]+$/.test(sessionId || '')) throw new Error('bad session id');
  if (archived) archivedSessions.add(sessionId); else archivedSessions.delete(sessionId);
  try { fs.writeFileSync(ARCHIVE_FILE, JSON.stringify([...archivedSessions])); } catch {}
}
function setSessionMode(sessionId, mode) {
  if (!/^[\w-]+$/.test(sessionId || '')) throw new Error('bad session id');
  if (!PERMISSION_MODES.includes(mode)) throw new Error('unknown mode');
  sessionModes.set(sessionId, mode);
  persistModes();
}

// Model the next headless turn runs under. ClaudeNav lets you pick one per
// session; the exact model id is passed through to the CLI as --model <id>.
// 'default' means "no override" — inherit whatever the CLI/account default is.
// The pickable list is fetched from the Anthropic Models API once a day (see
// maybeFetchModels) so it tracks new releases without a code change; this
// built-in list is the fallback when the API is unreachable. Order = newest
// first (matches the API's ordering); the picker prepends 'default'.
const DEFAULT_MODELS = [
  { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  { id: 'claude-opus-4-7', label: 'Opus 4.7' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
];
// A model id is anything in the safe id charset; 'default' clears the override.
// We don't gate on the fetched list — a saved/picked id may name a model the
// list hasn't caught up to, and the CLI itself rejects a truly bogus id.
function isValidModel(model) {
  return model === 'default' || /^[a-zA-Z0-9._-]+$/.test(model || '');
}
// Map a full model id from a transcript to a known model id. Transcript ids may
// carry a date suffix (e.g. claude-haiku-4-5-20251001), so match by prefix
// against the current list. Returns the canonical id, or null if unknown.
function modelChoice(id) {
  if (!id) return null;
  for (const m of modelsState.list) if (id.startsWith(m.id)) return m.id;
  return null;
}

// User-chosen model overrides, sessionId -> model id. Persisted so a chosen
// model survives a restart. When unset, a turn inherits the CLI default.
const MODELS_FILE = path.join(os.homedir(), '.claude', 'claudenav-models.json');
const sessionModels = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v !== 'default' && isValidModel(v)) sessionModels.set(k, v);
} catch { /* no file yet */ }
function persistModels() {
  try { fs.writeFileSync(MODELS_FILE, JSON.stringify(Object.fromEntries(sessionModels))); } catch {}
}
function setSessionModel(sessionId, model) {
  if (!/^[\w-]+$/.test(sessionId || '')) throw new Error('bad session id');
  if (!isValidModel(model)) throw new Error('unknown model');
  if (model === 'default') sessionModels.delete(sessionId); // clear the override
  else sessionModels.set(sessionId, model);
  persistModels();
}
// The model id a turn for this session will pass to the CLI, or null to inherit.
function effectiveModel(sessionId) {
  return sessionModels.get(sessionId) || null;
}
// The mode a turn for this session will actually run under.
function effectiveMode(sessionId) {
  if (sessionModes.has(sessionId)) return sessionModes.get(sessionId);
  const fp = findSessionFile(sessionId);
  if (fp) { try { return parseSessionFile(fp, fs.statSync(fp)).permissionMode || 'bypassPermissions'; } catch {} }
  return 'bypassPermissions';
}

// One-shot helper calls (assess / handover brief) keep a plain wall-clock cap.
const TURN_TIMEOUT_MS = Number(process.env.CLAUDE_TURN_TIMEOUT_MS) || 15 * 60 * 1000;
// Chat turns do NOT: a fixed 15-min cap silently killed long-but-healthy turns
// (10 in a month — a terminal session has no such limit). Instead a turn is
// stopped only when it goes quiet: no new stream output, stderr, transcript or
// subagent-transcript write for TURN_IDLE_MS. A wall-clock cap is opt-in via
// CLAUDENAV_TURN_MAX_MS (or the legacy CLAUDE_TURN_TIMEOUT_MS, if set).
const TURN_IDLE_MS = Number(process.env.CLAUDENAV_TURN_IDLE_MS) || 60 * 60 * 1000;
const TURN_MAX_MS = Number(process.env.CLAUDENAV_TURN_MAX_MS) || Number(process.env.CLAUDE_TURN_TIMEOUT_MS) || 0;
const STALL_CHECK_MS = Math.min(60 * 1000, Math.max(1000, TURN_IDLE_MS / 4));

const runningChats = new Map(); // sessionId -> turn entry (see spawnTurn / reattachTurn)
const chatQueues = new Map();   // sessionId -> [{text, cwd}, ...] turns waiting their turn

// A live turn: SIGTERM the child if we spawned it this process, else (a turn we
// reattached to after a restart) signal its pid directly.
function killEntry(e, sig = 'SIGTERM') {
  try { if (e && e.child) e.child.kill(sig); else if (e && e.pid) process.kill(e.pid, sig); } catch {}
}
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// Persist just enough to rediscover in-flight turns and the queue after a
// restart. Written on every start/finish and queue change; small and frequent,
// so best-effort (a failed write just means a turn we can't reattach to — it
// still runs to completion and lands in the transcript).
function persistRuns() {
  const obj = {};
  for (const [id, e] of runningChats) {
    if (!e.pid) continue;
    obj[id] = { pid: e.pid, startedAt: e.startedAt, cwd: e.cwd,
      outFile: e.outFile, errFile: e.errFile, mode: e.mode, model: e.model, usedBackup: !!e.usedBackup };
  }
  try { fs.writeFileSync(RUNS_FILE, JSON.stringify(obj)); } catch {}
}
function persistQueue() {
  const obj = {};
  for (const [id, q] of chatQueues) if (q && q.length) obj[id] = q;
  try {
    if (Object.keys(obj).length) fs.writeFileSync(QUEUE_FILE, JSON.stringify(obj));
    else fs.rmSync(QUEUE_FILE, { force: true });
  } catch {}
}
const lastChatError = new Map(); // sessionId -> error string
const lastChatErrorKind = new Map(); // sessionId -> 'auth' | 'usage' | null (for structured UI flags)
// Live (in-flight) assistant output for a running turn, surfaced via chat-status
// so the browser can show progress before the transcript file is finalized.
const livePartial = new Map();  // sessionId -> { text, tools, updatedAt }

// Attachments are classified by the file's extension (browser MIME types are
// unreliable for source files and Office docs), which also decides how the CLI
// consumes them: images/PDFs are Read directly; HEIC is transcoded to JPEG;
// Office docs are extracted to text; plain text/source files are Read as-is.
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif']);
const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx']);
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'jsx', 'mjs', 'cjs', 'ts',
  'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'cc', 'hpp',
  'cs', 'php', 'swift', 'sh', 'bash', 'zsh', 'sql', 'toml', 'ini', 'cfg',
  'conf', 'env', 'properties', 'gradle', 'r', 'lua', 'pl', 'dart', 'ex', 'exs',
  'vue', 'svelte', 'make', 'mk', 'dockerfile', 'gitignore',
]);

function extOf(name) { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; }

// image | pdf | file (text/office/zip) | null (unsupported).
function attachKind(name) {
  const ext = extOf(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (OFFICE_EXTS.has(ext) || TEXT_EXTS.has(ext) || ext === 'zip') return 'file';
  return null;
}

const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
  .replace(/&amp;/g, '&');

// Extract readable text from an OOXML file. docx via macOS `textutil`; xlsx/pptx
// are zip archives — pull the text nodes out of the relevant XML members with
// `unzip -p`. Best-effort: layout/formulas are dropped, cell/slide text is kept.
function officeToText(fp, ext) {
  const BUF = { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 };
  if (ext === 'docx') return execFileSync('textutil', ['-convert', 'txt', '-stdout', fp], BUF);
  const members = ext === 'xlsx' ? ['xl/sharedStrings.xml'] : ['ppt/slides/slide*.xml'];
  let xml = '';
  for (const mem of members) { try { xml += execFileSync('unzip', ['-p', fp, mem], BUF); } catch {} }
  const nodes = [...xml.matchAll(/<(?:a:)?t\b[^>]*>([\s\S]*?)<\/(?:a:)?t>/g)].map(m => decodeXml(m[1]));
  return nodes.join('\n').trim();
}

// Extract a readable digest from a .zip so the CLI's Read tool can consume it:
// a full file listing, then the contents of each text/source member inlined
// (binary members — images, PDFs, nested archives — are listed but not read).
// Best-effort and bounded: skips huge members and stops at a total size cap so a
// pathological archive can't blow up the prompt.
function zipToText(fp, origName) {
  const BUF = { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 };
  let listing = '';
  try { listing = execFileSync('unzip', ['-Z1', fp], BUF); } catch {}
  const members = listing.split('\n').map(s => s.trim()).filter(Boolean);
  const out = [`Archive: ${origName}`, `${members.length} entr${members.length === 1 ? 'y' : 'ies'}:`, ...members.map(m => `  ${m}`), ''];
  const MEMBER_CAP = 256 * 1024;  // per-file read cap
  const TOTAL_CAP = 4 * 1024 * 1024; // stop inlining past this
  let total = 0, inlined = 0, skipped = 0;
  for (const mem of members) {
    if (mem.endsWith('/')) continue; // directory entry
    const kind = attachKind(mem); // reuse text/office/etc. classification
    const isText = TEXT_EXTS.has(extOf(mem)) || extOf(mem) === '';
    if (!isText) { skipped++; continue; }
    if (total >= TOTAL_CAP) { skipped++; continue; }
    let body = '';
    try { body = execFileSync('unzip', ['-p', fp, mem], { ...BUF, maxBuffer: MEMBER_CAP + 4096 }); } catch { skipped++; continue; }
    if (body.length > MEMBER_CAP) body = body.slice(0, MEMBER_CAP) + '\n… (truncated)';
    total += body.length; inlined++;
    out.push(`\n===== ${mem} =====\n${body}`);
    void kind;
  }
  out.push(`\n(inlined ${inlined} text file${inlined === 1 ? '' : 's'}; ${skipped} binary/oversized/other member${skipped === 1 ? '' : 's'} listed but not read)`);
  return out.join('\n').trim();
}

// Decode a data URL to a file in UPLOADS_DIR, converting as needed. `name` is the
// original filename (drives type detection and the readable disk name). Returns
// { path, kind } or null. The disk name is `<ts>-<rand>-<sanitized original>` so
// the UI can strip the prefix and show the real filename.
function saveAttachment(att) {
  // Back-compat: older clients (notably the bundled desktop app) send a bare
  // base64 data-URL string instead of { data, name }. Synthesize a filename
  // from the data-URL's MIME so their image/PDF attachments still work.
  if (typeof att === 'string') {
    const mt = /^data:([\w.+-]+\/[\w.+-]+)/.exec(att);
    const sub = mt ? mt[1].split('/')[1].toLowerCase() : 'bin';
    const ext = ({ jpeg: 'jpg', 'svg+xml': 'svg', pdf: 'pdf' })[sub] || sub;
    att = { data: att, name: `pasted.${ext}` };
  }
  const dataUrl = att && att.data, origName = (att && att.name) || 'file';
  const kind = attachKind(origName);
  if (!kind) return null;
  const m = /^data:[^;,]*;base64,(.+)$/.exec(dataUrl || '');
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (!buf.length || buf.length > 20 * 1024 * 1024) return null; // 20MB cap

  const ext = extOf(origName);
  const safe = origName.replace(/[^\w.-]+/g, '_').replace(/^_+/, '').slice(-80) || 'file';
  const prefix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-`;
  const write = (diskName, contents) => {
    const fp = path.join(UPLOADS_DIR, prefix + diskName);
    fs.writeFileSync(fp, contents);
    return fp;
  };

  try {
    if (ext === 'heic' || ext === 'heif') {
      // Browsers can't display HEIC and Read expects a common format — transcode.
      const src = write(safe, buf);
      const out = src.replace(/\.(heic|heif)$/i, '') + '.jpg';
      execFileSync('sips', ['-s', 'format', 'jpeg', src, '--out', out]);
      fs.unlinkSync(src);
      return { path: out, kind: 'image' };
    }
    if (OFFICE_EXTS.has(ext)) {
      const src = write(safe, buf);
      let text = '';
      try { text = officeToText(src, ext); } catch {}
      fs.unlinkSync(src);
      return { path: write(`${safe}.txt`, text || `(could not extract text from ${origName})`), kind: 'file' };
    }
    if (ext === 'zip') {
      const src = write(safe, buf);
      let text = '';
      try { text = zipToText(src, origName); } catch {}
      fs.unlinkSync(src);
      return { path: write(`${safe}.txt`, text || `(could not read archive ${origName})`), kind: 'file' };
    }
    return { path: write(safe, buf), kind };
  } catch { return null; }
}

// Enqueue a turn. Turns for one session always run one-at-a-time, in order, so
// the on-disk transcript never has two of *our* writers at once. (A terminal
// can still write independently; each browser turn re-reads the latest file, so
// it always continues from the newest state.)
function chatTurn(sessionId, text, images, newCwd, cb) {
  if (!/^[\w-]+$/.test(sessionId || '')) return cb(new Error('bad session id'));
  const attachments = (Array.isArray(images) ? images : []).map(saveAttachment).filter(Boolean);
  if ((!text || !text.trim()) && !attachments.length) return cb(new Error('empty message'));

  // Existing session: resume from its *launch* dir (firstCwd), not the last cwd
  // recorded in the transcript. `claude --resume` scopes its session lookup to
  // the project slug of the cwd it runs in, and the CLI filed this transcript
  // under the dir the session started in. If the conversation later cd'd into a
  // subfolder, the last-seen cwd points at a different (empty) project slug and
  // resume fails with "No conversation found with session ID". New session (no
  // file yet): use the cwd the caller passed — drainQueue creates it via
  // --session-id.
  const fp = findSessionFile(sessionId);
  let cwd = '';
  if (fp) {
    try {
      const d = parseSessionFile(fp, fs.statSync(fp));
      cwd = d.firstCwd || d.cwd;
    } catch {}
  }
  else { cwd = newCwd || ''; }
  if (!cwd || !fs.existsSync(cwd)) return cb(new Error('working directory is missing'));

  // Reference each attachment by absolute path; Claude reads it with the Read tool.
  const MARKER = { image: 'image', pdf: 'PDF', file: 'file' };
  let prompt = (text || '').trim();
  if (attachments.length) {
    prompt += (prompt ? '\n\n' : '') + attachments.map(a =>
      `[Attached ${MARKER[a.kind]}: ${a.path}]`).join('\n');
  }

  if (!chatQueues.has(sessionId)) chatQueues.set(sessionId, []);
  const q = chatQueues.get(sessionId);
  // A turn is already running and still accepting input: hand the message
  // straight to it (terminal-like) rather than queueing it behind the whole
  // turn — including any background task it's waiting on. Only when nothing is
  // queued ahead, so messages are never reordered.
  if (!q.length && injectMessage(sessionId, prompt)) {
    return cb(null, { running: true, queued: 0, delivered: true });
  }
  q.push({ text: prompt, cwd });
  persistQueue();
  const position = (runningChats.has(sessionId) ? 1 : 0) + q.length - 1;
  drainQueue(sessionId);
  cb(null, { running: true, queued: position });
}

// Parse one line of `--output-format stream-json` and fold any assistant text /
// tool-use blocks into the session's live partial. Best-effort: the on-disk
// transcript remains the source of truth, so a parse miss just dims the preview.
function ingestStreamLine(sessionId, line) {
  let o; try { o = JSON.parse(line); } catch { return; }
  if (o.type !== 'assistant' || !o.message) return;
  const lp = livePartial.get(sessionId);
  if (!lp) return;
  for (const b of (o.message.content || [])) {
    if (b.type === 'text' && b.text) lp.text = (lp.text + b.text).slice(-8000);
    else if (b.type === 'tool_use' && b.name) {
      lp.tools.push({ name: b.name, detail: clip(toolDetail(b.name, b.input)), body: clip(toolBody(b.name, b.input)) });
      // Surface an interactive question the moment it streams in — otherwise it
      // stays hidden until the turn finalizes (AskUserQuestion is filtered out of
      // the tool list), and a headless turn ends right after asking.
      if (b.name === 'AskUserQuestion' && b.input && Array.isArray(b.input.questions)) {
        lp.ask = { questions: b.input.questions };
        // A headless `-p` turn can't pause for input: AskUserQuestion returns
        // "no answer captured" and the model barrels ahead on an assumption.
        // Stop the turn here instead — the question becomes the terminal state
        // and the user's pick (sent as the next turn) carries it forward. This
        // mirrors interactive Ctrl+C mid-tool; the session stays resumable.
        pauseForQuestion(sessionId);
      }
    }
  }
  lp.updatedAt = Date.now();
}

// What a turn is doing right now, for the UI status line (/api/chat-status
// `activity`). Without this the footer only ever said "Claude is working…" —
// even when Claude had already replied and the process was just waiting on a
// background task (a `-p` turn stays alive until its background tasks finish,
// and queued messages wait behind it), or a tool had run silently for minutes.
function trackActivity(e, o) {
  const now = Date.now();
  e.lastEventAt = now;
  if (o.type === 'assistant' && o.message) {
    e.replied = false; // producing again (e.g. reacting to a task notification)
    for (const b of o.message.content || []) {
      if (b.type === 'tool_use') e.curTool = { name: b.name, detail: clip(toolDetail(b.name, b.input)), since: now };
    }
  } else if (o.type === 'user' && Array.isArray(o.message && o.message.content)
             && o.message.content.some(b => b.type === 'tool_result')) {
    e.curTool = null;
  } else if (o.type === 'result') {
    e.curTool = null;
    // A result tagged origin.kind "task-notification" answers a background-task
    // notification, not the user. On resume the CLI flushes a leftover
    // notification from the previous turn ("didn't finish before the previous
    // session ended") and emits a zero-turn result for it *before* it starts on
    // the user's message. Treating that as the reply closed stdin ~1.5s in —
    // the turn then started a long-lived background task (a preview server),
    // never exited, and every later message queued behind it forever.
    const forNotification = o.origin && o.origin.kind === 'task-notification';
    if (!forNotification) e.owesReply = false;
    if (!e.owesReply) {
      e.replied = true; e.repliedAt = now;
      endInputWhenIdle(e); // no-op while background tasks remain (bg is set before the result)
    }
  } else if (o.type === 'system') {
    if (o.subtype === 'task_started') (e.taskStart || (e.taskStart = {}))[o.task_id] = now;
    else if (o.subtype === 'background_tasks_changed') {
      e.bg = (o.tasks || []).map(t => ({
        id: t.task_id, description: t.description || t.task_type || 'background task',
        since: (e.taskStart && e.taskStart[t.task_id]) || now,
      }));
    } else if (o.subtype === 'task_notification') {
      e.bg = (e.bg || []).filter(t => t.id !== o.task_id);
    }
  }
}

// Stop a running turn the moment it asks a question (see ingestStreamLine).
// SIGTERM (not cancel) so finalizeTurn doesn't log it as an error and Claude
// Code flushes the question to the transcript; the UI renders it from there.
function pauseForQuestion(sessionId) {
  const entry = runningChats.get(sessionId);
  if (!entry || entry.killed) return;
  entry.killed = true;          // graceful: not an error, not a user cancel
  if (entry.timer) clearTimeout(entry.timer);
  killEntry(entry);             // a spawned turn finalizes via 'exit'; a reattached one via tick
}

// Auth failures don't crash the CLI cleanly — they surface as API 401 text in
// the stream (and sometimes exit 0 with the failure written to the transcript).
// Match those so the UI can say "re-login" instead of a bare exit code. Only
// matched against an error result's message / stderr (see errorSignalText) so a
// turn that merely *quotes* "/login" in its output doesn't false-flag.
const AUTH_ERR_RE = /API Error: 401|Failed to authenticate|OAuth session expired|invalid authentication|invalid api key|authentication_error|OAuth token (?:has )?(?:expired|been revoked)|please run \/login/i;
const AUTH_ERR_MSG = 'Claude’s sign-in has expired and couldn’t renew itself, so this turn didn’t run. '
  + 'Click “Fix sign-in” to sign in again — and save a long-lived token so this can’t stop you again.';
const AUTH_BACKUP_BAD_MSG = 'Your saved long-lived Claude token was rejected (expired or revoked), so this turn didn’t run. '
  + 'Click “Fix sign-in” to create a new one.';

// Usage/rate limits are the other "not your fault, and a bare exit code is
// useless" failure. The CLI reports them as a 429 or a "usage limit reached"
// line (sometimes exiting 0 after writing it to the transcript). Match those so
// the UI can say "you're out of tokens, resets <when>" instead of "exited 1".
const USAGE_ERR_RE = /usage limit reached|rate.?limit|rate_limit_error|API Error: 429|too many requests|quota (?:exceeded|reached)|\b\d+-hour limit reached|weekly limit reached/i;

// The ONLY stdout content that may carry a genuine auth/usage failure: an
// *error* result's own message text. Everything the CLI streams — `assistant`
// prose, `user` (tool_result) output, a *successful* `result` line (whose
// `result` field just echoes the assistant's final text), `system` init lines,
// and stray non-JSON diagnostics — routinely quotes "please run /login",
// "usage limit reached", "429" etc. without being a real failure. Real
// transcripts bear this out: every historical match was discussion, zero were
// actual limits. So we scan nothing but the error-result message here (stderr,
// the CLI's dedicated error channel, is scanned separately). Returns the text
// to match against, or '' if this line can't be a signal.
function errorSignalText(line) {
  let o; try { o = JSON.parse(line); } catch { return ''; }    // non-JSON → ignore
  if (o.type === 'result' && o.is_error) {
    return typeof o.result === 'string' ? o.result : JSON.stringify(o);
  }
  return '';
}

// Render an epoch (seconds or ms) as a friendly local time, or null if unusable.
function formatResetTime(epochLike) {
  let ms = Number(epochLike);
  if (!isFinite(ms) || ms <= 0) return null;
  if (ms < 1e12) ms *= 1000;                // seconds -> ms
  const d = new Date(ms);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

// Friendly, actionable message for a usage-limit hit. Prefers a reset time
// parsed from the CLI's "…reached|<epoch>" form, else the soonest reset from
// the cached /usage bars.
function usageErrorMessage(line) {
  let reset = null;
  const m = /\|(\d{9,13})\b/.exec(line || '');
  if (m) reset = formatResetTime(m[1]);
  if (!reset && usageState.data) {
    const soonest = [usageState.data.session, usageState.data.weeklyAll, usageState.data.weeklyScoped]
      .filter((b) => b && b.resets_at)
      .map((b) => Date.parse(b.resets_at))
      .filter((t) => isFinite(t))
      .sort((a, b) => a - b)[0];
    if (soonest) reset = formatResetTime(soonest);
  }
  const tail = 'This turn didn’t run. Retry after it resets, or switch this session to a lighter model.';
  return reset
    ? `You’ve reached your Claude usage limit — it resets ${reset}. ${tail}`
    : `You’ve reached your Claude usage limit (see the usage bars up top). ${tail}`;
}

const TAIL_MS = Number(process.env.CLAUDENAV_TAIL_MS) || 400; // log-tail poll interval
const INTERRUPTED_MSG = 'This turn was interrupted before it finished (the server restarted). '
  + 'Any progress it made was saved to the transcript — send your message again to continue where it left off.';

// A fresh turn entry. All the streaming/finalize bookkeeping lives here so a
// turn can be driven identically whether we spawned it this process (has a
// `child`) or reattached to it after a restart (has only a `pid`).
function mkEntry(sessionId, base) {
  return {
    startedAt: Date.now(), killed: false, finalizing: false, reattached: false,
    outOff: 0, errOff: 0,           // bytes of each log already folded
    sawAuth: false, sawUsage: false, usageErrLine: '', stderrTail: '',
    sawResult: false, sawErrResult: false,
    ...base,
  };
}

// Read whatever's new in a turn's stdout/stderr logs and fold it in: update the
// live preview, and watch for auth/usage failures. This is the single reader
// for both live and reattached turns — the logs on disk are the source of
// truth, so a restart loses no output. `flush` also folds a trailing partial
// line (used once at finalize, when no more will be written).
function pumpLogs(sessionId, flush) {
  const e = runningChats.get(sessionId);
  if (!e) return;
  // stdout — newline-delimited stream-json. Only fold complete lines unless
  // flushing, so a record still mid-write isn't parsed half-formed.
  try {
    const size = fs.statSync(e.outFile).size;
    if (size > e.outOff) {
      const chunk = readRange(e.outFile, e.outOff, size);
      let upto = chunk.length;
      if (!flush) { const nl = chunk.lastIndexOf(0x0a); upto = nl >= 0 ? nl + 1 : 0; }
      if (upto > 0) {
        e.outOff += upto;
        for (const line of chunk.subarray(0, upto).toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          // Auth/usage phrases appear constantly in normal output — match only
          // an error result's own message (see errorSignalText), never raw text.
          const sig = errorSignalText(line);
          if (sig) {
            if (!e.sawAuth && AUTH_ERR_RE.test(sig)) e.sawAuth = true;
            if (!e.sawUsage && USAGE_ERR_RE.test(sig)) { e.sawUsage = true; e.usageErrLine = sig; }
          }
          // A terminal `result` line means the turn actually finished — that's
          // how we tell "done" from "interrupted" when reattaching to a pid.
          try {
            const o = JSON.parse(line);
            if (o.type === 'result') { e.sawResult = true; if (o.is_error) e.sawErrResult = true; }
            // The CLI's own auth-failure record: a synthetic assistant message
            // tagged error:"authentication_failed" (structural — prose can't
            // forge it). Any other assistant output means the turn did real work.
            if (o.type === 'assistant') {
              if (o.error === 'authentication_failed') e.sawAuth = true;
              else if (o.message && o.message.model !== '<synthetic>') e.didWork = true;
            }
            trackActivity(e, o);
          } catch {}
          ingestStreamLine(sessionId, line);
        }
      }
    }
  } catch { /* log not created yet / vanished — ignore */ }
  // stderr — the CLI's dedicated error channel; scan a rolling tail raw.
  try {
    const size = fs.statSync(e.errFile).size;
    if (size > e.errOff) {
      const chunk = readRange(e.errFile, e.errOff, size);
      e.errOff += chunk.length;
      e.stderrTail = (e.stderrTail + chunk.toString('utf8')).slice(-2000);
      if (!e.sawAuth && AUTH_ERR_RE.test(e.stderrTail)) e.sawAuth = true;
      if (!e.sawUsage && USAGE_ERR_RE.test(e.stderrTail)) { e.sawUsage = true; e.usageErrLine = e.stderrTail; }
    }
  } catch { /* ignore */ }
}

// One periodic pump. For a turn we reattached to (no child handle), also detect
// the process finishing by watching its pid — that's our only completion signal.
function tick(sessionId) {
  const e = runningChats.get(sessionId);
  if (!e) return;
  pumpLogs(sessionId, false);
  // Messages queued while this turn couldn't take input (or left over when
  // drainQueue spawned it with just the first one) go straight in once it can,
  // in order — instead of waiting for a turn that may idle on a long-lived
  // background task for hours.
  const q = chatQueues.get(sessionId);
  if (q && q.length && canInject(e)) {
    while (q.length && injectMessage(sessionId, q[0].text)) q.shift();
    persistQueue();
  }
  // A reattached turn (no child handle) is done when its pid is gone. NOT at its
  // first `result`: a `-p` turn stays alive after replying while its background
  // tasks run (and emits another result per task notification) — finalizing at
  // the first one let a queued message start a second process on the same
  // session. Pid reuse is ruled out once, at reattach (pidIsTurn). sawResult
  // still decides clean finish vs. interrupted.
  if (e.reattached && e.pid && !isAlive(e.pid)) {
    finalizeTurn(sessionId, null, { interrupted: true });
  }
}

// Wind a turn down exactly once: final flush, translate any failure into
// actionable guidance, drop live state + logs, then start the next queued turn.
function finalizeTurn(sessionId, err, opts = {}) {
  const e = runningChats.get(sessionId);
  if (!e || e.finalizing) return;
  e.finalizing = true;
  if (e.timer) clearTimeout(e.timer);
  if (e.tailTimer) clearInterval(e.tailTimer);
  if (e.endTimer) clearTimeout(e.endTimer);
  e.inputEnded = true;
  pumpLogs(sessionId, true);                   // fold the tail before deciding
  runningChats.delete(sessionId);
  livePartial.delete(sessionId);

  // "Interrupted" only counts if the turn never produced its terminal result —
  // a turn that finished cleanly just before we noticed the pid is gone is done,
  // not interrupted.
  const interrupted = !!opts.interrupted && !e.sawResult;
  if (!e.killed && e.sawAuth) {
    noteAuthFailure(!!e.usedBackup);
    // The normal login just died but a backup token is saved: run the same
    // message again on the backup, so the user never sees the failure. Only if
    // the turn did nothing else (an auth failure lands before any work).
    if (!e.usedBackup && !e.didWork && e.text && shouldUseBackup()) {
      console.log(`[claudenav] sign-in failed for ${sessionId}; retrying on the saved long-lived token`);
      try { fs.rmSync(e.outFile, { force: true }); fs.rmSync(e.errFile, { force: true }); } catch {}
      lastChatError.delete(sessionId);
      lastChatErrorKind.delete(sessionId);
      spawnTurn(sessionId, e.text, e.cwd, e.mode, e.model);
      return;
    }
  }
  if (!e.killed && (err || e.sawAuth || e.sawUsage || interrupted)) {
    // Precedence: auth (401) > usage (429/limit) > missing binary > interrupted
    // > generic. Auth/usage surface even on exit 0, so they win over a code.
    let msg, kind = null;
    const spawnFailed = err && (err.code === 'ENOENT' || err.code === 'EINVAL');
    if (e.sawAuth) { msg = e.usedBackup ? AUTH_BACKUP_BAD_MSG : AUTH_ERR_MSG; kind = 'auth'; }
    else if (e.sawUsage) { msg = usageErrorMessage(e.usageErrLine); kind = 'usage'; }
    else if (spawnFailed) { msg = MISSING_BIN_MSG; kind = 'missing'; }
    else if (interrupted) { msg = INTERRUPTED_MSG; kind = 'interrupted'; }
    else { msg = e.stderrTail || (err && err.message) || 'turn failed'; }
    lastChatError.set(sessionId, msg.trim().slice(0, 500));
    if (kind) lastChatErrorKind.set(sessionId, kind); else lastChatErrorKind.delete(sessionId);
  }
  try { fs.rmSync(e.outFile, { force: true }); fs.rmSync(e.errFile, { force: true }); } catch {}
  persistRuns();
  drainQueue(sessionId); // start the next queued turn, if any
  maybeRelaunch();       // if a relaunch was deferred, fire it once fully idle
}

// Spawn one turn, DETACHED, with stdout/stderr redirected to per-turn log files.
// Detaching (new process group) + redirecting to files (not parent-owned pipes)
// is what lets the turn outlive a server restart, the way a terminal session
// would: the CLI keeps running and keeps writing here, and the next boot
// reattaches via the persisted pid (see reconcileOnBoot).
function spawnTurn(sessionId, text, cwd, mode, model) {
  // First turn of a brand-new session creates it at our chosen id; later turns
  // (and all turns of existing sessions) resume it. stream-json + --verbose lets
  // us read assistant blocks as they land.
  const exists = findSessionFile(sessionId);
  const base = exists ? ['--resume', sessionId] : ['--session-id', sessionId];
  // The prompt goes in on stdin as stream-json, and stdin stays open for the
  // life of the turn — so a message sent while the turn is still running (most
  // often: Claude replied but is waiting on a background task) is delivered
  // straight into the live process, like typing in a terminal, instead of
  // queueing behind it (see injectMessage). Input is closed once the turn is
  // idle (endInputWhenIdle); the CLI then finishes up and exits.
  const args = [...base, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
  // bypassPermissions keeps the historical skip-flag behavior (honoring
  // CLAUDE_SAFE); any other mode is passed straight through to the CLI.
  if (mode === 'bypassPermissions') {
    if (SKIP_PERMS) args.push('--dangerously-skip-permissions');
    else args.push('--permission-mode', 'default');
  } else {
    args.push('--permission-mode', mode);
  }
  if (model) args.push('--model', model);

  const outFile = path.join(TURNS_DIR, sessionId + '.out');
  const errFile = path.join(TURNS_DIR, sessionId + '.err');
  let outFd = null, errFd = null, child, usedBackup = false;
  try {
    outFd = fs.openSync(outFile, 'w');         // truncate any prior turn's logs
    errFd = fs.openSync(errFile, 'w');
    // stdin is a pipe we write stream-json user messages into (the first one
    // immediately, below). If the server dies, the pipe closes: the CLI treats
    // that EOF gracefully — finishes the current work, waits for background
    // tasks, then exits — so a restart never kills the turn. detached:true makes
    // the child its own process-group leader so it survives our restart.
    // PYTHONUNBUFFERED: Python block-buffers stdout when it isn't a TTY, so a
    // long script Claude runs (e.g. an API retry loop) showed nothing until it
    // exited — Claude, and its background-task output file, saw no progress for
    // minutes. Unbuffered output lets it watch progress as it happens.
    // Normal login unless it's known-broken and a long-lived token is saved
    // (see shouldUseBackup).
    usedBackup = shouldUseBackup();
    child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['pipe', outFd, errFd], detached: true,
      env: claudeEnv(usedBackup) });
  } catch (err) {
    try { if (outFd != null) fs.closeSync(outFd); } catch {}
    try { if (errFd != null) fs.closeSync(errFd); } catch {}
    // Couldn't even spawn (missing binary) — record a stub so finalizeTurn can
    // turn ENOENT/EINVAL into the "Fix setup" guidance, then wind down.
    runningChats.set(sessionId, mkEntry(sessionId, { pid: null, child: null, cwd, mode, model, outFile, errFile }));
    return finalizeTurn(sessionId, err);
  }
  try { fs.closeSync(outFd); fs.closeSync(errFd); } catch {} // the child holds its own dups
  child.unref();

  const e = mkEntry(sessionId, { pid: child.pid, child, cwd, mode, model, outFile, errFile, usedBackup, text });
  e.stdin = child.stdin;
  child.stdin.on('error', () => { e.inputEnded = true; }); // EPIPE if the CLI already exited
  livePartial.set(sessionId, { text: '', tools: [], ask: null, updatedAt: Date.now() });
  runningChats.set(sessionId, e);
  persistRuns();
  writeUserMessage(e, text);

  child.on('error', err => finalizeTurn(sessionId, err));
  child.on('exit', code => finalizeTurn(sessionId, code === 0 ? null : new Error('claude exited with code ' + code)));
  e.tailTimer = setInterval(() => tick(sessionId), TAIL_MS);
  armStallGuard(sessionId, e);
}

// Most recent sign of life for a turn: its stream/stderr logs, its transcript,
// and any subagent transcripts (a long Task can leave the parent quiet).
function lastActivityAt(sessionId, e) {
  let t = e.startedAt;
  const see = fp => { try { t = Math.max(t, fs.statSync(fp).mtimeMs); } catch {} };
  see(e.outFile); see(e.errFile);
  if (!e.transcript) e.transcript = findSessionFile(sessionId);
  if (e.transcript) {
    see(e.transcript);
    const sub = path.join(e.transcript.replace(/\.jsonl$/, ''), 'subagents');
    try { for (const f of fs.readdirSync(sub)) see(path.join(sub, f)); } catch {}
  }
  return t;
}

// Stop a turn only if it has stalled (or exceeded an opt-in hard cap). Checked
// once a minute — cheap (a few stats) and off the 5s /api/sessions hot path.
function armStallGuard(sessionId, e) {
  e.timer = setInterval(() => {
    const now = Date.now();
    const overCap = TURN_MAX_MS > 0 && now - e.startedAt > TURN_MAX_MS;
    const stalled = now - lastActivityAt(sessionId, e) > TURN_IDLE_MS;
    if (!overCap && !stalled) return;
    clearInterval(e.timer);
    e.killed = true;
    lastChatError.set(sessionId, overCap
      ? `This turn hit the ${Math.round(TURN_MAX_MS / 60000)}-minute limit and was stopped. Progress so far is saved — send again to continue.`
      : `This turn went silent for ${Math.max(1, Math.round(TURN_IDLE_MS / 60000))} minutes and was stopped as stuck. Progress so far is saved — send again to continue.`);
    lastChatErrorKind.set(sessionId, 'interrupted'); // gentle UI treatment, no "Turn error:" prefix
    killEntry(e);
  }, STALL_CHECK_MS);
}

function writeUserMessage(e, text) {
  e.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  e.replied = false;         // a reply is now owed — don't close input before it
  e.owesReply = true;        // cleared only by a result that answers user input (see trackActivity)
  e.lastInputAt = Date.now();
}

// Can a new message go straight into this running turn? Only a turn we spawned
// this process (a reattached one has no stdin) whose input is still open.
function canInject(e) {
  return !!(e && e.stdin && !e.inputEnded && !e.killed && !e.finalizing);
}

// Deliver a message into a running turn (see spawnTurn). Mid-tool, the CLI
// folds it into the current turn at the next step; while Claude is only
// waiting on a background task, it answers right away.
function injectMessage(sessionId, text) {
  const e = runningChats.get(sessionId);
  if (!canInject(e)) return false;
  try { writeUserMessage(e, text); } catch { return false; }
  clearTimeout(e.endTimer);
  // Start the live preview fresh for this reply; earlier replies are already
  // in the transcript the UI renders.
  const lp = livePartial.get(sessionId);
  if (lp) { lp.text = ''; lp.tools = []; lp.ask = null; lp.updatedAt = Date.now(); }
  return true;
}

// Close a turn's input once it's idle — replied, no background tasks left, and
// nothing just sent — so the CLI exits instead of waiting for more input. A
// short grace absorbs races with a message arriving as the reply lands (and a
// message already written before the close is still processed: EOF is graceful).
const INPUT_GRACE_MS = 1500;
function endInputWhenIdle(e) {
  if (!e.stdin || e.inputEnded) return;
  clearTimeout(e.endTimer);
  e.endTimer = setTimeout(() => {
    if (e.inputEnded || !e.replied || e.owesReply || (e.bg && e.bg.length)) return;
    if (Date.now() - (e.lastInputAt || 0) < INPUT_GRACE_MS) return endInputWhenIdle(e);
    e.inputEnded = true;
    try { e.stdin.end(); } catch {}
  }, INPUT_GRACE_MS);
}

function activityOf(e) {
  if (!e || !e.outFile) return null; // assess/handover one-shots have no stream
  return {
    startedAt: e.startedAt,
    lastEventAt: e.lastEventAt || e.startedAt,
    replied: !!e.replied,
    tool: e.curTool || null,
    background: e.bg || [],
  };
}

function drainQueue(sessionId) {
  if (runningChats.has(sessionId)) return;
  const q = chatQueues.get(sessionId);
  if (!q || !q.length) return;
  const { text, cwd } = q.shift();
  persistQueue();
  lastChatError.delete(sessionId);
  lastChatErrorKind.delete(sessionId);
  spawnTurn(sessionId, text, cwd, effectiveMode(sessionId), effectiveModel(sessionId));
}

// Reattach to a turn that was still running when a previous server process
// exited: no child handle, so we tail its logs and watch its pid for
// completion. Replays the log already on disk so the live view isn't blank.
// Is `pid` still the claude process running this session's turn? (Guards against
// pid reuse across a restart: alive alone isn't enough.)
function pidIsTurn(pid, sessionId) {
  if (!pid || !isAlive(pid)) return false;
  if (process.platform === 'win32') return true; // no `ps`; alive is the best we have
  try {
    const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return cmd.includes(sessionId);
  } catch { return false; }
}

function reattachTurn(sessionId, r) {
  const e = mkEntry(sessionId, {
    pid: r.pid, child: null, cwd: r.cwd, mode: r.mode, model: r.model,
    outFile: r.outFile, errFile: r.errFile, usedBackup: !!r.usedBackup,
  });
  e.startedAt = r.startedAt || Date.now();
  e.reattached = true;
  livePartial.set(sessionId, { text: '', tools: [], ask: null, updatedAt: Date.now() });
  runningChats.set(sessionId, e);
  pumpLogs(sessionId, false);                  // catch up on output written before this boot
  // Process already gone (or its pid recycled by something else)? Finalize now
  // from the logs. A live pid that's still this session's claude is reattached
  // even if it already replied — it may be waiting on background tasks.
  if (!pidIsTurn(e.pid, sessionId)) return finalizeTurn(sessionId, null, { interrupted: true });
  e.tailTimer = setInterval(() => tick(sessionId), TAIL_MS);
  armStallGuard(sessionId, e);
}

// On boot, rediscover in-flight turns and the queue a previous process left
// behind, so a restart mid-turn is invisible: a turn still running is reattached
// and finishes normally; one that died in the gap is finalized from its logs
// (surfacing an "interrupted" notice only if it never produced a result).
function reconcileOnBoot() {
  let runs = {}, queue = {};
  try { runs = JSON.parse(fs.readFileSync(RUNS_FILE, 'utf8')) || {}; } catch {}
  try { queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')) || {}; } catch {}
  for (const [id, r] of Object.entries(runs)) {
    if (!/^[\w-]+$/.test(id) || !r || !r.outFile) continue;
    if (r.pid && isAlive(r.pid)) {
      reattachTurn(id, r);
    } else {
      // Died before we could reattach — set up a transient entry and finalize
      // from whatever its logs captured.
      runningChats.set(id, mkEntry(id, {
        pid: r.pid, child: null, cwd: r.cwd, mode: r.mode, model: r.model,
        outFile: r.outFile, errFile: r.errFile,
      }));
      finalizeTurn(id, null, { interrupted: true });
    }
  }
  persistRuns();
  for (const [id, q] of Object.entries(queue)) {
    if (/^[\w-]+$/.test(id) && Array.isArray(q) && q.length) chatQueues.set(id, q);
  }
  persistQueue();
  for (const id of chatQueues.keys()) drainQueue(id);
}

// Stop the running turn for a session and discard anything queued behind it.
function chatCancel(sessionId, cb) {
  if (!/^[\w-]+$/.test(sessionId || '')) return cb(new Error('bad session id'));
  const q = chatQueues.get(sessionId);
  const dropped = q ? q.length : 0;
  if (q) q.length = 0;
  persistQueue();
  const entry = runningChats.get(sessionId);
  if (!entry && !dropped) return cb(new Error('nothing running to stop'));
  if (entry) {
    entry.killed = true;                      // so finalizeTurn doesn't log it as an error
    killEntry(entry);
    // A spawned turn finalizes via its 'exit' handler; a reattached turn has
    // none, so finalize it here (SIGTERM is on its way regardless).
    if (entry.reattached) finalizeTurn(sessionId, null);
  }
  lastChatError.delete(sessionId);
  lastChatErrorKind.delete(sessionId);
  cb(null, { stopped: !!entry, dropped });
}

// The server stopping must NOT take running turns with it: they're detached and
// keep running (and writing their transcript + logs) across our restart, the
// way a terminal session would. We persist their pids/logs so the next boot
// reattaches (see reconcileOnBoot). Queued turns are persisted too.
function shutdown() {
  persistRuns();
  persistQueue();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------------------
// Housekeeping — git state per repo + wrap-readiness verdict
// ---------------------------------------------------------------------------

function git(cwd, args) {
  // stdio[2]='pipe' captures git's stderr onto the thrown error instead of
  // letting it leak to our stdout/stderr (which the LaunchAgent tees to the
  // log). Expected failures here — a branch with no upstream (`@{u}`), a
  // non-repo dir — are caught by callers, so without this they'd spam the log.
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// ---------------------------------------------------------------------------
// Self-version + update/relaunch — lets the browser notice new code and apply it
// ---------------------------------------------------------------------------

const REPO_DIR = __dirname;            // server.js lives at the repo root
const BOOT_ID = Date.now();            // unique per process — changes on restart
function gitRepo(args) { try { return git(REPO_DIR, args); } catch { return ''; } }
const BOOT_HEAD = gitRepo(['rev-parse', '--short', 'HEAD']);  // code this process started on

// `git fetch` is networked and can stall, so we run it in the background at most
// once per TTL and serve the last-known "commits behind" count to callers.
let fetchState = { at: 0, running: false, behind: 0 };
const FETCH_TTL = 5 * 60 * 1000;
function maybeFetch() {
  const now = Date.now();
  if (fetchState.running || (fetchState.at && now - fetchState.at < FETCH_TTL)) return;
  if (!BOOT_HEAD) return;                                 // not a git checkout
  fetchState.running = true;
  execFile('git', ['-C', REPO_DIR, 'fetch', '--quiet'], { timeout: 20000 }, () => {
    fetchState.running = false;
    fetchState.at = Date.now();
    fetchState.behind = Number(gitRepo(['rev-list', '--count', 'HEAD..@{u}'])) || 0;
  });
}

// What the running process is, what's on disk now, and what's upstream.
function versionInfo() {
  maybeFetch();
  const head = gitRepo(['rev-parse', '--short', 'HEAD']) || BOOT_HEAD;
  const branch = gitRepo(['rev-parse', '--abbrev-ref', 'HEAD']);
  const dirty = gitRepo(['status', '--porcelain']).split('\n').filter(Boolean).length;
  const hasRemote = !!gitRepo(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  // Local commits not on the upstream. A `--ff-only` pull refuses to run when
  // ahead > 0 ("Not possible to fast-forward"), so this must gate canUpdate too
  // — a clean-but-diverged checkout would otherwise show a button doomed to fail.
  const ahead = hasRemote ? (Number(gitRepo(['rev-list', '--count', '@{u}..HEAD'])) || 0) : 0;
  return {
    bootId: BOOT_ID,        // changes when the server restarts
    bootHead: BOOT_HEAD,    // commit the process is running
    head,                   // commit currently checked out on disk
    branch,
    dirty,
    behind: fetchState.behind,
    ahead,
    hasRemote,
    // Safe to fast-forward only when clean, actually behind, and NOT diverged.
    canUpdate: hasRemote && fetchState.behind > 0 && dirty === 0 && ahead === 0,
  };
}

// A relaunch (in-app update, or the watchdog auto-applying a new commit) that
// arrives mid-turn is deferred until every turn has finished, so a deploy never
// interrupts active work. maybeRelaunch fires once the server goes idle.
let pendingRelaunch = null; // { pull } while a relaunch waits for turns to drain
function relaunchNow(pull) {
  if (pull) { try { git(REPO_DIR, ['pull', '--ff-only']); } catch { /* keep running the current code */ } }
  persistRuns();
  persistQueue();
  process.exit(42); // run-server.sh treats 42 as "relaunch now"
}
function maybeRelaunch() {
  if (pendingRelaunch && runningChats.size === 0) {
    const { pull } = pendingRelaunch;
    pendingRelaunch = null;
    setTimeout(() => relaunchNow(pull), 100);
  }
}

// Pull (optional) then ask run-server.sh to relaunch us via the dedicated exit
// code 42. Responds first, then exits a beat later so the HTTP reply lands.
function selfUpdate({ pull }, cb) {
  if (!BOOT_HEAD) return cb(new Error('not a git checkout — cannot self-update'));
  // Turn(s) in flight: don't interrupt them (the whole point of this work).
  // Remember the request and relaunch when the server next goes idle; the pull
  // happens at that point so it picks up the newest commit.
  if (runningChats.size > 0) {
    pendingRelaunch = { pull: !!pull };
    return cb(null, { relaunching: true, deferred: true, head: gitRepo(['rev-parse', '--short', 'HEAD']) });
  }
  if (pull) {
    try { git(REPO_DIR, ['pull', '--ff-only']); }
    catch (e) {
      const msg = (e.stderr || e.stdout || e.message || '').toString().trim().slice(0, 300);
      return cb(new Error('git pull --ff-only failed: ' + (msg || 'unknown error')));
    }
  }
  cb(null, { relaunching: true, head: gitRepo(['rev-parse', '--short', 'HEAD']) });
  setTimeout(() => relaunchNow(false), 300); // pull (if any) already applied above
}

// ---------------------------------------------------------------------------
// Usage limits — mirrors Claude Code's /usage menu (current session + weekly).
// Same source the CLI uses: GET /api/oauth/usage with the stored OAuth token.
// ---------------------------------------------------------------------------

// The CLI's OAuth credentials ({accessToken, refreshToken, expiresAt,
// refreshTokenExpiresAt, …}) live in the macOS Keychain (Claude
// Code-credentials) or, on other platforms, in ~/.claude/.credentials.json.
function readPrimaryCreds() {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8');
    const c = JSON.parse(raw)?.claudeAiOauth;
    if (c && c.accessToken) return c;
  } catch {}
  if (process.platform === 'darwin') {
    try {
      const raw = execFileSync('security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const c = JSON.parse(raw)?.claudeAiOauth;
      if (c && c.accessToken) return c;
    } catch {}
  }
  return null;
}
function readOAuthToken() {
  const c = readPrimaryCreds();
  return c ? c.accessToken : null;
}

// ---------------------------------------------------------------------------
// Backup sign-in — a long-lived token so headless turns survive a dead login.
// ---------------------------------------------------------------------------
// The normal login is a short-lived access token plus a rotating refresh token.
// When the refresh fails ("OAuth session expired and could not be refreshed" —
// seen after overnight expiry, or once a refresh token is revoked/rotated away),
// every headless turn fails until someone runs /login in a terminal. `claude
// setup-token` mints a ~1-year token for exactly this headless case; the CLI
// uses it when it's in CLAUDE_CODE_OAUTH_TOKEN, with no refresh step to fail.
//
// We store it (Keychain on macOS, else a 0600 file) and use it ONLY when the
// normal login is known-broken: it carries inference scope only, so the normal
// login (full scopes — claude.ai connectors etc.) stays the first choice.
// "Known-broken" = a turn on the normal login failed auth and the stored
// credential hasn't changed since (a fresh /login changes it and switches us
// back), or its refresh token has itself expired.
const AUTH_FILE = path.join(os.homedir(), '.claude', 'claudenav-auth.json');
const BACKUP_KC_SERVICE = 'ClaudeNav-long-lived-token';
const BACKUP_TOKEN_RE = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}$/;
// { savedAt, store:'keychain'|'file', token? (file store only), backupBad, primaryBrokenFp }
let authState = {};
try { authState = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) || {}; } catch {}
let backupToken = null;
function saveAuthState() {
  try { fs.writeFileSync(AUTH_FILE, JSON.stringify(authState), { mode: 0o600 }); fs.chmodSync(AUTH_FILE, 0o600); } catch {}
}
function loadBackupToken() {
  if (authState.store === 'file') return authState.token || null;
  if (authState.store === 'keychain') {
    try {
      return execFileSync('security', ['find-generic-password', '-s', BACKUP_KC_SERVICE, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
    } catch { return null; }
  }
  return null;
}
backupToken = loadBackupToken();

function storeBackupToken(token) {
  if (process.platform === 'darwin') {
    // `security -i` reads the command from stdin, so the secret never shows up
    // in a process listing. BACKUP_TOKEN_RE guarantees no quotes/whitespace.
    execFileSync('security', ['-i'], {
      input: `add-generic-password -U -a ${shQuote(os.userInfo().username)} -s ${BACKUP_KC_SERVICE} -l "ClaudeNav long-lived Claude token" -w ${token}\n`,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    authState = { ...authState, store: 'keychain', token: undefined };
  } else {
    authState = { ...authState, store: 'file', token };
  }
  authState.savedAt = Date.now();
  authState.backupBad = false;
  saveAuthState();
  backupToken = token;
}
function clearBackupToken() {
  if (authState.store === 'keychain') {
    try { execFileSync('security', ['delete-generic-password', '-s', BACKUP_KC_SERVICE], { stdio: 'ignore' }); } catch {}
  }
  authState = { primaryBrokenFp: authState.primaryBrokenFp };
  saveAuthState();
  backupToken = null;
}

// Identifies one login without keeping the secret: changes whenever the user
// signs in again (or the CLI rotates the refresh token).
function credFp(c) {
  if (!c) return 'none';
  return crypto.createHash('sha256').update(String(c.refreshToken || c.accessToken)).digest('hex').slice(0, 16);
}
function primaryHealth() {
  const c = readPrimaryCreds();
  const now = Date.now();
  if (authState.primaryBrokenFp && authState.primaryBrokenFp !== credFp(c)) {
    authState.primaryBrokenFp = null;   // signed in again since — trust it again
    saveAuthState();
  }
  const refreshExpired = !!(c && c.refreshTokenExpiresAt && Number(c.refreshTokenExpiresAt) < now
    && Number(c.expiresAt || 0) < now + 60000);
  return {
    found: !!c,
    broken: !c || !!authState.primaryBrokenFp || refreshExpired,
    accessExpiresAt: c ? Number(c.expiresAt) || null : null,
    refreshExpiresAt: c ? Number(c.refreshTokenExpiresAt) || null : null,
  };
}
// Should the next headless turn run on the backup token? (A token the user
// put in our environment themselves always wins — we leave it alone.)
function shouldUseBackup() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN || !backupToken || authState.backupBad) return false;
  return primaryHealth().broken;
}
function claudeEnv(useBackup) {
  // PYTHONUNBUFFERED: see spawnTurn.
  const env = { ...process.env, PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED || '1' };
  if (useBackup && backupToken) env.CLAUDE_CODE_OAUTH_TOKEN = backupToken;
  return env;
}
// A headless turn failed auth: remember which credential failed.
function noteAuthFailure(usedBackup) {
  if (usedBackup) authState.backupBad = true;
  else authState.primaryBrokenFp = credFp(readPrimaryCreds());
  saveAuthState();
}
function authStatus() {
  return {
    envToken: !!process.env.CLAUDE_CODE_OAUTH_TOKEN,
    backup: {
      set: !!backupToken, savedAt: authState.savedAt || null, bad: !!authState.backupBad,
      hint: backupToken ? '…' + backupToken.slice(-4) : null,
      store: backupToken ? authState.store : null,
    },
    primary: primaryHealth(),
    usingBackup: shouldUseBackup(),
    platform: process.platform,
  };
}
// Check a pasted token against the API before saving it. Only a 401 is a
// definite "bad token" — anything else (scope 403, network) is accepted, since
// the token's real use is inference, which /v1/models doesn't exercise.
function verifyToken(token, cb) {
  const req = https.request('https://api.anthropic.com/v1/models?limit=1', {
    method: 'GET', timeout: 10000,
    headers: { 'Authorization': `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' },
  }, (resp) => { resp.resume(); cb(resp.statusCode === 401 ? new Error('Claude rejected that token — create a new one with `claude setup-token` and paste the whole sk-ant-oat… line') : null); });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', () => cb(null));
  req.end();
}

// Background-refreshed cache of the usage endpoint (networked; don't block).
let usageState = { at: 0, running: false, data: null, error: null };
const USAGE_TTL = 60 * 1000;
function maybeFetchUsage() {
  const now = Date.now();
  if (usageState.running || (usageState.at && now - usageState.at < USAGE_TTL)) return;
  const token = readOAuthToken();
  if (!token) { usageState = { ...usageState, at: now, error: 'no-token' }; return; }
  usageState.running = true;
  const req = https.request('https://api.anthropic.com/api/oauth/usage', {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    timeout: 15000,
  }, (resp) => {
    let body = '';
    resp.on('data', (c) => { body += c; });
    resp.on('end', () => {
      usageState.running = false;
      usageState.at = Date.now();
      if (resp.statusCode === 200) {
        try { usageState.data = summarizeUsage(JSON.parse(body)); usageState.error = null; }
        catch (e) { usageState.error = 'parse'; }
      } else {
        usageState.error = `http-${resp.statusCode}`;
      }
    });
  });
  req.on('error', () => { usageState.running = false; usageState.at = Date.now(); usageState.error = 'network'; });
  req.on('timeout', () => { req.destroy(); });
  req.end();
}

// Reduce the raw payload to the three bars the /usage menu shows.
function summarizeUsage(raw) {
  const limits = Array.isArray(raw?.limits) ? raw.limits : [];
  const pick = (kind) => limits.find((l) => l.kind === kind);
  const session = pick('session');
  const weeklyAll = pick('weekly_all');
  const weeklyScoped = pick('weekly_scoped');
  const bar = (l, label) => l ? {
    label,
    percent: Math.round(l.percent),
    severity: l.severity || 'normal',
    resets_at: l.resets_at || null,
  } : null;
  return {
    session: bar(session, 'Current session'),
    weeklyAll: bar(weeklyAll, 'All models'),
    weeklyScoped: weeklyScoped
      ? { ...bar(weeklyScoped, weeklyScoped.scope?.model?.display_name || 'Scoped'),
          model: weeklyScoped.scope?.model?.display_name || null }
      : null,
  };
}

function usageInfo() {
  maybeFetchUsage();
  return { ...usageState.data ? usageState.data : {}, error: usageState.error, at: usageState.at };
}

// ---------------------------------------------------------------------------
// Available models — fetched from the Anthropic Models API once a day so the
// per-session picker tracks new releases (and drops retired ones) without a
// code change. Uses the same stored OAuth token as the usage fetch. Keeps the
// last good list (seeded from DEFAULT_MODELS) on failure and retries sooner.
// ---------------------------------------------------------------------------
let modelsState = { at: 0, running: false, list: DEFAULT_MODELS, source: 'default', error: null };
const MODELS_TTL = 24 * 60 * 60 * 1000;     // refresh once a day on success
const MODELS_RETRY = 30 * 60 * 1000;        // but retry sooner after a failure
// "Claude Opus 4.8" -> "Opus 4.8"; fall back to the bare id.
function shortModelLabel(displayName, id) {
  return displayName ? displayName.replace(/^Claude\s+/i, '') : id;
}
function parseModelsList(raw) {
  const data = Array.isArray(raw?.data) ? raw.data : [];
  return data
    .filter((m) => typeof m?.id === 'string' && m.id.startsWith('claude-'))
    .map((m) => ({ id: m.id, label: shortModelLabel(m.display_name, m.id) }));
}
function maybeFetchModels() {
  const now = Date.now();
  const ttl = modelsState.error ? MODELS_RETRY : MODELS_TTL;
  if (modelsState.running || (modelsState.at && now - modelsState.at < ttl)) return;
  const token = readOAuthToken();
  if (!token) { modelsState = { ...modelsState, at: now, error: 'no-token' }; return; }
  modelsState.running = true;
  const req = https.request('https://api.anthropic.com/v1/models?limit=100', {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
    },
    timeout: 15000,
  }, (resp) => {
    let body = '';
    resp.on('data', (c) => { body += c; });
    resp.on('end', () => {
      modelsState.running = false;
      modelsState.at = Date.now();
      if (resp.statusCode === 200) {
        try {
          const list = parseModelsList(JSON.parse(body));
          // Only adopt a non-empty list; otherwise keep the last good one.
          if (list.length) { modelsState.list = list; modelsState.source = 'api'; modelsState.error = null; }
          else modelsState.error = 'empty';
        } catch { modelsState.error = 'parse'; }
      } else {
        modelsState.error = `http-${resp.statusCode}`;
      }
    });
  });
  req.on('error', () => { modelsState.running = false; modelsState.at = Date.now(); modelsState.error = 'network'; });
  req.on('timeout', () => { req.destroy(); });
  req.end();
}

// The picker payload: 'default' first, then the current model list. Carries
// source/error/at so the UI can tell live-from-API apart from the fallback.
function modelsInfo() {
  maybeFetchModels();
  return {
    models: [{ id: 'default', label: 'Default' }, ...modelsState.list],
    source: modelsState.source,
    error: modelsState.error,
    at: modelsState.at,
  };
}

function gitInfo(cwd) {
  try { if (git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return { isRepo: false }; }
  catch { return { isRepo: false }; }
  const info = { isRepo: true, branch: '', dirty: 0, files: [], ahead: 0, behind: 0, hasRemote: false };
  try { info.branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']); } catch {}
  try {
    const lines = git(cwd, ['status', '--porcelain']).split('\n').filter(Boolean);
    info.dirty = lines.length;
    info.files = lines.slice(0, 50);
  } catch {}
  try {
    const c = git(cwd, ['rev-list', '--left-right', '--count', '@{u}...HEAD']).split(/\s+/).map(Number);
    info.behind = c[0] || 0; info.ahead = c[1] || 0; info.hasRemote = true;
  } catch { info.hasRemote = false; }
  return info;
}

// Set of working directories that belong to a known session (guards git writes).
function knownCwds() {
  return new Set(buildData().projects.map(p => p.cwd).filter(Boolean));
}

function housekeeping() {
  const { projects } = buildData();
  const repos = projects.map(p => {
    const busy = p.sessions.some(s => s.status === 'working');
    let gi = { isRepo: false };
    try { gi = gitInfo(p.cwd); } catch {}
    let verdict;
    if (busy) verdict = 'busy';
    else if (!gi.isRepo) verdict = 'clean';     // nothing to save
    else if (gi.dirty > 0) verdict = 'dirty';   // uncommitted work
    else if (gi.ahead > 0) verdict = 'unpushed'; // committed but not pushed
    else verdict = 'clean';
    return {
      cwd: p.cwd,
      name: p.name,
      liveTerminals: p.liveTerminals,
      verdict,
      git: gi,
      sessions: p.sessions.map(s => ({ sessionId: s.sessionId, title: s.title, status: s.status })),
    };
  });
  const order = { busy: 0, dirty: 1, unpushed: 2, clean: 3 };
  repos.sort((a, b) => (order[a.verdict] - order[b.verdict]) || a.name.localeCompare(b.name));
  return { repos, generatedAt: Date.now() };
}

// ---------------------------------------------------------------------------
// Repo history — local git stats for the in-browser visualiser
// ---------------------------------------------------------------------------

// Like git() but tolerates the large output of a full `git log` (the default
// 1MB execFileSync buffer overflows on big repos).
function gitOut(cwd, args, maxBuffer = 64 * 1024 * 1024) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer });
}

// Build a full history snapshot for one repo from local git, entirely offline:
// overview, weekly commit volume, top contributors, a weekday×hour punch-card,
// a by-extension byte breakdown, and the most recent commits. Restricted to
// known-session directories (same guard as the git write endpoints).
function repoHistory(cwd) {
  if (!knownCwds().has(cwd)) { const e = new Error('unknown working directory'); e.status = 403; throw e; }
  try {
    if (git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error('x');
  } catch { const e = new Error('not a git repository'); e.status = 400; throw e; }

  const US = '\x1f'; // unit separator — safe field delimiter inside git formats
  let branch = '', head = '', remoteUrl = '';
  try { branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']); } catch {}
  try { head = git(cwd, ['rev-parse', '--short', 'HEAD']); } catch {}
  try { remoteUrl = git(cwd, ['remote', 'get-url', 'origin']); } catch {}

  // One pass over every commit: author name, email, ISO author date.
  let raw = '';
  try { raw = gitOut(cwd, ['log', `--format=%an${US}%ae${US}%aI`]); } catch {}
  const lines = raw.split('\n').filter(Boolean);

  const WEEKS = 52;
  const MS_WEEK = 7 * 24 * 3600 * 1000;
  const now = Date.now();
  const weekly = new Array(WEEKS).fill(0);
  const punchCard = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const contribMap = new Map(); // name<email> -> { name, count }
  let firstDate = null, lastDate = null;

  for (const line of lines) {
    const [name, email, iso] = line.split(US);
    const key = (name || '') + '<' + (email || '') + '>';
    const c = contribMap.get(key) || { name: name || 'unknown', count: 0 };
    c.count++; contribMap.set(key, c);
    const t = Date.parse(iso);
    if (Number.isNaN(t)) continue;
    if (firstDate === null || t < firstDate) firstDate = t;
    if (lastDate === null || t > lastDate) lastDate = t;
    const d = new Date(t);
    punchCard[d.getDay()][d.getHours()]++;
    const weeksAgo = Math.floor((now - t) / MS_WEEK);
    if (weeksAgo >= 0 && weeksAgo < WEEKS) weekly[WEEKS - 1 - weeksAgo]++;
  }

  // Byte share by file extension across tracked files (a rough "languages").
  const languages = {};
  try {
    const files = gitOut(cwd, ['ls-files']).split('\n').filter(Boolean);
    for (const f of files.slice(0, 50000)) {
      const base = f.slice(f.lastIndexOf('/') + 1);
      const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1).toLowerCase() : '(none)';
      let size = 0;
      try { size = fs.statSync(path.join(cwd, f)).size; } catch {}
      languages[ext] = (languages[ext] || 0) + size;
    }
  } catch {}

  // Latest commits with subject lines (separate, small query).
  let recentCommits = [];
  try {
    recentCommits = gitOut(cwd, ['log', '-20', `--format=%h${US}%an${US}%aI${US}%s`])
      .split('\n').filter(Boolean)
      .map(l => { const [sha, author, date, message] = l.split(US); return { sha, author, date, message }; });
  } catch {}

  return {
    repo: {
      name: cwd.split('/').filter(Boolean).slice(-1)[0] || cwd,
      cwd, branch, head, remoteUrl,
      totalCommits: lines.length,
      contributors: contribMap.size,
      firstDate, lastDate,
    },
    weekly,
    punchCard,
    contributors: [...contribMap.values()].sort((a, b) => b.count - a.count).slice(0, 20),
    languages,
    recentCommits,
  };
}

function gitCommit(cwd, message, cb) {
  if (!knownCwds().has(cwd)) return cb(new Error('unknown working directory'));
  const msg = (message || '').trim() || 'checkpoint (ClaudeNav wrap-up)';
  try {
    git(cwd, ['add', '-A']);
    const out = execFileSync('git', ['-C', cwd, 'commit', '-m', msg], { encoding: 'utf8' });
    cb(null, { committed: true, output: out.trim().split('\n').slice(-1)[0] });
  } catch (e) {
    cb(new Error((e.stderr || e.stdout || e.message || 'commit failed').toString().trim().slice(0, 300)));
  }
}

function gitPush(cwd, cb) {
  if (!knownCwds().has(cwd)) return cb(new Error('unknown working directory'));
  try {
    const out = execFileSync('git', ['-C', cwd, 'push'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    cb(null, { pushed: true, output: (out || 'pushed').trim().split('\n').slice(-1)[0] });
  } catch (e) {
    cb(new Error((e.stderr || e.stdout || e.message || 'push failed').toString().trim().slice(0, 300)));
  }
}

// ---------------------------------------------------------------------------
// Per-session git worktrees — each session gets its own isolated clone so
// parallel sessions never edit the same working tree.
// ---------------------------------------------------------------------------

function sanitizeLeaf(name) {
  return (name || 'session').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'session';
}

// Pick a fresh, canonical commit to branch a new worktree from. Branching off
// whatever the main checkout's HEAD happens to point at makes every new session
// inherit a stale state — a leftover feature branch, or a `main` that's behind
// origin. Prefer the repo's default branch, refreshed from origin when there's
// a remote, so a new session always starts from clean, recent code. Falls back
// to local HEAD when there's no remote / no discoverable default branch.
function worktreeBase(cwd) {
  const hasRemote = (() => { try { return !!git(cwd, ['remote']); } catch { return false; } })();
  if (!hasRemote) {
    // No remote: use the local default branch if it's not the one checked out
    // here, else HEAD. (Can't check out a branch that's already in use.)
    return 'HEAD';
  }
  // Refresh so origin/<default> is current. Best-effort and bounded — an
  // offline / slow remote must not wedge session creation; we just fall back
  // to the last-fetched origin ref (or HEAD).
  try { execFileSync('git', ['-C', cwd, 'fetch', '--quiet', 'origin'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 }); }
  catch { /* offline / no such remote — use whatever origin refs we already have */ }
  // Resolve the default branch: origin/HEAD when set, else probe the usual names.
  let def = '';
  try { def = git(cwd, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']); } catch {}
  if (!def) {
    for (const cand of ['origin/main', 'origin/master']) {
      try { git(cwd, ['rev-parse', '--verify', '-q', cand + '^{commit}']); def = cand; break; } catch {}
    }
  }
  return def || 'HEAD';
}

// Keep our own worktree directory out of the repo's eyes. Session worktrees live
// at <repo>/.claude/worktrees/<leaf>, which in a repo without a .gitignore for
// `.claude/` (every wizard-created website) shows up as an untracked change: the
// project folder then reads as permanently "Draft", a `git add -A` publish
// commits the worktrees tree into the site, and a fast-forward sync looks unsafe.
// Written to .git/info/exclude — local and untracked, so we never edit a file the
// user owns. Idempotent.
function excludeWorktrees(cwd) {
  try {
    let dir = git(cwd, ['rev-parse', '--git-common-dir']);
    if (!path.isAbsolute(dir)) dir = path.resolve(cwd, dir);
    const file = path.join(dir, 'info', 'exclude');
    const line = '.claude/worktrees/';
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (cur.split('\n').some(l => l.trim() === line)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) +
      '# ClaudeNav session worktrees\n' + line + '\n');
  } catch { /* best-effort — a missing exclude only costs cosmetics */ }
}

// Create a worktree on a fresh branch off the repo's up-to-date default branch
// (see worktreeBase); returns its path + branch.
function gitWorktreeAdd(cwd, name, cb) {
  if (!knownCwds().has(cwd)) return cb(new Error('unknown working directory'));
  try { if (git(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return cb(new Error('not a git repo')); }
  catch { return cb(new Error('not a git repo')); }
  // A repo with no commits has no HEAD to branch a worktree from ("fatal:
  // invalid reference: HEAD"). Treat it like a non-repo: the caller falls back
  // to a plain session in the folder itself.
  try { git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']); }
  catch { return cb(new Error('no commits yet')); }
  excludeWorktrees(cwd);
  const leaf = sanitizeLeaf(name) + '-' + crypto.randomBytes(3).toString('hex');
  const branch = 'session/' + leaf;
  const wtPath = path.join(cwd, '.claude', 'worktrees', leaf);
  const base = worktreeBase(cwd);
  try {
    execFileSync('git', ['-C', cwd, 'worktree', 'add', '-b', branch, wtPath, base],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    cb(null, { path: wtPath, branch, base });
  } catch (e) {
    cb(new Error((e.stderr || e.message || 'worktree add failed').toString().trim().slice(0, 300)));
  }
}

// ---------------------------------------------------------------------------
// New-project bootstrapping — browse the filesystem, make folders, git init.
// All three are bounded to the user's home dir: the browser-driven picker has
// no business reaching outside it, and the bound keeps the path guard simple
// (the git write endpoints guard on knownCwds(); a fresh folder isn't known
// yet, so these need their own boundary).
// ---------------------------------------------------------------------------

const HOME = os.homedir();

// Resolve a candidate path and confirm it stays within HOME. Returns the
// resolved absolute path, or null if it escapes (via .., symlink, etc.).
function underHome(p) {
  if (!p || typeof p !== 'string') return null;
  let abs;
  try { abs = fs.realpathSync(path.resolve(p)); }
  catch { abs = path.resolve(p); } // may not exist yet (mkdir target) — resolve lexically
  const root = fs.realpathSync(HOME);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

// List immediate subdirectories of a path (dotfiles hidden by default), plus
// whether the path itself is a git repo. Powers the new-project folder picker.
function browseDir(p) {
  const abs = underHome(p && p.trim() ? p : HOME);
  if (!abs) { const e = new Error('path is outside your home directory'); e.status = 403; throw e; }
  let entries = [];
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); }
  catch { const e = new Error('cannot read that folder'); e.status = 400; throw e; }
  const dirs = entries
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b))
    .map(name => ({ name, path: path.join(abs, name) }));
  let isRepo = false;
  try { isRepo = git(abs, ['rev-parse', '--is-inside-work-tree']) === 'true'; } catch {}
  const parent = path.dirname(abs);
  return {
    path: abs,
    parent: (abs !== fs.realpathSync(HOME) && underHome(parent)) ? parent : null,
    home: fs.realpathSync(HOME),
    isRepo,
    dirs,
  };
}

function makeDir(parent, name) {
  const base = underHome(parent);
  if (!base) { const e = new Error('parent is outside your home directory'); e.status = 403; throw e; }
  const clean = (name || '').trim();
  if (!clean || /[/\\]/.test(clean) || clean === '.' || clean === '..') {
    const e = new Error('invalid folder name'); e.status = 400; throw e;
  }
  const target = path.join(base, clean);
  if (!underHome(path.dirname(target))) { const e = new Error('outside your home directory'); e.status = 403; throw e; }
  try { fs.mkdirSync(target, { recursive: true }); }
  catch (e2) { const e = new Error('could not create folder: ' + e2.message); e.status = 400; throw e; }
  return { path: fs.realpathSync(target) };
}

// `git init` a folder (idempotent) so the wrap-up / commit / push machinery
// has a repo to work with. New projects start as a plain session in the folder
// (not a worktree — there's no HEAD to branch from yet); worktrees stay the
// per-project "+ New session" affordance for established repos.
function gitInit(cwd, cb) {
  const abs = underHome(cwd);
  if (!abs) return cb(new Error('outside your home directory'));
  if (!fs.existsSync(abs)) return cb(new Error('folder does not exist'));
  try {
    if (git(abs, ['rev-parse', '--is-inside-work-tree']) === 'true') return cb(null, { path: abs, alreadyRepo: true });
  } catch {}
  try {
    execFileSync('git', ['-C', abs, 'init'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    cb(null, { path: abs, initialized: true });
  } catch (e) {
    cb(new Error((e.stderr || e.message || 'git init failed').toString().trim().slice(0, 300)));
  }
}

// ---------------------------------------------------------------------------
// Website wizard — a guided "+ New project" path for non-devs: name a site,
// and get a local folder, a starter page, a GitHub repo, and a live GitHub
// Pages URL in one step. Runs alongside the plain folder picker (unchanged).
//
// The `gh` CLI is the engine: it already owns GitHub auth (keychain/config),
// creates the repo, pushes, and enables Pages via its API — so there are no
// tokens to wrangle and no new dependency. "Publish" for these sites is just
// commit + push to main (the existing /api/commit + /api/push), because Pages
// redeploys on every push. Signing in is interactive (`gh auth login` in a
// terminal), like the Claude re-login flow.
// ---------------------------------------------------------------------------

function resolveGhBin() {
  if (process.env.GH_BIN) return process.env.GH_BIN;
  const isWin = process.platform === 'win32';
  try {
    // `where` on Windows, POSIX `command -v` elsewhere. `where` can list several
    // matches (one per line) — take the first.
    const out = isWin
      ? execFileSync('where', ['gh'], { encoding: 'utf8' })
      : execFileSync('/bin/sh', ['-c', 'command -v gh'], { encoding: 'utf8' });
    const first = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
    if (first) return first;
  } catch { /* not on PATH; probe known install dirs */ }
  const candidates = isWin
    ? [
        // winget / MSI installer default, scoop, choco — all common on Windows.
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI', 'gh.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'GitHub CLI', 'gh.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'gh.exe'),
        path.join(HOME, 'scoop', 'shims', 'gh.exe'),
        'C:\\ProgramData\\chocolatey\\bin\\gh.exe',
      ]
    : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', path.join(HOME, '.local', 'bin', 'gh')];
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null;
}
const GH_BIN = resolveGhBin();

function gh(args, opts = {}) {
  if (!GH_BIN) { const e = new Error('the GitHub CLI (gh) is not installed'); e.code = 'GH_MISSING'; throw e; }
  return execFileSync(GH_BIN, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024, ...opts,
  }).trim();
}
function ghErr(e) {
  return (e.stderr || e.stdout || e.message || 'GitHub operation failed').toString().trim().slice(0, 400);
}

// {installed, authed, user, platform} — cheap enough to call on every wizard
// open. `platform` lets the UI word the install/sign-in hints per-OS (the
// terminal-opening + install steps differ on Windows vs macOS).
function ghStatus() {
  const platform = process.platform;
  if (!GH_BIN) return { installed: false, authed: false, user: null, platform };
  try { return { installed: true, authed: true, user: gh(['api', 'user', '--jq', '.login']), platform }; }
  catch { return { installed: true, authed: false, user: null, platform }; }
}

// Repo/URL-safe slug from a human site name. Empty if nothing usable is left.
function siteSlug(name) {
  return (name || '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// Folders provisioned/imported as websites through the wizard. This is what
// tells the publish UI "treat this repo as a site" even before Pages is on, so
// ordinary code repos (which also have a GitHub remote) never get a misleading
// "Not online" pill. A repo with Pages already enabled counts as a site too
// (see siteStatus), so this only needs to remember the wizard's own creations.
const SITES_FILE = path.join(os.homedir(), '.claude', 'claudenav-sites.json');
const knownSites = new Set();
try {
  const raw = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8'));
  if (Array.isArray(raw)) for (const p of raw) if (typeof p === 'string') knownSites.add(p);
} catch { /* no file yet */ }
function rememberSite(cwd) {
  const abs = underHome(cwd);
  if (!abs) return;
  knownSites.add(abs);
  try { fs.writeFileSync(SITES_FILE, JSON.stringify([...knownSites])); } catch {}
}

function starterIndexHtml(name) {
  const t = String(name || 'My Website').replace(/[<&>]/g, c => ({ '<': '&lt;', '&': '&amp;', '>': '&gt;' }[c]));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${t}</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font: 17px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
           display: grid; place-items: center; min-height: 100vh;
           background: #0f1115; color: #e6e6e6; text-align: center; padding: 2rem; }
    .card { max-width: 40rem; }
    h1 { font-size: clamp(2rem, 6vw, 3.5rem); margin: 0 0 .5rem; }
    p { opacity: .8; margin: .25rem 0; }
    .hint { margin-top: 2rem; font-size: .9rem; opacity: .55; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${t}</h1>
    <p>Your new website is live. 🎉</p>
    <p>Open the chat in ClaudeNav and describe what you'd like it to look like.</p>
    <p class="hint">Edit this file (index.html) or ask Claude — then hit Publish.</p>
  </div>
</body>
</html>
`;
}
function starterReadme(name) {
  return `# ${name || 'My Website'}\n\nA website built with ClaudeNav. Edit \`index.html\` (or ask Claude), then Publish to update the live site.\n`;
}

// Create a website end-to-end: folder → starter files → git repo + first commit
// → GitHub repo (pushed) → GitHub Pages enabled. Returns the local cwd and the
// live URL. Best-effort on Pages (propagation lag / already-enabled are fine).
function createSite({ name, parent }, cb) {
  const status = ghStatus();
  if (!status.installed) return cb(new Error('the GitHub CLI (gh) is not installed — install it from https://cli.github.com'));
  if (!status.authed) return cb(new Error('not signed in to GitHub — connect your account first'));
  const slug = siteSlug(name);
  if (!slug) return cb(new Error('please enter a site name (letters and numbers)'));

  const base = underHome(parent && String(parent).trim() ? parent : HOME);
  if (!base) return cb(new Error('that location is outside your home directory'));
  const cwd = path.join(base, slug);
  try { if (fs.existsSync(cwd) && fs.readdirSync(cwd).length) return cb(new Error(`a folder named "${slug}" already exists here — pick another name`)); }
  catch { /* unreadable — mkdir below will surface it */ }

  const owner = status.user;
  try {
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'index.html'), starterIndexHtml(name));
    fs.writeFileSync(path.join(cwd, 'README.md'), starterReadme(name));

    git(cwd, ['init']);
    try { git(cwd, ['symbolic-ref', 'HEAD', 'refs/heads/main']); } catch { /* older git defaults are fine */ }
    git(cwd, ['add', '-A']);
    execFileSync('git', ['-C', cwd, 'commit', '-m', 'Initial website (ClaudeNav)'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return cb(new Error('could not set up the folder: ' + (e.message || 'failed')));
  }

  try {
    gh(['repo', 'create', slug, '--source', cwd, '--public', '--push', '--remote', 'origin'], { cwd });
  } catch (e) {
    return cb(new Error('created locally, but publishing to GitHub failed: ' + ghErr(e)));
  }

  // Enable Pages from main / root. Non-fatal: a fresh repo can 404 briefly, and
  // re-runs hit "already enabled" — either way the URL is deterministic.
  const pagesUrl = `https://${owner}.github.io/${slug}/`;
  try { gh(['api', '-X', 'POST', `repos/${owner}/${slug}/pages`, '-f', 'source[branch]=main', '-f', 'source[path]=/']); }
  catch { /* propagation lag or already enabled — leave a note via pagesEnabled */ }

  rememberSite(cwd);
  cb(null, { cwd, slug, owner, repoUrl: `https://github.com/${owner}/${slug}`, pagesUrl });
}

// Live-site status for an existing repo. `GET repos/{nwo}/pages` 404s when Pages
// is off (→ enabled:false); when on, `.html_url` is authoritative (it handles
// custom domains and user/org root sites, unlike the deterministic guess).
// `.source.branch` is the branch GitHub actually serves — publishing has to land
// there or the push is a no-op as far as the live site is concerned.
function pagesInfo(nwo) {
  try {
    const j = JSON.parse(gh(['api', `repos/${nwo}/pages`,
      '--jq', '{url: .html_url, branch: .source.branch}']));
    return { enabled: true, url: j.url || null, branch: j.branch || null };
  } catch { return { enabled: false, url: null, branch: null }; }
}

// List the signed-in user's own repos, newest activity first — the picker for
// "edit a site I already have on GitHub". Lists every repo the user can
// *access* — not just ones they own — via the affiliations endpoint, so repos
// in orgs and repos they collaborate on show up too (e.g. an org-owned site).
// `gh repo list` without an owner only returns the personal account's repos,
// which silently hides org/collaborator repos; `user/repos?affiliation=…` is
// the authoritative "everything I can touch" list.
function ghListRepos(cb) {
  const status = ghStatus();
  if (!status.installed) return cb(new Error('the GitHub CLI (gh) is not installed'));
  if (!status.authed) return cb(new Error('not signed in to GitHub'));
  try {
    const raw = JSON.parse(gh(['api',
      'user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100',
      '--paginate']) || '[]');
    const repos = raw
      .filter(r => !r.archived)
      .map(r => ({
        name: r.name,
        nameWithOwner: r.full_name,
        description: r.description,
        visibility: r.private ? 'PRIVATE' : 'PUBLIC',
        url: r.html_url,
        pushedAt: r.pushed_at,
        isFork: r.fork,
      }))
      .sort((a, b) => String(b.pushedAt || '').localeCompare(String(a.pushedAt || '')));
    cb(null, { owner: status.user, repos });
  } catch (e) { cb(new Error(ghErr(e))); }
}

// Clone an existing repo into a $HOME folder so it can be maintained + published
// from ClaudeNav. If the target folder is already that repo (same origin), reuse
// it rather than failing — the "I already have it locally" case. Reports the
// live Pages URL when the repo already serves one.
function importSite({ repo, parent }, cb) {
  const status = ghStatus();
  if (!status.installed) return cb(new Error('the GitHub CLI (gh) is not installed'));
  if (!status.authed) return cb(new Error('not signed in to GitHub'));
  const nwo = String(repo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(nwo)) return cb(new Error('pick a repository'));
  const [owner, slug] = nwo.split('/');

  const base = underHome(parent && String(parent).trim() ? parent : HOME);
  if (!base) return cb(new Error('that location is outside your home directory'));
  const cwd = path.join(base, slug);

  try {
    if (fs.existsSync(cwd) && fs.readdirSync(cwd).length) {
      // Non-empty: only OK if it's already this same repo checked out here.
      let origin = '';
      try { origin = git(cwd, ['remote', 'get-url', 'origin']); } catch { /* not a repo */ }
      const matches = origin && new RegExp(`[/:]${owner}/${slug}(\\.git)?/?$`, 'i').test(origin);
      if (!matches) return cb(new Error(`a different folder named "${slug}" already exists here — rename or move it first`));
      const pi = pagesInfo(nwo);
      rememberSite(cwd);
      return cb(null, { cwd, slug, owner, reused: true, repoUrl: `https://github.com/${nwo}`,
        pagesUrl: pi.url || `https://${owner}.github.io/${slug}/`, pagesEnabled: pi.enabled });
    }
  } catch { /* unreadable — clone below will surface it */ }

  try { gh(['repo', 'clone', nwo, cwd]); }
  catch (e) { return cb(new Error('could not download the repository: ' + ghErr(e))); }

  const pi = pagesInfo(nwo);
  rememberSite(cwd);
  cb(null, { cwd, slug, owner, repoUrl: `https://github.com/${nwo}`,
    pagesUrl: pi.url || `https://${owner}.github.io/${slug}/`, pagesEnabled: pi.enabled });
}

// Turn on GitHub Pages for an existing repo (served from its default branch /
// root) — for an imported site that wasn't publishing yet. Idempotent: an
// already-enabled repo just returns its current URL.
function enablePages({ repo }, cb) {
  const status = ghStatus();
  if (!status.authed) return cb(new Error('not signed in to GitHub'));
  const nwo = String(repo || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(nwo)) return cb(new Error('bad repo'));
  const [owner, slug] = nwo.split('/');
  let branch = 'main';
  try { branch = gh(['api', `repos/${nwo}`, '--jq', '.default_branch']) || 'main'; } catch { /* assume main */ }
  try { gh(['api', '-X', 'POST', `repos/${nwo}/pages`, '-f', `source[branch]=${branch}`, '-f', 'source[path]=/']); }
  catch (e) {
    const pi = pagesInfo(nwo);
    if (pi.enabled) return cb(null, { pagesEnabled: true, pagesUrl: pi.url });
    return cb(new Error(ghErr(e)));
  }
  const pi = pagesInfo(nwo);
  cb(null, { pagesEnabled: true, pagesUrl: pi.url || `https://${owner}.github.io/${slug}/` });
}

// ---------------------------------------------------------------------------
// Publish status — "is what I made actually live?" for a Pages-backed site.
// The honest definition: working tree clean AND the pushed commit is the exact
// commit GitHub Pages last built AND that build succeeded. Everything else is a
// flavour of "not live", collapsed into plain-language states for non-devs:
//   draft      — uncommitted or unpushed changes (not online yet)
//   publishing — pushed, Pages still building (or built an older commit)
//   live       — pushed commit is built and serving
//   failed     — the Pages build errored
//   offline    — repo has a GitHub remote but Pages isn't enabled
//   local      — no GitHub remote (saved on this computer only)
// The networked half (Pages build) is cached per-repo so callers can poll.
// ---------------------------------------------------------------------------

function gitTry(cwd, args, dflt = '') { try { return git(cwd, args); } catch { return dflt; } }

function relTimeShort(iso) {
  const t = Date.parse(iso || '');
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

const pagesCache = new Map(); // nwo -> { at, info }
function pagesState(nwo) {
  const c = pagesCache.get(nwo);
  if (c && Date.now() - c.at < 30000) return c.info;
  let info = { pagesEnabled: false, pagesUrl: null, pagesBranch: null, buildStatus: null, builtCommit: null, builtAt: null };
  try {
    const pi = pagesInfo(nwo);
    if (pi.enabled) {
      info = { pagesEnabled: true, pagesUrl: pi.url, pagesBranch: pi.branch, buildStatus: null, builtCommit: null, builtAt: null };
      try {
        const b = JSON.parse(gh(['api', `repos/${nwo}/pages/builds/latest`,
          '--jq', '{status: .status, commit: .commit, updated_at: .updated_at}']));
        info.buildStatus = b.status || null;
        info.builtCommit = b.commit || null;
        info.builtAt = b.updated_at || null;
      } catch { /* enabled but never built yet — buildStatus stays null */ }
    }
  } catch { /* gh missing / offline — leave defaults, treated as unknown below */ }
  pagesCache.set(nwo, { at: Date.now(), info });
  return info;
}
function invalidatePages(nwo) { if (nwo) pagesCache.delete(nwo); }

// True when the git command succeeds. For predicates like `merge-base
// --is-ancestor`, where the answer is the exit code and stdout is empty (so
// gitTry's "did it return anything" can't distinguish yes from no).
function gitOk(cwd, args) { try { git(cwd, args); return true; } catch { return false; } }

// The project's own checkout behind a (possibly linked) session worktree.
// `git worktree list` always names the main working tree first.
function mainCheckout(cwd) {
  const here = path.resolve(cwd);
  const list = gitTry(cwd, ['worktree', 'list', '--porcelain']);
  const first = (list.split('\n').find(l => l.startsWith('worktree ')) || '').slice('worktree '.length);
  const main = first ? path.resolve(first) : here;
  return { main, isWorktree: main !== here };
}

// The branch a publish must land on for the change to actually go live: the
// branch GitHub Pages serves, else the repo's default branch. Session worktrees
// sit on their own `session/<leaf>` branch, which Pages never builds — so
// "which branch am I on" is the wrong question for publishing, and asking this
// instead is what lets a worktree session ship without a manual merge.
function publishBranch(cwd, pagesBranch) {
  if (pagesBranch) return pagesBranch;
  const head = gitTry(cwd, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
  if (head.startsWith('origin/')) return head.slice('origin/'.length);
  for (const cand of ['main', 'master']) {
    if (gitOk(cwd, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${cand}`])) return cand;
  }
  return gitTry(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], 'main');
}

function repoNwo(cwd) {
  const url = gitTry(cwd, ['remote', 'get-url', 'origin']);
  const m = url.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? { owner: m[1], name: m[2], nwo: `${m[1]}/${m[2]}` } : null;
}

function siteStatus(cwd) {
  const abs = underHome(cwd);
  if (!abs || !fs.existsSync(abs)) return { state: 'unknown', label: 'Unknown' };
  if (gitTry(abs, ['rev-parse', '--is-inside-work-tree']) !== 'true') return { state: 'nonrepo', label: 'Not a website project' };

  // Our own session-worktree directory is not the user's change. excludeWorktrees
  // keeps it out of `status` for repos we've touched; filter it here too so a repo
  // that predates that (or was cloned fresh) doesn't read as permanently "Draft".
  const changes = gitTry(abs, ['status', '--porcelain']).split('\n')
    .filter(Boolean).filter(l => !/\.claude\/worktrees\//.test(l));
  const dirty = changes.length > 0;
  const changeCount = changes.length;

  const r = repoNwo(abs);
  if (!r) return { state: 'local', label: 'Saved on this computer only', dirty, changeCount, hasRemote: false };

  const ps = pagesState(r.nwo);
  // Measure "is my work online" against the branch GitHub serves — NOT against
  // this checkout's own upstream. A session worktree pushed to its own
  // `session/<leaf>` branch has a perfectly up-to-date @{u} while the live site
  // shows none of it; comparing to origin/<publish branch> tells the truth for
  // worktree and main-checkout sessions alike.
  const branch = publishBranch(abs, ps.pagesBranch);
  const remoteRef = `origin/${branch}`;
  const hasUpstream = gitOk(abs, ['rev-parse', '--verify', '-q', `refs/remotes/${remoteRef}`]);
  const ahead = hasUpstream ? (parseInt(gitTry(abs, ['rev-list', '--count', `${remoteRef}..HEAD`], '0'), 10) || 0) : 0;
  const remoteHead = hasUpstream ? gitTry(abs, ['rev-parse', remoteRef]) : '';

  const pagesUrl = ps.pagesUrl || `https://${r.owner}.github.io/${r.name}/`;
  // "Is this a website?" — Pages already on, or created/imported via the wizard.
  // Ordinary code repos (GitHub remote but neither) get state 'repo' and no pill.
  // Check the project folder too, so a session worktree of a wizard site (whose
  // registry entry names the project, not the worktree) still counts as one.
  const isSite = ps.pagesEnabled || knownSites.has(abs) || knownSites.has(mainCheckout(abs).main);
  const base = { isSite, dirty, changeCount, ahead, hasRemote: true, nwo: r.nwo, publishBranch: branch,
    repoUrl: `https://github.com/${r.nwo}`, pagesEnabled: ps.pagesEnabled, pagesUrl, buildStatus: ps.buildStatus };
  if (!isSite) return { state: 'repo', label: 'Code project', ...base };

  let state, label, detail = '';
  if (dirty || !hasUpstream || ahead > 0) {
    state = 'draft'; label = 'Draft — changes not online yet';
    const n = changeCount || ahead;
    detail = n ? `${n} change${n === 1 ? '' : 's'} to publish` : 'changes to publish';
  } else if (!ps.pagesEnabled) {
    state = 'offline'; label = 'Not online yet';
  } else if (ps.buildStatus === 'errored') {
    state = 'failed'; label = 'Publishing failed';
  } else if (ps.buildStatus === 'built' && ps.builtCommit && remoteHead && ps.builtCommit === remoteHead) {
    state = 'live'; label = 'Published — live'; detail = relTimeShort(ps.builtAt);
  } else {
    state = 'publishing'; label = 'Publishing…'; detail = 'usually under a minute';
  }
  return { state, label, detail, ...base };
}

// The one-button "Publish": stage everything, commit (if there's anything to
// commit), then push (setting upstream on the first push). Non-devs never see a
// commit/push distinction — this is the whole ship-it action. Returns the fresh
// status so the pill flips to "Publishing…" immediately.
// The pre-Pages behavior: commit anything pending and push the branch we're on.
// Used for a GitHub repo that isn't a website (see publishSite).
function pushCurrentBranch(abs, message, r, cb) {
  try {
    if (gitTry(abs, ['status', '--porcelain'])) {
      git(abs, ['add', '-A']);
      execFileSync('git', ['-C', abs, 'commit', '-m', (message || '').trim() || 'Update website (ClaudeNav)'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }
    const hasUpstream = !!gitTry(abs, ['rev-parse', '--abbrev-ref', '@{u}']);
    const branch = gitTry(abs, ['rev-parse', '--abbrev-ref', 'HEAD'], 'main');
    const args = hasUpstream ? ['-C', abs, 'push'] : ['-C', abs, 'push', '-u', 'origin', branch];
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return cb(new Error((e.stderr || e.stdout || e.message || 'publish failed').toString().trim().slice(0, 300)));
  }
  invalidatePages(r.nwo);
  cb(null, siteStatus(abs));
}

function publishSite({ cwd, message }, cb) {
  const abs = underHome(cwd);
  if (!abs) return cb(new Error('that folder is outside your home directory'));
  if (gitTry(abs, ['rev-parse', '--is-inside-work-tree']) !== 'true') return cb(new Error('not a website project'));
  const r = repoNwo(abs);
  if (!r) return cb(new Error('this site has no GitHub connection yet'));
  const ps = pagesState(r.nwo);
  const { main, isWorktree } = mainCheckout(abs);
  const isSite = ps.pagesEnabled || knownSites.has(abs) || knownSites.has(main);
  // Not a website — publish means nothing more than "push this branch". Keep the
  // plain behavior; redirecting a code repo's branch onto main would be wrong.
  if (!isSite) return pushCurrentBranch(abs, message, r, cb);
  const branch = publishBranch(abs, ps.pagesBranch);
  excludeWorktrees(abs); // before any `git add -A`, so we never commit our own worktrees
  try {
    if (gitTry(abs, ['status', '--porcelain'])) {
      git(abs, ['add', '-A']);
      execFileSync('git', ['-C', abs, 'commit', '-m', (message || '').trim() || 'Update website (ClaudeNav)'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }
    // Refresh the published branch first: it may have moved since this session
    // was created (another session shipped). Best-effort and bounded — being
    // offline must not wedge publishing; the push below will fail honestly.
    try {
      execFileSync('git', ['-C', abs, 'fetch', '--quiet', 'origin', branch],
        { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    } catch { /* offline / branch doesn't exist yet — fall through */ }
    const remoteRef = `refs/remotes/origin/${branch}`;
    const haveRemote = gitOk(abs, ['rev-parse', '--verify', '-q', remoteRef]);
    // Replay this session's commits on top of what's live, so the user never has
    // to rebase by hand to get their change online. A no-op when this session is
    // already current (the common case — worktrees branch off a fresh origin).
    if (haveRemote && !gitOk(abs, ['merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD'])) {
      try {
        execFileSync('git', ['-C', abs, 'rebase', `origin/${branch}`],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        // Name the clashing files while the rebase is still in progress — that
        // list is the one thing that makes this resolvable without git knowledge.
        const files = gitTry(abs, ['diff', '--name-only', '--diff-filter=U'])
          .split('\n').filter(Boolean).slice(0, 3).join(', ');
        try { git(abs, ['rebase', '--abort']); } catch {}
        return cb(new Error('these changes clash with newer edits that are already online' +
          (files ? ` (${files})` : '') + ' — ask Claude in this session to merge them, then publish again'));
      }
    }
    // Land it on the branch GitHub serves, whatever branch this session is on.
    // Pushing HEAD by ref (not the current branch name) is the whole fix: a
    // session worktree ships to the live branch instead of to a `session/…`
    // branch that Pages never builds.
    execFileSync('git', ['-C', abs, 'push', 'origin', `HEAD:refs/heads/${branch}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (!isWorktree) { try { git(abs, ['branch', `--set-upstream-to=origin/${branch}`]); } catch {} }
  } catch (e) {
    return cb(new Error((e.stderr || e.stdout || e.message || 'publish failed').toString().trim().slice(0, 300)));
  }
  // Keep the project's own checkout current, so the NEXT new session branches
  // off what's live rather than off the pre-publish state. Without this the
  // staleness comes straight back: worktreeBase() branches off origin/<default>,
  // which is fine, but a plain session in the project folder would still see old
  // files. Fast-forward only — never touch a dirty or diverged checkout.
  // `-uno`: untracked files don't block a fast-forward (git refuses on its own if
  // one would be clobbered), and before excludeWorktrees ran they always include
  // our own .claude/worktrees/ — which used to make this sync silently never fire.
  if (isWorktree && !gitTry(main, ['status', '--porcelain', '-uno'])) {
    try {
      if (gitTry(main, ['rev-parse', '--abbrev-ref', 'HEAD']) === branch) {
        execFileSync('git', ['-C', main, 'merge', '--ff-only', `origin/${branch}`],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } else {
        // Not checked out here, so the ref can be updated directly.
        execFileSync('git', ['-C', main, 'fetch', '--quiet', 'origin', `${branch}:${branch}`],
          { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
      }
    } catch { /* diverged or busy — the live site is published either way */ }
  }
  invalidatePages(r.nwo); // force a fresh Pages read on the next status poll
  cb(null, siteStatus(abs));
}

// Merge a session worktree's branch back into the repo's main checkout, then
// remove the worktree. Refuses if the main checkout has uncommitted changes
// (so we never clobber another session's in-flight work).
function gitWorktreeMerge(wtPath, cb) {
  try {
    const branch = git(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const list = git(wtPath, ['worktree', 'list', '--porcelain']);
    const main = (list.split('\n').find(l => l.startsWith('worktree ')) || '').slice('worktree '.length);
    if (!main) return cb(new Error('could not locate main worktree'));
    if (path.resolve(main) === path.resolve(wtPath)) return cb(new Error('this is the main worktree'));
    // `-uno` for the same reason as in publishSite: our own .claude/worktrees/ is
    // untracked in a repo that doesn't ignore it, and counting that as "the user
    // has uncommitted changes" made merge-back refuse on every such repo.
    excludeWorktrees(main);
    if (git(main, ['status', '--porcelain', '-uno'])) {
      return cb(new Error('main checkout has uncommitted changes — commit or stash them first'));
    }
    // Commit anything pending in the session worktree, then merge into main.
    if (git(wtPath, ['status', '--porcelain'])) {
      git(wtPath, ['add', '-A']);
      execFileSync('git', ['-C', wtPath, 'commit', '-m', 'session changes (ClaudeNav)'], { encoding: 'utf8' });
    }
    try {
      execFileSync('git', ['-C', main, 'merge', '--no-edit', branch], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      try { git(main, ['merge', '--abort']); } catch {}
      return cb(new Error('merge conflict — resolve manually: ' + (e.stderr || e.message || '').toString().trim().slice(0, 200)));
    }
    try {
      execFileSync('git', ['-C', main, 'worktree', 'remove', '--force', wtPath], { encoding: 'utf8' });
      git(main, ['branch', '-D', branch]);
    } catch { /* merged fine; cleanup is best-effort */ }
    cb(null, { merged: true, branch, into: git(main, ['rev-parse', '--abbrev-ref', 'HEAD']) });
  } catch (e) {
    cb(new Error((e.stderr || e.message || 'merge error').toString().trim().slice(0, 300)));
  }
}

// ---------------------------------------------------------------------------
// Wrap-up: AI "is it safe to wrap?" enquiry + graceful exit
// ---------------------------------------------------------------------------

// Ask the session itself, headlessly, whether it's safe to close. Returns a
// structured verdict. This adds one turn to the transcript (it's an enquiry).
function assessSession(sessionId, cb) {
  if (!/^[\w-]+$/.test(sessionId || '')) return cb(new Error('bad session id'));
  if (runningChats.has(sessionId)) return cb(new Error('session is busy'));
  const fp = findSessionFile(sessionId);
  if (!fp) return cb(new Error('session not found'));
  let cwd = '';
  try { cwd = parseSessionFile(fp, fs.statSync(fp)).cwd; } catch {}
  if (!cwd || !fs.existsSync(cwd)) return cb(new Error('working directory is missing'));

  const prompt = 'WRAP-UP CHECK. Do not modify any files. Assess whether this session is safe to wrap up and close. '
    + 'Reply with ONLY a single-line JSON object and nothing else: '
    + '{"safe": true|false, "reason": "<=12 words", "commitMessage": "<concise message for any uncommitted work, else empty>"}. '
    + 'safe must be false if you are mid-task or have unfinished work in progress.';
  const args = ['--resume', sessionId, '-p', prompt, '--output-format', 'json'];
  if (SKIP_PERMS) args.push('--dangerously-skip-permissions');

  const child = execFile(CLAUDE_BIN, args, { cwd, maxBuffer: 64 * 1024 * 1024, env: claudeEnv(shouldUseBackup()) }, (err, stdout) => {
    const e = runningChats.get(sessionId); if (e && e.timer) clearTimeout(e.timer);
    runningChats.delete(sessionId);
    if (err && !(e && e.killed)) return cb(new Error('assessment failed'));
    let verdict;
    try {
      const result = (JSON.parse(stdout).result || '').trim();
      const j = result.match(/\{[\s\S]*\}/);
      verdict = JSON.parse(j ? j[0] : result);
    } catch { verdict = { safe: false, reason: 'could not parse assessment', commitMessage: '' }; }
    cb(null, {
      safe: !!verdict.safe,
      reason: String(verdict.reason || '').slice(0, 120),
      commitMessage: String(verdict.commitMessage || '').slice(0, 200),
    });
  });
  const entry = { child, startedAt: Date.now(), killed: false };
  entry.timer = setTimeout(() => { entry.killed = true; try { child.kill('SIGTERM'); } catch {} }, TURN_TIMEOUT_MS);
  runningChats.set(sessionId, entry);
}

// Hand a context-heavy session off to a fresh one. Ask the session to write a
// concise handoff brief (one added turn), then seed a brand-new session with it
// so work continues with a clean context but full continuity. Returns the new
// session id and the brief. Unlike "+ New session" (a blank worktree session),
// this carries the thread forward.
function handoverSession(sessionId, cb) {
  if (!/^[\w-]+$/.test(sessionId || '')) return cb(new Error('bad session id'));
  if (runningChats.has(sessionId)) return cb(new Error('session is busy'));
  const fp = findSessionFile(sessionId);
  if (!fp) return cb(new Error('session not found'));
  let cwd = '';
  try { cwd = parseSessionFile(fp, fs.statSync(fp)).cwd; } catch {}
  if (!cwd || !fs.existsSync(cwd)) return cb(new Error('working directory is missing'));

  const briefPrompt =
    'HANDOFF BRIEF. Your context is nearly full; work will continue in a NEW session that starts '
    + 'fresh and can only see what you write here. Do NOT modify any files. Write a concise but complete '
    + 'brief, in markdown, with these sections: GOAL, DONE, IN PROGRESS / NEXT STEP, KEY FILES & BRANCHES, '
    + 'COMMANDS, GOTCHAS & DECISIONS. Output only the brief.';
  const briefArgs = ['--resume', sessionId, '-p', briefPrompt, '--output-format', 'json'];
  if (SKIP_PERMS) briefArgs.push('--dangerously-skip-permissions');

  const child = execFile(CLAUDE_BIN, briefArgs, { cwd, maxBuffer: 64 * 1024 * 1024, env: claudeEnv(shouldUseBackup()) }, (err, stdout) => {
    const e = runningChats.get(sessionId); if (e && e.timer) clearTimeout(e.timer);
    runningChats.delete(sessionId);
    if (err && !(e && e.killed)) return cb(new Error('handover brief failed'));
    let brief = '';
    try { brief = (JSON.parse(stdout).result || '').trim(); } catch {}
    if (!brief) return cb(new Error('could not produce a handoff brief'));

    // Seed a brand-new session with the brief as its first turn (creates it via
    // --session-id, in the same working directory, so the work continues there).
    const newId = crypto.randomUUID();
    const seed =
      'You are continuing work from a previous Claude Code session that ran low on context. Below is '
      + 'its handoff brief — treat it as the authoritative context for what is done and what comes next. '
      + 'Reply with a one-line acknowledgement and the immediate next step.\n\n--- HANDOFF BRIEF ---\n' + brief;
    const seedArgs = ['--session-id', newId, '-p', seed, '--output-format', 'json'];
    if (SKIP_PERMS) seedArgs.push('--dangerously-skip-permissions');
    execFile(CLAUDE_BIN, seedArgs, { cwd, maxBuffer: 64 * 1024 * 1024, env: claudeEnv(shouldUseBackup()) }, (err2) => {
      if (err2) return cb(new Error('wrote brief but failed to seed the new session'));
      cb(null, { newSession: newId, brief });
    });
  });
  const entry = { child, startedAt: Date.now(), killed: false };
  entry.timer = setTimeout(() => { entry.killed = true; try { child.kill('SIGTERM'); } catch {} }, TURN_TIMEOUT_MS);
  runningChats.set(sessionId, entry);
}

// Gracefully exit the live Claude process(es) in this session's directory.
// SIGTERM lets Claude Code flush the transcript, so the session stays resumable.
function closeSession(sessionId, cb) {
  const fp = findSessionFile(sessionId);
  if (!fp) return cb(new Error('session not found'));
  let cwd = '';
  try { cwd = parseSessionFile(fp, fs.statSync(fp)).cwd; } catch {}
  const { pidsByCwd } = getLiveTerminals();
  const pids = pidsByCwd.get(cwd) || [];
  if (!pids.length) return cb(new Error('no live terminal to close'));
  let killed = 0;
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); killed++; } catch {} }
  cb(null, { killed });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
  const fp = path.join(PUBLIC_DIR, rel);
  if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(fp);
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    // No caching: this is a single-file local app that redeploys on every commit,
    // and a stale cached index.html would silently keep running old JS long after
    // a relaunch. `no-store` guarantees a reload always fetches the current build.
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

function readBody(req, cb, maxBytes = 1e6) {
  let data = '';
  req.on('data', c => { data += c; if (data.length > maxBytes) req.destroy(); });
  req.on('end', () => { try { cb(null, data ? JSON.parse(data) : {}); } catch (e) { cb(e); } });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}`);

  if (url.pathname === '/api/sessions') {
    try {
      const data = buildData();
      try { data.version = versionInfo(); } catch {}
      try { data.usage = usageInfo(); } catch {}
      try { data.models = modelsInfo(); } catch {}
      return sendJSON(res, 200, data);
    }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/version') {
    try { return sendJSON(res, 200, versionInfo()); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/usage') {
    try { return sendJSON(res, 200, usageInfo()); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/models') {
    try { return sendJSON(res, 200, modelsInfo()); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/update' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      selfUpdate({ pull: body.pull !== false }, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/transcript') {
    const id = url.searchParams.get('session') || '';
    const after = Number(url.searchParams.get('after')) || 0;
    const fp = findSessionFile(id);
    if (!fp) return sendJSON(res, 404, { error: 'session not found' });
    try {
      const all = parseTranscript(fp);
      return sendJSON(res, 200, { total: all.length, messages: all.slice(after) });
    } catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/chat' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      chatTurn(body.session, body.text, body.images, body.cwd, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    }, 80 * 1024 * 1024); // allow pasted images
  }

  if (url.pathname === '/api/session-mode' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      try {
        setSessionMode(body.session, body.mode);
        return sendJSON(res, 200, { ok: true, session: body.session, mode: body.mode });
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    });
  }

  if (url.pathname === '/api/session-model' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      try {
        setSessionModel(body.session, body.model);
        return sendJSON(res, 200, { ok: true, session: body.session, model: body.model });
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    });
  }

  if (url.pathname === '/api/archive' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      try {
        const archived = body.archived !== false; // default true; pass false to unarchive
        setArchived(body.session, archived);
        return sendJSON(res, 200, { ok: true, session: body.session, archived });
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    });
  }

  if (url.pathname.startsWith('/uploads/')) {
    const name = path.basename(url.pathname);
    const fp = path.join(UPLOADS_DIR, name);
    if (!fp.startsWith(UPLOADS_DIR)) { res.writeHead(403); return res.end('forbidden'); }
    return fs.readFile(fp, (e, buf) => {
      if (e) { res.writeHead(404); return res.end('not found'); }
      const ext = path.extname(fp).slice(1).toLowerCase();
      const types = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
        webp: 'image/webp', pdf: 'application/pdf',
        txt: 'text/plain', md: 'text/plain', csv: 'text/plain', log: 'text/plain',
        json: 'application/json', xml: 'application/xml', html: 'text/plain',
      };
      res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'max-age=3600' });
      res.end(buf);
    });
  }

  if (url.pathname === '/api/housekeeping') {
    try { return sendJSON(res, 200, housekeeping()); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/repo-history') {
    const cwd = url.searchParams.get('cwd') || '';
    try { return sendJSON(res, 200, repoHistory(cwd)); }
    catch (e) { return sendJSON(res, e.status || 500, { error: e.message }); }
  }

  if (url.pathname === '/api/commit' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      gitCommit(body.cwd, body.message, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/push' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      gitPush(body.cwd, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/worktree' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      gitWorktreeAdd(body.cwd, body.name, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/worktree-merge' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      gitWorktreeMerge(body.path, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/browse') {
    try { return sendJSON(res, 200, browseDir(url.searchParams.get('path') || '')); }
    catch (e) { return sendJSON(res, e.status || 500, { error: e.message }); }
  }

  if (url.pathname === '/api/mkdir' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      try { return sendJSON(res, 200, { ok: true, ...makeDir(body.parent, body.name) }); }
      catch (e) { return sendJSON(res, e.status || 500, { error: e.message }); }
    });
  }

  if (url.pathname === '/api/git-init' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      gitInit(body.cwd, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/gh-status') {
    try { return sendJSON(res, 200, ghStatus()); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/site-create' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      createSite(body, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/gh-repos') {
    return ghListRepos((e, info) => {
      if (e) return sendJSON(res, 400, { error: e.message });
      sendJSON(res, 200, info);
    });
  }

  if (url.pathname === '/api/site-import' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      importSite(body, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/site-enable-pages' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      enablePages(body, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/site-status') {
    try { return sendJSON(res, 200, siteStatus(url.searchParams.get('cwd') || '')); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
  }

  if (url.pathname === '/api/publish' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      publishSite(body, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/assess' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      assessSession(body.session, (e, verdict) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...verdict });
      });
    });
  }

  if (url.pathname === '/api/handover' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      handoverSession(body.session, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/close' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      closeSession(body.session, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/setup-help') {
    // Platform-aware steps to fix a missing/unspawnable `claude` binary. Powers
    // the "Fix setup" help dialog the UI offers on a needsSetup chat error.
    return sendJSON(res, 200, claudeSetupHelp());
  }

  if (url.pathname === '/api/chat-status') {
    const id = url.searchParams.get('session') || '';
    const queued = (chatQueues.get(id) || []).length;
    const lp = livePartial.get(id);
    return sendJSON(res, 200, {
      running: runningChats.has(id) || queued > 0,
      queued,
      error: lastChatError.get(id) || null,
      // Structured flags so the UI can react (offer "Re-login", soften the
      // usage-limit toast) without pattern-matching the human-readable text.
      needsLogin: lastChatErrorKind.get(id) === 'auth',
      usageLimited: lastChatErrorKind.get(id) === 'usage',
      needsSetup: lastChatErrorKind.get(id) === 'missing',
      // A turn cut short by a server restart — its progress was saved and it can
      // be continued; the UI shows this as a gentle notice, not a crash.
      interrupted: lastChatErrorKind.get(id) === 'interrupted',
      partial: lp ? { text: lp.text, tools: lp.tools, ask: lp.ask || null } : null,
      activity: activityOf(runningChats.get(id)),
    });
  }

  if (url.pathname === '/api/chat-cancel' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      chatCancel(body.session, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/open-url' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      openUrl(body.url, (e, info) => {
        if (e) return sendJSON(res, 400, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  if (url.pathname === '/api/auth-status' && req.method === 'GET') {
    return sendJSON(res, 200, authStatus());
  }

  // Save (or, with token:null, remove) the long-lived backup token.
  if (url.pathname === '/api/auth-token' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      if (body.token == null) { clearBackupToken(); return sendJSON(res, 200, { ok: true, ...authStatus() }); }
      // Tolerate a paste with surrounding text/whitespace: pull out the token.
      const m = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}/.exec(String(body.token));
      const token = m && m[0];
      if (!token || !BACKUP_TOKEN_RE.test(token)) {
        return sendJSON(res, 400, { error: 'That doesn’t look like a Claude token — it should start with sk-ant-oat' });
      }
      verifyToken(token, (vErr) => {
        if (vErr) return sendJSON(res, 400, { error: vErr.message });
        try { storeBackupToken(token); } catch (e) {
          return sendJSON(res, 500, { error: 'Could not save the token: ' + ((e.stderr && String(e.stderr).trim()) || e.message) });
        }
        sendJSON(res, 200, { ok: true, ...authStatus() });
      });
    });
  }

  if (url.pathname === '/api/open' && req.method === 'POST') {
    return readBody(req, (err, body) => {
      if (err) return sendJSON(res, 400, { error: 'bad json' });
      openTerminal(body, (e, info) => {
        if (e) return sendJSON(res, 500, { error: e.message });
        sendJSON(res, 200, { ok: true, ...info });
      });
    });
  }

  serveStatic(res, url.pathname);
});

// A port clash is often transient — another local node server (or our own
// previous process mid-restart) briefly holds 4317. Retrying beats exiting:
// exit(1) counts against run-server.sh's 3-crashes-in-60s cap, so a brief
// overlap could otherwise knock ClaudeNav out *permanently*. Retry with backoff
// for ~30s; only give up if the port stays occupied (a real second instance).
const BIND_RETRIES = 10;
const BIND_RETRY_MS = 3000;
let bindAttempts = 0;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    bindAttempts++;
    if (bindAttempts <= BIND_RETRIES) {
      console.error(`Port ${PORT} is busy (attempt ${bindAttempts}/${BIND_RETRIES}) — `
        + `another local server may be using it; retrying in ${BIND_RETRY_MS / 1000}s…`);
      setTimeout(() => server.listen(PORT, HOST), BIND_RETRY_MS);
      return;
    }
    console.error(`Port ${PORT} is still in use after ${BIND_RETRIES} retries — `
      + `ClaudeNav may already be running.`);
    console.error(`Open http://${HOST}:${PORT} or set PORT=<other> to run a second instance.`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  if (bindAttempts) console.log(`Port ${PORT} freed up after ${bindAttempts} retr${bindAttempts > 1 ? 'ies' : 'y'}.`);
  console.log(`ClaudeNav running at http://${HOST}:${PORT}`);
  console.log(`Reading sessions from ${PROJECTS_DIR}`);
  // Rediscover any turns/queue a previous process left mid-flight, so a restart
  // is invisible: live turns are reattached, ones that died in the gap are
  // finalized from their logs. Best-effort — never let it stop the server.
  try { reconcileOnBoot(); } catch (e) { console.error('[claudenav] reconcile on boot failed:', e && e.message); }
});
