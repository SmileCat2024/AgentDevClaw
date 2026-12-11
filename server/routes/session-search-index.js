/**
 * Per-session content search for /protoclaw/search_sessions. The transcript is
 * authoritative; the SQLite file is a disposable projection. This index is
 * distinct from thread search: keep full text and raw message positions.
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToLoop } from 'node:timers/promises';

import { SESSION_SEARCH_MAX_RESULTS } from '../shared/constants.js';
import { cleanSessionText } from '../shared/string-helpers.js';
import { readSessionIndexShared, getPrebuiltSessionFilePath, getPrebuiltAgentSessionDir } from '../shared/session-access.js';
import { readSessionSnapshotFile } from '../shared/session-file-reader.js';

const SEARCH_SNIPPET_RADIUS = 64;
const SEARCH_SNIPPET_MAX_CHARS = 360;
const SEARCH_SNIPPET_CONTEXT_MAX_CHARS = 160;
const SEARCH_MATCHES_PER_SESSION = 10;
const SEARCH_DEFAULT_PAGE_SIZE = 20;
const searchQueues = new Map();

function openIndex(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -2048;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS documents (
        sid TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL, message_count INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS messages (
        sid TEXT NOT NULL REFERENCES documents(sid) ON DELETE CASCADE,
        mi INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, lower_text TEXT NOT NULL,
        PRIMARY KEY (sid, mi)
      ) WITHOUT ROWID;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function getSearchIndexPath(agentId) {
  return path.join(getPrebuiltAgentSessionDir(agentId), 'session-content-search-v1.db');
}

function searchableText(message) {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('\n');
}

export async function extractSessionSearchText(sessionPath) {
  const parsed = await readSessionSnapshotFile(sessionPath);
  const messages = Array.isArray(parsed?.runtime?.context?.messages) ? parsed.runtime.context.messages : [];
  return messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => `[${m.role}] ${m.content}`).join('\n');
}

/** Message indices address the original transcript, not the indexed subset. */
export async function extractSessionSearchMessages(sessionPath) {
  const parsed = await readSessionSnapshotFile(sessionPath);
  const messages = Array.isArray(parsed?.runtime?.context?.messages) ? parsed.runtime.context.messages : [];
  const rows = [];
  for (const [i, message] of messages.entries()) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = searchableText(message);
    if (text.trim()) rows.push({ i, r: message.role, t: text });
  }
  return rows;
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function synchronize(db, agentId, records) {
  // No transcript text crosses this read. The map is bounded by session count.
  const stamps = new Map(db.prepare('SELECT sid, mtime, size, message_count FROM documents').all().map(row => [row.sid, row]));
  const valid = new Set(records.map(record => record.id));
  const remove = db.prepare('DELETE FROM documents WHERE sid = ?');
  const addDocument = db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?)');
  const addMessage = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
  const stale = [...stamps.keys()].filter(id => !valid.has(id));
  if (stale.length) transaction(db, () => {
    for (const id of stale) { remove.run(id); stamps.delete(id); }
  });

  // Amortize commits without keeping a write transaction open across file IO.
  // The batch holds at most this budget plus the one snapshot being read.
  const pending = [];
  let pendingBytes = 0;
  function flush() {
    if (!pending.length) return;
    transaction(db, () => {
      for (const { id, mtime, size, old, messages } of pending) {
        if (old) remove.run(id);
        if (!messages) continue;
        addDocument.run(id, mtime, size, messages.length);
        for (const { i, r, t } of messages) addMessage.run(id, i, r, t, t.toLowerCase());
      }
    });
    for (const { id, mtime, size, messages } of pending) {
      if (messages) stamps.set(id, { mtime, size, message_count: messages.length });
      else stamps.delete(id);
    }
    pending.length = 0;
    pendingBytes = 0;
  }
  for (const record of records) {
    const { id } = record;
    const mtime = Number(record.fileMtimeMs) || 0;
    const size = Number(record.fileSize) || 0;
    const old = stamps.get(id);
    if (old?.mtime === mtime && old.size === size) continue;
    let messages;
    try {
      // Read one source snapshot at a time, including on a cold rebuild. An
      // unreadable snapshot is not marked current and is retried next search.
      messages = await extractSessionSearchMessages(getPrebuiltSessionFilePath(agentId, id));
    } catch {
      if (!old) continue;
    }
    const bytes = messages?.reduce((total, { t }) => total + t.length * 2 + 96, 0) ?? 0;
    if (pendingBytes + bytes > 1024 * 1024) flush();
    pending.push({ id, mtime, size, old, messages });
    pendingBytes += bytes;
    if (pending.length >= 64 || pendingBytes >= 1024 * 1024) {
      flush();
      await yieldToLoop();
    }
  }
  flush();
  return stamps;
}

function buildMatchSnippet(text, idx, queryLower) {
  const hitEnd = idx + queryLower.length;
  let start = Math.max(0, idx - SEARCH_SNIPPET_RADIUS);
  let end = Math.min(text.length, hitEnd + SEARCH_SNIPPET_RADIUS);
  const nlBefore = start > 0 ? text.lastIndexOf('\n', start) : -1;
  if (nlBefore >= 0 && start - nlBefore <= 40) start = nlBefore + 1;
  const nlAfter = text.indexOf('\n', Math.min(end, text.length));
  if (nlAfter >= 0 && nlAfter - end <= 40) end = nlAfter;
  if (end - start > SEARCH_SNIPPET_MAX_CHARS) {
    start = Math.max(0, idx - SEARCH_SNIPPET_RADIUS);
    end = Math.min(text.length, hitEnd + SEARCH_SNIPPET_RADIUS);
  }
  return { snippet: text.slice(start, end), leadingEllipsis: start > 0, trailingEllipsis: end < text.length };
}

