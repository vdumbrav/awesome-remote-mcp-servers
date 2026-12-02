import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const validator = fileURLToPath(new URL('../scripts/validate-submission.mjs', import.meta.url));

function makeRepo(t, readme = '# Fixture list\n') {
  const directory = mkdtempSync(join(tmpdir(), 'mcp-submission-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(directory, 'init', '-b', 'main');
  git(directory, 'config', 'user.name', 'Fixture');
  git(directory, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(directory, 'README.md'), readme);
  git(directory, 'add', 'README.md');
  git(directory, 'commit', '-m', 'base');
  return directory;
}

function updateReadme(directory, readme) {
  writeFileSync(join(directory, 'README.md'), readme);
  git(directory, 'add', 'README.md');
  git(directory, 'commit', '-m', 'submission');
}

function editReadmeWithoutCommit(directory, readme) {
  writeFileSync(join(directory, 'README.md'), readme);
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function runValidator(cwd, ...args) {
  return spawnSync(process.execPath, [validator, ...args], { cwd, encoding: 'utf8' });
}

function entry(name, endpoint = 'https://mcp.example.test/mcp') {
  return [
    `- [${name}](https://homepage.example.test) \`${endpoint}\``,
    '  [![Fixture MCP connector](https://glama.ai/mcp/connectors/example/fixture/badges/score.svg)](https://glama.ai/mcp/connectors/example/fixture)',
    '  🔐 - Provides fixture tools.',
  ].join('\n');
}

test('rejects a new entry-like header with malformed endpoint formatting', (t) => {
  const directory = makeRepo(t);
  updateReadme(directory, [
    '# Fixture list',
    '- [Broken](https://homepage.example.test) https://mcp.example.test/mcp',
    '  [![Fixture MCP connector](https://glama.ai/mcp/connectors/example/fixture/badges/score.svg)](https://glama.ai/mcp/connectors/example/fixture)',
    '  🔐 - Provides fixture tools.',
    '',
  ].join('\n'));

  const result = runValidator(directory, 'HEAD^');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /malformed entry header/);
});

test('rejects malformed entries when Git color.ui is always', (t) => {
  const directory = makeRepo(t);
  git(directory, 'config', 'color.ui', 'always');
  updateReadme(directory, [
    '# Fixture list',
    '- [Broken](https://homepage.example.test) https://mcp.example.test/mcp',
    '',
  ].join('\n'));

  const result = runValidator(directory, 'HEAD^');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /malformed entry header/);
});

test('rejects an entry with an invalid homepage URL', (t) => {
  const directory = makeRepo(t);
  updateReadme(directory, [
    '# Fixture list',
    '- [Broken](homepage.example.test) `https://mcp.example.test/mcp`',
    '  [![Fixture MCP connector](https://glama.ai/mcp/connectors/example/fixture/badges/score.svg)](https://glama.ai/mcp/connectors/example/fixture)',
    '  🔐 - Provides fixture tools.',
    '',
  ].join('\n'));

  const result = runValidator(directory, 'HEAD^');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /malformed entry header/);
});

test('rejects an entry with an empty homepage URL', (t) => {
  const directory = makeRepo(t);
  updateReadme(directory, [
    '# Fixture list',
    '- [Broken]() `https://mcp.example.test/mcp`',
    '  [![Fixture MCP connector](https://glama.ai/mcp/connectors/example/fixture/badges/score.svg)](https://glama.ai/mcp/connectors/example/fixture)',
    '  🔐 - Provides fixture tools.',
    '',
  ].join('\n'));

  const result = runValidator(directory, 'HEAD^');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /malformed entry header/);
});

test('allows renaming an existing entry without treating its endpoint as a duplicate', (t) => {
  const directory = makeRepo(t, `# Fixture list\n${entry('Alpha')}\n`);
  updateReadme(directory, `# Fixture list\n${entry('Alpha renamed')}\n`);

  const result = runValidator(directory, 'HEAD^');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0 new entries/);
});

test('validates uncommitted entry additions against the same working-tree snapshot', (t) => {
  const directory = makeRepo(t);
  editReadmeWithoutCommit(directory, '# Fixture list\n- [Uncommitted](https://homepage.example.test) `https://mcp.example.test/mcp`\n');

  const result = runValidator(directory, 'HEAD');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /add a Glama connector badge/);
});

test('rejects an uncommitted duplicate endpoint', (t) => {
  const endpoint = 'https://mcp.example.test/mcp';
  const directory = makeRepo(t, `# Fixture list\n${entry('Alpha', endpoint)}\n`);
  editReadmeWithoutCommit(directory, `# Fixture list\n${entry('Alpha', endpoint)}\n${entry('Alpha copy', endpoint)}\n`);

  const result = runValidator(directory, 'HEAD');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /endpoint already exists/);
});

