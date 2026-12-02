#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const probeEndpoints = args.includes('--probe');
const baseRef = args.find((arg) => arg !== '--probe') ?? 'origin/main';

function git(...gitArgs) {
  return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function fail(message) {
  console.error(`Submission validation failed: ${message}`);
  process.exitCode = 1;
}

let baseReadme;
let diff;
let currentReadme;
try {
  baseReadme = git('show', `${baseRef}:README.md`);
  diff = git('diff', '--no-color', '--no-ext-diff', '--unified=0', baseRef, '--', 'README.md');
  currentReadme = readFileSync('README.md', 'utf8');
} catch {
  console.error(`Cannot read ${baseRef}:README.md. Fetch the base branch or pass its local ref.`);
  process.exit(2);
}

const baseEndpointCounts = countEntryEndpoints(baseReadme);
const currentEndpointCounts = countEntryEndpoints(currentReadme);
const { addedLines, changedLineNumbers, deletedLineAnchors } = parseDiffChanges(diff);

const entryHead = /^-\s*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\s+`(https?:\/\/[^`\s]+)`\s*$/;
const entryHeadCandidate = /^-\s*\[[^\]]+\]\([^)]*\)\s+(?:`|https?:\/\/)/;
const badgeLine = /^\s+\[!\[[^\]]*\]\(https:\/\/glama\.ai\/mcp\/connectors\/([^/\s]+\/[^/\s]+)\/badges\/score\.svg\)\]\((https?:\/\/[^)\s]+)\)\s*$/;
const markerLine = /^\s+([🔓🔑🔐][\s\S]*?)\s+-\s+(\S.*)$/u;
const entries = [];
const currentLines = currentReadme.split(/\r?\n/);

for (const line of addedLines) {
  if (entryHeadCandidate.test(line) && !entryHead.test(line)) {
    fail(`malformed entry header (expected "- [Name](homepage) \`https://endpoint\`"): ${line.trim()}`);
    entries.push(null);
    continue;
  }
}

for (let index = 0; index < currentLines.length; index += 1) {
  const head = currentLines[index].match(entryHead);
  if (!head) continue;
  const headerLine = index + 1;
  const blockChanged = [headerLine, headerLine + 1, headerLine + 2].some((lineNumber) => changedLineNumbers.has(lineNumber))
    || [...deletedLineAnchors].some((anchor) => anchor >= headerLine && anchor <= headerLine + 2);
  if (!blockChanged) continue;
  const badge = currentLines[index + 1]?.match(badgeLine);
  const marker = currentLines[index + 2]?.match(markerLine);
  entries.push({
    name: head[1],
    endpoint: head[3],
    badge: badge?.[1] ?? null,
    markers: marker?.[1].trim() ?? null,
    description: marker?.[2].trim() ?? null,
  });
}

const changedEntries = entries.filter(Boolean);
const fresh = changedEntries.filter((entry) => !baseEndpointCounts.has(normalizeEndpoint(entry.endpoint)));
for (const entry of changedEntries) {
  const endpoint = normalizeEndpoint(entry.endpoint);
  const previousCount = baseEndpointCounts.get(endpoint) ?? 0;
  const currentCount = currentEndpointCounts.get(endpoint) ?? 0;
  if (currentCount > previousCount && currentCount > 1) {
    fail(`${entry.name}: endpoint already exists (${entry.endpoint})`);
  }
}

for (const entry of changedEntries) {
  if (!entry.badge) fail(`${entry.name}: add a Glama connector badge on the second line`);
  if (!entry.markers || !entry.description) {
    fail(`${entry.name}: add an auth marker and one-sentence description on the third line`);
    continue;
  }
  if (!['🔓', '🔑', '🔐'].some((marker) => entry.markers.includes(marker))) {
    fail(`${entry.name}: use 🔓, 🔑, or 🔐 as the auth marker`);
  }
  if ([...entry.markers].some((character) => /\p{Extended_Pictographic}/u.test(character)
    && !['🔓', '🔑', '🔐'].some((marker) => marker.includes(character)))) {
    fail(`${entry.name}: remove unrecognized emoji from the auth marker`);
  }
  if (!entry.description.endsWith('.')) fail(`${entry.name}: description must end with a period`);
}

if (probeEndpoints && process.exitCode === undefined) {
  const initBody = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'awesome-remote-mcp-servers-check', version: '1.0.0' } },
  });
  for (const entry of fresh) {
    try {
      const response = await fetch(entry.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-06-18',
          'User-Agent': 'awesome-remote-mcp-servers-check/1.0',
        },
        body: initBody,
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      });
      const authenticated = response.status === 401 || response.status === 403;
      let detectedMarker;
      if (authenticated) {
        detectedMarker = /resource_metadata|Bearer/i.test(response.headers.get('www-authenticate') ?? '') ? '🔐' : '🔑';
      } else {
        if ([400, 404, 405, 501].includes(response.status)) {
          await response.body?.cancel().catch(() => {});
          const legacy = await probeLegacySse(entry.endpoint, initBody);
          if (legacy.authenticated) {
            detectedMarker = legacy.authMarker;
          } else if (!legacy.initialized) {
            fail(`${entry.name}: endpoint did not complete initialize (HTTP ${response.status})`);
            continue;
          } else {
            detectedMarker = '🔓';
          }
        } else if (!response.ok) {
          fail(`${entry.name}: endpoint returned HTTP ${response.status}`);
          continue;
        } else {
          const initialized = await hasInitializeResponse(response);
          if (!initialized) fail(`${entry.name}: endpoint did not complete initialize (HTTP ${response.status})`);
          detectedMarker = '🔓';
        }
      }
      if (entry.markers && !entry.markers.includes(detectedMarker)) {
        fail(`${entry.name}: endpoint indicates ${detectedMarker} authentication, but README says ${entry.markers}`);
      }
      if (entry.badge) {
        const badgeResponse = await fetch(`https://glama.ai/mcp/connectors/${entry.badge}`, {
          signal: AbortSignal.timeout(20000),
          headers: { 'User-Agent': 'awesome-remote-mcp-servers-check/1.0' },
        });
        if (!badgeResponse.ok) fail(`${entry.name}: Glama connector ${entry.badge} returned HTTP ${badgeResponse.status}`);
      }
    } catch (error) {
      fail(`${entry.name}: endpoint or badge probe failed (${String(error.message ?? error).slice(0, 120)})`);
    }
  }
}

