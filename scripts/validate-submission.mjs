#!/usr/bin/env node

import { execFileSync } from 'node:child_process';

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
  diff = git('diff', '--no-ext-diff', '--unified=0', baseRef, '--', 'README.md');
  currentReadme = git('show', 'HEAD:README.md');
} catch {
  console.error(`Cannot read ${baseRef}:README.md. Fetch the base branch or pass its local ref.`);
  process.exit(2);
}

const baseEndpointCounts = countEntryEndpoints(baseReadme);
const currentEndpointCounts = countEntryEndpoints(currentReadme);
const addedLines = diff.split('\n')
  .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
  .map((line) => line.slice(1));

const entryHead = /^-\s*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\s+`(https?:\/\/[^`\s]+)`\s*$/;
const entryHeadCandidate = /^-\s*\[[^\]]+\]\(/;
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
  const head = line.match(entryHead);
  if (head) {
    const index = currentLines.indexOf(line);
    const badge = index >= 0 ? currentLines[index + 1]?.match(badgeLine) : null;
    const marker = index >= 0 ? currentLines[index + 2]?.match(markerLine) : null;
    entries.push({
      name: head[1],
      endpoint: head[3],
      badge: badge?.[1] ?? null,
      markers: marker?.[1].trim() ?? null,
      description: marker?.[2].trim() ?? null,
    });
  }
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
        const text = await response.text();
        const payload = text.includes('data:')
          ? text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('')
          : text;
        let initialized = false;
        try { initialized = Boolean(JSON.parse(payload).result); } catch { /* Non-JSON response. */ }
        if (!initialized) fail(`${entry.name}: endpoint did not complete initialize (HTTP ${response.status})`);
        detectedMarker = '🔓';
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
  return endpoint.replace(/\/+$/, '').toLowerCase();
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