function countOccurrences(textLower, queryLower) {
  let count = 0;
  for (let at = textLower.indexOf(queryLower); at >= 0; at = textLower.indexOf(queryLower, at + queryLower.length)) count++;
  return count;
}

function readMatches(db, id, queryLower) {
  const firstHits = db.prepare(`SELECT mi, role, text FROM messages
    WHERE sid = ? AND instr(lower_text, ?) > 0 ORDER BY mi LIMIT ?`);
  const previousUser = db.prepare("SELECT mi, role, text FROM messages WHERE sid = ? AND mi < ? AND role = 'user' ORDER BY mi DESC LIMIT 1");
  const nextAssistant = db.prepare("SELECT mi, role, text FROM messages WHERE sid = ? AND mi > ? AND role = 'assistant' ORDER BY mi LIMIT 1");
  const matches = [];
  for (const { mi, role, text } of firstHits.iterate(id, queryLower, SEARCH_MATCHES_PER_SESSION)) {
    const lower = text.toLowerCase();
    const first = lower.indexOf(queryLower);
    const start = Math.max(0, first - 240);
    const end = Math.min(text.length, first + queryLower.length + 600);
    const match = {
      index: mi, role, ...buildMatchSnippet(text, first, queryLower),
      occurrences: countOccurrences(lower, queryLower),
      excerpt: text.slice(start, end), excerptLeadingEllipsis: start > 0, excerptTrailingEllipsis: end < text.length,
    };
    if (!matches.length) {
      const neighbor = (role === 'assistant' ? previousUser : nextAssistant).get(id, mi);
      if (neighbor) match.context = {
        index: neighbor.mi, relation: neighbor.mi < mi ? 'prev' : 'next', role: neighbor.role,
        snippet: neighbor.text.slice(0, SEARCH_SNIPPET_CONTEXT_MAX_CHARS),
        truncated: neighbor.text.length > SEARCH_SNIPPET_CONTEXT_MAX_CHARS,
      };
    }
    matches.push(match);
  }
  return matches;
}

async function search(agentId, file, query, queryLower, openDirectory, options) {
  const scope = options.scope === 'main' || options.scope === 'archived' ? options.scope : 'all';
  const sort = options.sort === 'recency' ? 'recency' : 'relevance';
  const offset = Number.isFinite(Number(options.offset)) && Number(options.offset) > 0 ? Math.floor(Number(options.offset)) : 0;
  const rawLimit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : SEARCH_DEFAULT_PAGE_SIZE;
  const limit = Math.min(Math.max(rawLimit, 1), SESSION_SEARCH_MAX_RESULTS);
  const normalizeDir = (dir) => String(dir || '').replace(/\\/g, '/').toLowerCase();
  const directoryFilter = normalizeDir(openDirectory);
  const projectFilter = cleanSessionText(options.projectId);
  const response = { query, scope, sort, offset, limit, results: [], total: 0, indexed: 0 };
  const { sessions } = await readSessionIndexShared(agentId);
  const db = openIndex(file);
  try {
    const indexed = await synchronize(db, agentId, sessions);
    const count = db.prepare('SELECT count(*) AS matches FROM messages WHERE sid = ? AND instr(lower_text, ?) > 0');
    const results = [];
    let scanned = 0;
    for (const record of sessions) {
      const stamp = indexed.get(record.id);
      if (!stamp) continue;
      const projectId = cleanSessionText(record.projectId);
      const dir = cleanSessionText(record.openDirectory);
      if (projectFilter ? projectId !== projectFilter : directoryFilter && (projectId || normalizeDir(dir) !== directoryFilter)) continue;
      const archived = record.archived === true;
      if ((scope === 'main' && archived) || (scope === 'archived' && !archived)) continue;
      const title = cleanSessionText(record.title) || record.id;
      const titleMatched = title.toLowerCase().includes(queryLower);
      const matchCount = count.get(record.id, queryLower).matches;
      if (++scanned % 64 === 0) await yieldToLoop();
      if (!titleMatched && matchCount === 0) continue;
      const updatedAt = cleanSessionText(record.updatedAt) || (stamp.mtime ? new Date(stamp.mtime).toISOString() : '');
      results.push({
        sessionId: record.id, title, openDirectory: dir, projectId,
        sessionType: cleanSessionText(record.sessionType) || 'main', archived, todo: record.todo === true, updatedAt,
        messageCount: Number.isFinite(Number(record.messageCount)) ? Number(record.messageCount) : stamp.message_count,
        titleMatched, matchCount,
      });
    }
    results.sort((a, b) => {
      if (sort === 'relevance' && a.titleMatched !== b.titleMatched) return a.titleMatched ? -1 : 1;
      return String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(b.sessionId).localeCompare(String(a.sessionId));
    });
    response.indexed = indexed.size;
    response.total = results.length;
    response.results = results.slice(offset, offset + limit);
    for (const result of response.results) result.matches = result.matchCount ? readMatches(db, result.sessionId, queryLower) : [];
    return response;
  } finally {
    db.close();
  }
}

/** Serialize per index so a query never mixes rows from two rebuilds. */
export async function searchSessionsContent(agentId, query, openDirectory, options = {}) {
  const queryLower = String(query || '').trim().toLowerCase();
  if (!queryLower) return { query: '', results: [], total: 0, indexed: 0 };
  const file = getSearchIndexPath(agentId);
  const previous = searchQueues.get(file);
  const work = (previous ? previous.catch(() => {}) : Promise.resolve())
    .then(() => search(agentId, file, query, queryLower, openDirectory, options));
  searchQueues.set(file, work);
  try {
    return await work;
  } finally {
    if (searchQueues.get(file) === work) searchQueues.delete(file);
  }
}