test('validates marker-only edits and permits ordinary documentation links', (t) => {
  const directory = makeRepo(t, `# Fixture list\n${entry('Alpha')}\n`);
  editReadmeWithoutCommit(directory, `# Fixture list\n${entry('Alpha').replace('🔐 - Provides fixture tools.', 'nonsense')}\n\n## Resources\n\n- [Protocol docs](https://modelcontextprotocol.io/)\n`);

  const result = runValidator(directory, 'HEAD');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /add an auth marker and one-sentence description/);
  assert.doesNotMatch(result.stderr, /malformed entry header/);
});

test('rejects adding a second occurrence of an existing endpoint', (t) => {
  const endpoint = 'https://mcp.example.test/mcp';
  const directory = makeRepo(t, `# Fixture list\n${entry('Alpha', endpoint)}\n`);
  updateReadme(directory, `# Fixture list\n${entry('Alpha', endpoint)}\n${entry('Alpha copy', endpoint)}\n`);

  const result = runValidator(directory, 'HEAD^');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /endpoint already exists/);
});

test('rejects duplicate endpoints among entries added by one change', (t) => {
  const endpoint = 'https://mcp.example.test/mcp';
  const directory = makeRepo(t);
  updateReadme(directory, `# Fixture list\n${entry('Alpha', endpoint)}\n${entry('Alpha copy', endpoint)}\n`);

  const result = runValidator(directory, 'HEAD^');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /endpoint already exists/);
});

test('keeps SSE notifications separate from the initialize response', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([
      'event: message',
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}',
      '',
      '',
    ].join('\n'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const directory = makeRepo(t);
  updateReadme(directory, `# Fixture list\n${entry('SSE fixture', `http://127.0.0.1:${port}/mcp`).replace('🔐 -', '🔓 -')}\n`);
  writeFileSync(join(directory, 'fetch-stub.mjs'), `
    const fetchImpl = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      if (new URL(input).hostname === 'glama.ai') return new Response('ok', { status: 200 });
      return fetchImpl(input, options);
    };
  `);

  const result = await runValidatorAsync(directory, '--import', './fetch-stub.mjs', validator, 'HEAD^', '--probe');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 new entry/);
});

test('does not parse JSON response text as SSE framing', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { instructions: 'analyze data: tables' },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const directory = makeRepo(t);
  updateReadme(directory, `# Fixture list\n${entry('JSON fixture', `http://127.0.0.1:${port}/mcp`).replace('🔐 -', '🔓 -')}\n`);
  writeFileSync(join(directory, 'fetch-stub.mjs'), `
    const fetchImpl = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      if (new URL(input).hostname === 'glama.ai') return new Response('ok', { status: 200 });
      return fetchImpl(input, options);
    };
  `);

  const result = await runValidatorAsync(directory, '--import', './fetch-stub.mjs', validator, 'HEAD^', '--probe');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 new entry/);
});

test('rejects successful-looking initialize JSON from an HTTP 500 response', async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(500, { 'Content-Type': 'application/json' });
    response.end('{"jsonrpc":"2.0","id":1,"result":{}}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const directory = makeRepo(t);
  updateReadme(directory, `# Fixture list\n${entry('Failing fixture', `http://127.0.0.1:${port}/mcp`).replace('🔐 -', '🔓 -')}\n`);
  writeFileSync(join(directory, 'fetch-stub.mjs'), `
    const fetchImpl = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      if (new URL(input).hostname === 'glama.ai') return new Response('ok', { status: 200 });
      return fetchImpl(input, options);
    };
  `);

  const result = await runValidatorAsync(directory, '--import', './fetch-stub.mjs', validator, 'HEAD^', '--probe');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HTTP 500/);
});

for (const status of [401, 403]) {
  test(`accepts HTTP ${status} auth evidence from headers without reading a truncated body`, async (t) => {
    const server = createServer((_request, response) => {
      response.writeHead(status, {
      'WWW-Authenticate': 'Bearer realm="fixture", resource_metadata="/.well-known/oauth-protected-resource"',
      'Content-Length': '100',
      });
      response.flushHeaders();
      response.write('partial');
      setTimeout(() => response.destroy(), 30);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());

    const { port } = server.address();
    const directory = makeRepo(t);
    updateReadme(directory, `# Fixture list\n${entry('Protected fixture', `http://127.0.0.1:${port}/mcp`)}\n`);
    writeFileSync(join(directory, 'fetch-stub.mjs'), `
    const fetchImpl = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      if (new URL(input).hostname === 'glama.ai') return new Response('ok', { status: 200 });
      const response = await fetchImpl(input, options);
      if (response.status === 401 || response.status === 403) {
        Object.defineProperty(response, 'text', { value: async () => { throw new Error('auth body must not be read'); } });
      }
      return response;
    };
  `);

    const result = await runValidatorAsync(directory, '--import', './fetch-stub.mjs', validator, 'HEAD^', '--probe');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 new entry/);
  });
}

function runValidatorAsync(cwd, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