if (process.exitCode) process.exit();
console.log(`Submission validation passed (${fresh.length} new entr${fresh.length === 1 ? 'y' : 'ies'}).`);

function normalizeEndpoint(endpoint) {
  const parsed = new URL(endpoint);
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
}

function countEntryEndpoints(readme) {
  const counts = new Map();
  const entryPattern = /^-\s*\[[^\]]+\]\(https?:\/\/[^)\s]+\)\s+`(https?:\/\/[^`\s]+)`\s*$/gm;
  for (const match of readme.matchAll(entryPattern)) {
    const endpoint = normalizeEndpoint(match[1]);
    counts.set(endpoint, (counts.get(endpoint) ?? 0) + 1);
  }
  return counts;
}

function parseDiffChanges(diff) {
  const addedLines = [];
  const changedLineNumbers = new Set();
  const deletedLineAnchors = new Set();
  let newLineNumber = null;
  for (const line of diff.split('\n')) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLineNumber = Number(hunk[1]);
      continue;
    }
    if (newLineNumber === null || line.startsWith('\\')) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedLines.push(line.slice(1));
      changedLineNumbers.add(newLineNumber);
      newLineNumber += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletedLineAnchors.add(newLineNumber);
    } else if (line.startsWith(' ')) {
      newLineNumber += 1;
    }
  }
  return { addedLines, changedLineNumbers, deletedLineAnchors };
}

function isInitializeResponse(message) {
  return Boolean(message)
    && message.jsonrpc === '2.0'
    && message.id === 1
    && message.result !== null
    && typeof message.result === 'object';
}

async function hasInitializeResponse(response) {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'text/event-stream') {
    try { return isInitializeResponse(await response.json()); } catch { return false; }
  }

  for await (const event of readSseEvents(response)) {
    if (event.event === 'message' && isInitializeResponse(parseJson(event.data))) return true;
  }
  return false;
}

async function probeLegacySse(endpoint, initBody) {
  const response = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      'User-Agent': 'awesome-remote-mcp-servers-check/1.0',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  const authMarker = authenticationMarker(response);
  if (authMarker) return { authenticated: true, authMarker, initialized: false };
  if (!response.ok) throw new Error(`legacy SSE GET returned HTTP ${response.status}`);
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'text/event-stream') throw new Error('legacy SSE GET did not return text/event-stream');

  const events = readSseEvents(response)[Symbol.asyncIterator]();
  try {
    let messageEndpoint;
    while (!messageEndpoint) {
      const { value, done } = await events.next();
      if (done) return { authenticated: false, initialized: false };
      if (value.event === 'endpoint' && value.data.trim()) messageEndpoint = new URL(value.data.trim(), endpoint).href;
    }

    const messageResponse = await fetch(messageEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
        'User-Agent': 'awesome-remote-mcp-servers-check/1.0',
      },
      body: initBody,
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const messageAuthMarker = authenticationMarker(messageResponse);
    if (messageAuthMarker) return { authenticated: true, authMarker: messageAuthMarker, initialized: false };
    if (!messageResponse.ok) throw new Error(`legacy SSE message POST returned HTTP ${messageResponse.status}`);
    await messageResponse.body?.cancel().catch(() => {});

    while (true) {
      const { value, done } = await events.next();
      if (done) return { authenticated: false, initialized: false };
      if (value.event === 'message' && isInitializeResponse(parseJson(value.data))) {
        return { authenticated: false, initialized: true };
      }
    }
  } finally {
    await events.return?.();
  }
}

function authenticationMarker(response) {
  if (response.status !== 401 && response.status !== 403) return null;
  return /resource_metadata|Bearer/i.test(response.headers.get('www-authenticate') ?? '') ? '🔐' : '🔑';
}

async function* readSseEvents(response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];
  const consumeLine = (line) => {
    if (line === '') {
      const event = dataLines.length ? { event: eventName, data: dataLines.join('\n') } : null;
      eventName = 'message';
      dataLines = [];
      return event;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') eventName = value;
    if (field === 'data') dataLines.push(value);
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        const event = consumeLine(line);
        if (event) yield event;
      }
      if (done) {
        if (buffer) {
          const event = consumeLine(buffer.replace(/\r$/, ''));
          if (event) yield event;
        }
        const event = consumeLine('');
        if (event) yield event;
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
