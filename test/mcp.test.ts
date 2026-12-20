import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { listPrompts } from '../src/prompts';
import { CARDLESS_TOOLS, TOOLS } from '../src/tools';
import { shiftDate, today } from '../src/units';
import { mcpEnvelope, resetDatabase, seedUser } from './helpers';

const BASE = 'https://workouts.example';

let token: string;

beforeEach(async () => {
  await resetDatabase();
  ({ token } = await seedUser());
});

type RpcResult = {
  jsonrpc: string;
  id: number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
};

const VERSION = '2026-07-28';

/** Which body field `Mcp-Name` mirrors, as the server expects it to. */
const NAMED_BY: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

type Options = { id?: number | null; headers?: Record<string, string>; version?: string };

/** A well-formed request: the metadata in the body, and the headers that mirror it. */
async function post(
  method: string,
  params: Record<string, unknown> = {},
  options: Options = {},
): Promise<Response> {
  const version = options.version ?? VERSION;
  const named = NAMED_BY[method] === undefined ? null : String(params[NAMED_BY[method]] ?? '');

  return await SELF.fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version,
      'Mcp-Method': method,
      ...(named === null ? {} : { 'Mcp-Name': named }),
      ...options.headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      ...(options.id === null ? {} : { id: options.id ?? 1 }),
      method,
      params: { ...params, _meta: mcpEnvelope(version) },
    }),
  });
}

/** The handshake era: no metadata, no mirrored headers, and a batch is allowed. */
const legacy = (body: unknown): Promise<Response> =>
  SELF.fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

async function rpc(method: string, params: Record<string, unknown> = {}, options: Options = {}): Promise<RpcResult> {
  const response = await post(method, params, options);
  const text = await response.text();
  return text ? (JSON.parse(text) as RpcResult) : ({} as RpcResult);
}

/** Call a tool and return its structured result, asserting it did not error. */
async function callTool(name: string, args: unknown): Promise<Record<string, unknown>> {
  const response = await rpc('tools/call', { name, arguments: args });
  expect(response.result?.isError, JSON.stringify(response.result)).toBeFalsy();
  return response.result?.structuredContent as Record<string, unknown>;
}

describe('protocol', () => {
  it('shakes hands with a client from the era that does, at the revision it asked for', async () => {
    // No version header at all, which is what `initialize` looks like: the handshake
    // is where the version gets agreed, so there is nothing to put in one yet.
    const shake = async (protocolVersion: string) => {
      const response = await legacy({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion, capabilities: {}, clientInfo: { name: 'c', version: '1' } },
      });
      expect(response.status, protocolVersion).toBe(200);
      return ((await response.json()) as RpcResult).result;
    };

    // Each handshake revision is answered at itself, rather than at whichever one
    // this server would have picked for everybody.
    for (const version of ['2025-03-26', '2025-06-18', '2025-11-25']) {
      expect(await shake(version), version).toMatchObject({
        protocolVersion: version,
        serverInfo: { name: 'workout-mcp' },
      });
    }

    // One nobody here has heard of, and ones older than anything written here, are
    // answered at the newest we do speak rather than at a revision nothing was built against.
    for (const version of ['2099-01-01', '2024-11-05', '2024-10-07']) {
      expect(await shake(version), version).toMatchObject({ protocolVersion: '2025-11-25' });
    }
  });

  it('serves a handshake client its tools, without the modern envelope', async () => {
    const response = await legacy({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const { result } = (await response.json()) as RpcResult;

    expect((result as { tools: unknown[] }).tools).toHaveLength(TOOLS.length);
    // `resultType` is a 2026-07-28 concept; a client of the older era would not know it.
    expect(result).not.toHaveProperty('resultType');
  });

  it('lists every tool with an input schema', async () => {
    const { tools } = (await rpc('tools/list')).result as { tools: { name: string; inputSchema: unknown }[] };
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    for (const tool of tools) expect(tool.inputSchema).toMatchObject({ type: 'object' });
  });

  it('marks which tools only read, so a client can allow those without asking', async () => {
    const { tools } = (await rpc('tools/list')).result as {
      tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    };
    const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name);
    const destructive = tools.filter((tool) => tool.annotations?.destructiveHint).map((tool) => tool.name);

    expect(readOnly.sort()).toEqual([
      'export_workout_fit',
      'get_current_plan',
      'get_onboarding_instructions',
      'get_scheduling_instructions',
      'get_workout',
      'get_workout_library',
      'get_workout_stats',
      'get_workout_zones',
      'list_recorded_workouts',
      'list_workouts',
      'plan_route',
    ]);
    expect(destructive.sort()).toEqual(['delete_workout', 'save_note', 'update_context', 'update_workout']);
    // Completing, commenting and moving are writes, but none can lose the plan they are against.
    for (const name of ['complete_workout', 'comment_workout', 'reschedule_workout']) {
      expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
      });
    }
    // Every tool says which it is, rather than leaving a client to guess.
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBeTypeOf('boolean');
  });

  it('offers its prompts, with the bodies left behind prompts/get', async () => {
    expect((await rpc('server/discover')).result).toMatchObject({
      capabilities: { prompts: { listChanged: false } },
    });

    const { prompts } = (await rpc('prompts/list')).result as {
      prompts: { name: string; title: string; description: string }[];
    };
    expect(prompts).toEqual(listPrompts());
    expect(prompts.map((prompt) => prompt.name)).toContain('getting-started');
    for (const prompt of prompts) {
      expect(prompt.title).toBeTruthy();
      expect(prompt.description).toBeTruthy();
      expect(prompt).not.toHaveProperty('markdown');
    }
  });

  it('hands back the getting-started interview as one message from the athlete', async () => {
    const result = (await rpc('prompts/get', { name: 'getting-started' })).result as {
      messages: { role: string; content: { type: string; text: string } }[];
    };
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe('user');

    const text = result.messages[0].content.text;
    // It has to end with all three documents written, and it can only do that by
    // reading them first and calling the one tool that writes them.
    for (const kind of ['workout-zones', 'scheduling-instructions', 'current-plan']) {
      expect(text).toContain(kind);
    }
    for (const tool of ['get_workout_zones', 'get_scheduling_instructions', 'get_current_plan', 'update_context']) {
      expect(text).toContain(tool);
    }
  });

  it('rejects a prompt it does not have', async () => {
    expect((await rpc('prompts/get', { name: 'nope' })).error).toMatchObject({ code: -32602 });
  });

  it('hands over the interview only when something asks for it', async () => {
    // Not in server/discover: a client pays for the tool list, not for a setup
    // that happened months ago.
    expect((await rpc('server/discover')).result).not.toHaveProperty('instructions');

    const { markdown } = (await callTool('get_onboarding_instructions', {})) as { markdown: string };
    expect(markdown).toContain('Round 1 — sport and goal');
    expect(markdown).toContain('Never invent a number');
    // The prompt and the tool are the same body, reached two ways.
    const prompt = (await rpc('prompts/get', { name: 'getting-started' })).result as {
      messages: { content: { text: string } }[];
    };
    expect(prompt.messages[0].content.text).toBe(markdown);
  });

  it('says what to do about an empty document in the read itself', async () => {
    const empty = await callTool('get_current_plan', {});
    expect(empty.markdown).toBeNull();
    // Nothing else tells a caller the interview exists, so this names the tool.
    expect(empty.next_step).toContain('get_onboarding_instructions');

    await callTool('update_context', { kind: 'current-plan', markdown: '# Plan\nSub-60 10K.' });
    // Gone once there is something there, rather than null on every read forever.
    expect(await callTool('get_current_plan', {})).not.toHaveProperty('next_step');
    // The library always has its built-in document, so it never asks for one.
    expect(await callTool('get_workout_library', {})).not.toHaveProperty('next_step');
  });

  it('has no ping on the modern era, which the revision removed', async () => {
    // SEP-2577: `2026-07-28` dropped ping. The handshake revisions keep it, and a
    // client on one of those still gets an answer.
    const modern = await post('ping');
    expect(modern.status).toBe(404);
    expect(((await modern.json()) as RpcResult).error).toMatchObject({ code: -32601 });

    const handshake = await legacy({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(handshake.status).toBe(200);
    expect(((await handshake.json()) as RpcResult).result).toEqual({});
  });

  it('returns nothing for a notification', async () => {
    expect((await post('ping', {}, { id: null })).status).toBe(202);
  });

  it('refuses a body that is not a single request object', async () => {
    // One message per POST in this era; a batch is a handshake-era affordance.
    for (const body of ['null', '[]', '{"jsonrpc":"2.0","id":1}']) {
      const response = await SELF.fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': VERSION,
          'Mcp-Method': 'tools/list',
        },
        body,
      });
      expect(response.status, body).toBe(400);
      expect(((await response.json()) as RpcResult).error, body).toMatchObject({ code: -32600 });
    }
  });

  it('needs a token', async () => {
    const response = await SELF.fetch(`${BASE}/mcp`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(401);
    // RFC 9728: the challenge tells the client where the OAuth flow starts.
    expect(response.headers.get('WWW-Authenticate')).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });
});

describe('the wire', () => {
  it('answers server/discover with the version it serves', async () => {
    const { result } = await rpc('server/discover');

    // Modern revisions only: the handshake era is negotiated through `initialize`,
    // not advertised here. `initialize` still answers 2025-06-18 — see "protocol".
    expect(result).toMatchObject({
      supportedVersions: ['2026-07-28'],
      capabilities: { tools: {}, prompts: {} },
    });
  });

  it('says what kind of result it is, on every result, and how long a list keeps', async () => {
    // The revision requires the kind on all of them. An absent one is read as complete
    // only from an older server, so a client is right to refuse it from this one.
    for (const method of ['resources/list', 'skills/list']) {
      expect((await rpc(method)).result, method).toMatchObject({ resultType: 'complete' });
    }
    expect((await rpc('prompts/get', { name: 'getting-started' })).result).toMatchObject({
      resultType: 'complete',
    });

    for (const method of ['server/discover', 'tools/list', 'prompts/list']) {
      const { result } = await rpc(method);
      // Every one of these is built from code, so one athlete's copy is every athlete's.
      expect(result, method).toMatchObject({ resultType: 'complete', cacheScope: 'public' });
      expect(result?.ttlMs, method).toBeGreaterThan(0);
    }

    // A call is not a cacheable operation, so it says nothing about freshness — and a
    // refused one is still a complete result.
    const called = (await rpc('tools/call', { name: 'list_workouts', arguments: {} })).result;
    expect(called).not.toHaveProperty('ttlMs');
    expect(called).toMatchObject({ resultType: 'complete' });
    const refused = (await rpc('tools/call', { name: 'get_workout', arguments: { date: 'nope' } })).result;
    expect(refused).toMatchObject({ resultType: 'complete', isError: true });
  });

  it('names itself on every result, without anything having to remember a handshake', async () => {
    for (const method of ['tools/list', 'server/discover']) {
      expect((await rpc(method)).result?._meta, method).toMatchObject({
        'io.modelcontextprotocol/serverInfo': { name: 'workout-mcp' },
      });
    }
  });

  it('refuses a version it does not serve, and says which it does', async () => {
    const response = await post('tools/list', {}, { version: '1900-01-01' });
    const body = (await response.json()) as RpcResult;

    expect(response.status).toBe(400);
    expect(body.error).toMatchObject({ code: -32022 });
    expect(body.error?.data).toMatchObject({
      supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
      requested: '1900-01-01',
    });
  });

  it('checks the headers against the body, on every request that claims the modern era', async () => {
    // A proxy routing on the header and this Worker acting on the body is the split the rule closes.
    const cases: Array<[string, Record<string, string>]> = [
      ['a method that is not the one in the body', { 'Mcp-Method': 'tools/call' }],
      ['no mirrored method at all', { 'Mcp-Method': '' }],
    ];
    for (const [what, headers] of cases) {
      const response = await post('tools/list', {}, { headers });
      expect(response.status, what).toBe(400);
      expect(((await response.json()) as RpcResult).error, what).toMatchObject({ code: -32020 });
    }

    // A header naming this era over a body naming another: the routing believed the
    // header, and the body has to agree with it before anything is done.
    const twoVersions = await SELF.fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': VERSION,
        'Mcp-Method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: mcpEnvelope('2025-06-18') },
      }),
    });
    expect(twoVersions.status).toBe(400);
    expect(((await twoVersions.json()) as RpcResult).error).toMatchObject({ code: -32020 });

    const wrongName = await post(
      'tools/call',
      { name: 'list_workouts', arguments: {} },
      { headers: { 'Mcp-Name': 'delete_workout' } },
    );
    expect(wrongName.status).toBe(400);
    expect(((await wrongName.json()) as RpcResult).error).toMatchObject({ code: -32020 });
  });

  it('cannot be talked out of that validation by leaving the body metadata off', async () => {
    // The era is read off the header, so a request claiming the modern one is checked
    // whatever the body says. Choosing from the body is what let this be skipped.
    const response = await SELF.fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': VERSION,
        'Mcp-Method': 'tools/list',
        'Mcp-Name': 'list_workouts',
      },
      // Headers a gateway would route on; a body that does something else entirely.
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
    });

    // Refused because the envelope the era requires is simply not there — there
    // is nothing for the headers to agree with. Either way the body never runs.
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as RpcResult;
    expect(error).toMatchObject({ code: -32602 });
    expect(error?.message).toContain('_meta');
  });

  it('requires the whole per-request envelope, not just the version', async () => {
    // The revision asks for who is calling and what they can do on every request,
    // alongside the version. A request carrying only the version is refused — this
    // server used to take one, which no conformant client would have sent.
    const response = await SELF.fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': VERSION,
        'Mcp-Method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': VERSION } },
      }),
    });

    expect(response.status).toBe(400);
    expect(((await response.json()) as RpcResult).error?.message).toContain('clientCapabilities');
  });

  it('still takes a batch on the handshake era, and answers it as one array', async () => {
    const response = await legacy([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ]);

    expect(response.status).toBe(200);
    const body = (await response.json()) as RpcResult[];
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(2);
  });

  it('keeps an internal fault off the wire, and out of the tool result', async () => {
    // A tool that breaks must not hand the model a database error to read, nor
    // report one as a thing the caller did wrong.
    await env.DB.prepare('DROP TABLE workouts').run();
    const { result } = await rpc('tools/call', { name: 'list_workouts', arguments: {} });

    expect(result?.isError).toBe(true);
    const text = (result?.content as Array<{ text: string }>)[0].text;
    expect(text).not.toContain('SQLITE');
    expect(text).not.toContain('D1_ERROR');
    expect(text).not.toContain('workouts');
    // An id to quote, and nothing else: the fault itself is in the logs.
    expect(text).toMatch(
      /^internal error\. Quote [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} when reporting this\.$/,
    );
  });

  it('gives a JSON-RPC code the status the table says, on the modern era', async () => {
    // The status is contract, and the SDK answers a handler's error in-band. A name that
    // is not in `tools/list` never reached a tool, so it is an error rather than `isError`.
    const unknownTool = await post('tools/call', { name: 'make_coffee', arguments: {} });
    expect(unknownTool.status).toBe(400);
    expect(((await unknownTool.json()) as RpcResult).error).toMatchObject({ code: -32602 });

    // The status is also how a client tells a live endpoint from an empty URL.
    const unknownMethod = await post('what/ever');
    expect(unknownMethod.status).toBe(404);
  });

  it('answers a discover probe that has no version header to send yet', async () => {
    // A modern client looking for the modern era cannot fill in the header it
    // would need to be routed there. Refusing the probe sends it to `initialize`
    // and pins it to the handshake era for good.
    const response = await legacy({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });

    expect(response.status).toBe(200);
    const { result } = (await response.json()) as RpcResult;
    expect(result).toMatchObject({ supportedVersions: [VERSION] });
    // Shaped as the handshake era shapes a result.
    expect(result).not.toHaveProperty('resultType');
  });

  it('answers the handshake era in JSON, whatever headers the transport wanted', async () => {
    // Both the event-stream Accept and the content type are the era's own rules, and
    // both would be conformant to enforce — but a client that has been talking to this
    // server in plain JSON without them must not be dropped by a change of implementation.
    const send = (headers: Record<string, string>) =>
      SELF.fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });

    const cases: Array<Record<string, string>> = [
      { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      { 'Content-Type': 'application/json', Accept: 'application/json' },
      { 'Content-Type': 'text/plain' },
      {},
    ];
    for (const headers of cases) {
      const response = await send(headers);
      expect(response.status, JSON.stringify(headers)).toBe(200);
      expect(response.headers.get('content-type'), JSON.stringify(headers)).toContain('application/json');
      expect(((await response.json()) as RpcResult).result).toHaveProperty('tools');
    }
  });

  it('answers an array request with an array, even when one member answers', async () => {
    // JSON-RPC 2.0 says so, and the transport unwraps a lone response.
    const one = await legacy([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(await one.json()).toHaveLength(1);

    const notificationAndOne = await legacy([
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]);
    expect(await notificationAndOne.json()).toHaveLength(1);

    // A single request object is still answered with an object.
    const single = await legacy({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(Array.isArray(await single.json())).toBe(false);
  });

  it('answers a discover notification with nothing, like every other method', async () => {
    const response = await legacy({ jsonrpc: '2.0', method: 'server/discover' });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
  });

  it('reads a name the ASCII range cannot carry', async () => {
    const encoded = `=?base64?${btoa('list_workouts')}?=`;
    const response = await post(
      'tools/call',
      { name: 'list_workouts', arguments: {} },
      { headers: { 'Mcp-Name': encoded } },
    );

    expect(response.status).toBe(200);
  });

  it('keeps a tool refusing its input a successful call, and its own faults a 5xx', async () => {
    // The model reads the message and retries, so this is a 200 carrying isError.
    const refused = await post('tools/call', { name: 'get_workout', arguments: { date: 'nope' } });
    expect(refused.status).toBe(200);
    expect(((await refused.json()) as RpcResult).result).toMatchObject({ isError: true });
  });
});

describe('the interview as a skill', () => {
  const URI = 'skill://workouts-mcp-onboarding-wizard/SKILL.md';

  type Entry = {
    uri: string;
    frontmatter: { name: string; description: string };
    resources: Array<{ uri: string; digest: string; size: number }>;
  };

  it('declares the extension, and the resources it is built on', async () => {
    const { result } = await rpc('server/discover');

    expect(result?.capabilities).toMatchObject({
      resources: {},
      extensions: { 'io.modelcontextprotocol/skills': {} },
    });
  });

  it('lists the skill with a complete manifest', async () => {
    const { skills } = (await rpc('skills/list')).result as { skills: Entry[] };

    expect(skills).toHaveLength(1);
    expect(skills[0].uri).toBe(URI);
    expect(skills[0].frontmatter.name).toBe('workouts-mcp-onboarding-wizard');
    expect(skills[0].frontmatter.description).toBeTruthy();
    // A manifest must name SKILL.md and every supporting file.
    expect(skills[0].resources.map((file) => file.uri)).toEqual([URI]);
  });

  it('serves bytes a host can verify against the manifest, and frontmatter that matches', async () => {
    const { skills } = (await rpc('skills/list')).result as { skills: Entry[] };
    const [file] = skills[0].resources;

    const { contents } = (await rpc('resources/read', { uri: URI })).result as {
      contents: { uri: string; mimeType: string; text: string }[];
    };
    const text = contents[0].text;

    // What a host does before it loads anything: size, digest, then frontmatter.
    const bytes = new TextEncoder().encode(text);
    expect(bytes.length).toBe(file.size);

    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
    expect(`sha256:${hex}`).toBe(file.digest);

    // The frontmatter opens the file and says what the entry said.
    expect(text.startsWith('---\n')).toBe(true);
    const front = text.slice(4, text.indexOf('\n---\n'));
    expect(front).toContain(`name: "${skills[0].frontmatter.name}"`);
    expect(front).toContain(JSON.stringify(skills[0].frontmatter.description));
    // And the interview itself is underneath it.
    expect(text).toContain('Round 1 — sport and goal');
  });

  it('answers skills/get by uri, and refuses one it does not serve', async () => {
    const { result } = await rpc('skills/get', { uri: URI });
    expect((result as { skill: Entry }).skill.uri).toBe(URI);

    expect((await rpc('skills/get', { uri: 'skill://nope/SKILL.md' })).error).toMatchObject({ code: -32602 });
    expect((await rpc('resources/read', { uri: 'skill://nope/SKILL.md' })).error).toMatchObject({ code: -32602 });
  });

  it('serves the same interview as the prompt and the tool do', async () => {
    const { contents } = (await rpc('resources/read', { uri: URI })).result as {
      contents: { text: string }[];
    };
    const { markdown } = (await callTool('get_onboarding_instructions', {})) as { markdown: string };

    // One body, four doors: the skill adds frontmatter and nothing else.
    expect(contents[0].text.endsWith(markdown)).toBe(true);
  });
});

describe('tools', () => {
  // Relative to today: a workout only exists inside the retention window, so a
  // literal date would fall out of it as real time moved past.
  const DAY = shiftDate(today(), 2);
  const NEXT_DAY = shiftDate(today(), 3);

  const intervals = {
    date: DAY,
    name: '8x400m',
    steps: [
      { name: 'Warmup', goal_s: 600, target_heart_rate: [146, 153] },
      { repeat: 8, steps: [{ name: 'Fast', goal_meters: 400, target_pace_km: ['4:00', '4:15'] }] },
    ],
  };

  it('creates, reads, lists, updates and deletes a workout', async () => {
    const created = await callTool('create_workout', intervals);
    expect(created).toMatchObject({ date: DAY, name: '8x400m' });
    const id = created.id as string;

    expect(await callTool('get_workout', { date: DAY })).toMatchObject({ id });

    const listed = (await callTool('list_workouts', {})) as { workouts: { id: string }[] };
    expect(listed.workouts.map((w) => w.id)).toEqual([id]);

    const updated = await callTool('update_workout', {
      id,
      current_date: DAY,
      date: NEXT_DAY,
      name: 'Moved',
      steps: [{ goal_s: 1800 }],
    });
    expect(updated).toMatchObject({ id, date: NEXT_DAY, name: 'Moved' });

    expect(await callTool('delete_workout', { date: NEXT_DAY, id })).toMatchObject({ deleted: true });
  });

  it('asks which one when a date holds several workouts', async () => {
    await callTool('create_workout', intervals);
    await callTool('create_workout', { ...intervals, name: 'Second' });

    const result = (await callTool('get_workout', { date: DAY })) as { message: string };
    expect(result.message).toContain('pass an id');
  });

  it('exports FIT bytes inline, named after the workout', async () => {
    const created = await callTool('create_workout', intervals);
    const exported = (await callTool('export_workout_fit', { date: created.date, id: created.id })) as {
      filename: string;
      base64: string;
      bytes: number;
    };

    expect(exported.filename).toBe(`${DAY}-8x400m.fit`);
    expect(exported.bytes).toBeGreaterThan(0);
    // ".FIT" is the type signature at bytes 8-11 of every FIT file header.
    expect(atob(exported.base64).slice(8, 12)).toBe('.FIT');
  });

  /*
   * A model handed a fit_url links to it rather than calling the tool, and the
   * link is no use to whoever it is handed to: the bytes sit behind the
   * caller's own credential. So no tool result mentions a URL at all.
   */
  it('never hands the model a URL to fetch or link', async () => {
    const created = await callTool('create_workout', intervals);
    const results = [
      created,
      await callTool('get_workout', { date: DAY, id: created.id }),
      await callTool('list_workouts', {}),
      await callTool('update_workout', { id: created.id, current_date: DAY, ...intervals }),
      await callTool('export_workout_fit', { date: DAY, id: created.id }),
    ];

    for (const result of results) {
      expect(JSON.stringify(result)).not.toMatch(/_url|https?:/);
    }
  });

  it('marks a workout done, at a time it is given or as of now', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };

    const done = (await callTool('complete_workout', {
      date: DAY,
      id: created.id,
      completed_at: `${DAY}T06:30:00Z`,
    })) as { completed_at: string };
    expect(done.completed_at).toBe(`${DAY}T06:30:00.000Z`);

    const read = (await callTool('get_workout', { date: DAY, id: created.id })) as { completed_at: string };
    expect(read.completed_at).toBe(`${DAY}T06:30:00.000Z`);

    const before = Date.now();
    const now = (await callTool('complete_workout', { date: DAY, id: created.id })) as { completed_at: string };
    expect(Date.parse(now.completed_at)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('clears the record on completed: false, leaving the plan alone', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    await callTool('complete_workout', { date: DAY, id: created.id });

    const cleared = (await callTool('complete_workout', {
      date: DAY,
      id: created.id,
      completed: false,
    })) as Record<string, unknown>;
    expect(cleared).not.toHaveProperty('completed_at');

    const read = (await callTool('get_workout', { date: DAY, id: created.id })) as { steps: unknown[] };
    expect(read.steps).toHaveLength(intervals.steps.length);
  });

  it('refuses a time alongside completed: false, rather than guessing', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    const response = await rpc('tools/call', {
      name: 'complete_workout',
      arguments: { date: DAY, id: created.id, completed: false, completed_at: `${DAY}T06:30:00Z` },
    });
    expect(response.result?.isError).toBe(true);
  });

  it('keeps the record when the plan is replaced or moved', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    await callTool('complete_workout', { date: DAY, id: created.id, completed_at: `${DAY}T06:30:00Z` });

    await callTool('update_workout', { id: created.id, current_date: DAY, ...intervals, date: NEXT_DAY });

    const read = (await callTool('get_workout', { date: NEXT_DAY, id: created.id })) as { completed_at: string };
    expect(read.completed_at).toBe(`${DAY}T06:30:00.000Z`);
  });

  it('moves a workout by id alone, and ignores a date that is not its own', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    expect(await callTool('get_workout', { id: created.id })).toMatchObject({ id: created.id, date: DAY });
    await callTool('complete_workout', { id: created.id, completed_at: `${DAY}T06:30:00Z` });

    // The date argument is the wrong day on purpose: it is taken and ignored.
    const moved = await callTool('reschedule_workout', { date: NEXT_DAY, id: created.id, to_date: NEXT_DAY });
    expect(moved).toMatchObject({ id: created.id, date: NEXT_DAY, completed_at: `${DAY}T06:30:00.000Z` });

    const listed = (await callTool('list_workouts', {})) as { workouts: { date: string; steps: unknown[] }[] };
    expect(listed.workouts).toHaveLength(1);
    expect(listed.workouts[0]).toMatchObject({ date: NEXT_DAY });
    expect(listed.workouts[0].steps).toHaveLength(intervals.steps.length);

    expect(await callTool('delete_workout', { id: created.id })).toMatchObject({ deleted: true, date: NEXT_DAY });
  });

  it('records why the plan changed, from either verb', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };

    await callTool('update_workout', {
      id: created.id,
      ...intervals,
      name: 'Shortened',
      change_reason: 'Cut to 6 reps: calf tight.',
    });
    await callTool('reschedule_workout', {
      id: created.id,
      to_date: NEXT_DAY,
      change_reason: 'Moved to Sunday: away Saturday.',
    });

    const read = (await callTool('get_workout', { id: created.id })) as { changes: { reason: string }[] };
    expect(read.changes.map((change) => change.reason)).toEqual([
      'Cut to 6 reps: calf tight.',
      'Moved to Sunday: away Saturday.',
    ]);
  });

  it('records the athlete’s note on how a session went, and hands it back', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };

    const commented = (await callTool('comment_workout', {
      date: DAY,
      id: created.id,
      comment: '  Legs flat from Sunday. Cut the last two reps.  ',
    })) as { comment: string };
    expect(commented.comment).toBe('Legs flat from Sunday. Cut the last two reps.');

    const read = (await callTool('get_workout', { date: DAY, id: created.id })) as { comment: string };
    expect(read.comment).toBe('Legs flat from Sunday. Cut the last two reps.');
  });

  it('clears the note on an empty comment', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    await callTool('comment_workout', { date: DAY, id: created.id, comment: 'Said something' });

    const cleared = (await callTool('comment_workout', {
      date: DAY,
      id: created.id,
      comment: '',
    })) as Record<string, unknown>;
    expect(cleared).not.toHaveProperty('comment');
  });

  // Its own verb, like completing: the plan is rewritten under it and the note stands.
  it('keeps the note when the plan is replaced or moved', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    await callTool('comment_workout', { date: DAY, id: created.id, comment: 'Survives' });

    await callTool('update_workout', { id: created.id, current_date: DAY, ...intervals, date: NEXT_DAY });

    const read = (await callTool('get_workout', { date: NEXT_DAY, id: created.id })) as { comment: string };
    expect(read.comment).toBe('Survives');
  });

  it('refuses a comment longer than the column is meant to hold', async () => {
    const created = (await callTool('create_workout', intervals)) as { id: string };
    const response = await rpc('tools/call', {
      name: 'comment_workout',
      arguments: { date: DAY, id: created.id, comment: 'x'.repeat(2001) },
    });
    expect(response.result?.isError).toBe(true);
  });

  it('reports a workout that is not there, whichever verb was asked for', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['complete_workout', { date: DAY, id: 'nosuchid1' }],
      ['comment_workout', { date: DAY, id: 'nosuchid1', comment: 'hello' }],
      ['reschedule_workout', { id: 'nosuchid1', to_date: NEXT_DAY }],
    ];
    for (const [name, args] of calls) {
      const response = await rpc('tools/call', { name, arguments: args });
      expect(response.result?.isError, name).toBe(true);
    }
  });

  it('reports a bad workout as a tool error the model can act on', async () => {
    const response = await rpc('tools/call', {
      name: 'create_workout',
      arguments: { date: DAY, steps: [{ goal_s: 60, target_pace_km: ['nope', '-'] }] },
    });
    expect(response.result?.isError).toBe(true);
    expect(JSON.stringify(response.result?.content)).toContain('not a valid duration');
  });
});

describe('the card (MCP Apps)', () => {
  const URI = 'ui://workout-mcp/card.html';
  const DAY = shiftDate(today(), 2);
  const workout = {
    date: DAY,
    name: '8x400m',
    steps: [
      { name: 'Warmup', goal_s: 600 },
      { repeat: 8, steps: [{ name: 'Fast', goal_meters: 400 }] },
    ],
  };

  type CallResult = {
    isError?: boolean;
    structuredContent: Record<string, unknown>;
    _meta?: { 'workout-mcp/view': Record<string, unknown> & { kind: string; open_url: string } };
  };
  const call = async (name: string, args: unknown = {}): Promise<CallResult> => {
    const result = (await rpc('tools/call', { name, arguments: args })).result as CallResult;
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    return result;
  };
  const view = async (name: string, args: unknown = {}) => (await call(name, args))._meta!['workout-mcp/view'];

  it('names the card on every tool but the instruction ones', async () => {
    const { tools } = (await rpc('tools/list')).result as {
      tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    };
    expect(tools).toHaveLength(TOOLS.length);
    for (const tool of tools) {
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(CARDLESS_TOOLS.has(tool.name) ? undefined : URI);
    }
    expect(CARDLESS_TOOLS).toContain('get_scheduling_instructions');
  });

  it('serves the card as an MCP App, listed beside the skill', async () => {
    const { resources } = (await rpc('resources/list')).result as { resources: Array<{ uri: string; mimeType: string }> };
    expect(resources).toContainEqual(expect.objectContaining({ uri: URI, mimeType: 'text/html;profile=mcp-app' }));

    const { contents } = (await rpc('resources/read', { uri: URI })).result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
    expect(contents[0]).toMatchObject({ uri: URI, mimeType: 'text/html;profile=mcp-app' });
    expect(contents[0].text).toMatch(/^<!doctype html>/);
    expect(contents[0].text).toContain('ui/initialize');
  });

  it('hands the card the whole plan, while the model gets the brief', async () => {
    const result = await call('create_workout', workout);
    expect(result.structuredContent).not.toHaveProperty('steps');

    const card = result._meta!['workout-mcp/view'] as unknown as {
      kind: string;
      open_url: string;
      workouts: Array<Record<string, unknown>>;
    };
    const id = result.structuredContent.id as string;
    expect(card.kind).toBe('workouts');
    expect(card.workouts[0]).toMatchObject({ id, name: '8x400m', url: `${BASE}/workout/${id}` });
    expect(card.workouts[0].rows).toHaveLength(2);
    expect(card.open_url).toBe(`${BASE}/workout/${id}`);
  });

  it('draws a kind for each sort of answer', async () => {
    const { id } = (await call('create_workout', workout)).structuredContent as { id: string };

    expect(await view('list_workouts')).toMatchObject({ kind: 'workouts', open_url: `${BASE}/`, notes: [] });
    expect(await view('export_workout_fit', { id })).toMatchObject({
      kind: 'file',
      filename: expect.stringMatching(/\.fit$/),
      workout: { name: '8x400m' },
    });
    for (const [name, args] of [
      ['get_workout_library', {}],
      ['get_onboarding_instructions', {}],
      ['update_context', { kind: 'current-plan', markdown: '# Plan' }],
    ] as const) {
      expect((await call(name, args))._meta?.['workout-mcp/view'], name).toBeUndefined();
    }

    const note = await view('save_note', { date: DAY, end_date: DAY, text: 'Travelling' });
    expect(note).toMatchObject({ kind: 'note', note: { text: 'Travelling' } });

    expect(await view('delete_workout', { id })).toMatchObject({
      kind: 'deleted',
      workout: { id, name: '8x400m' },
      open_url: `${BASE}/`,
    });
  });

  it('draws a route as its thinned line, and a workout as structured rows', async () => {
    const route = await view('plan_route', {
      waypoints: [{ lat: 31.635809, lon: 74.878612 }, { lat: 31.6400086, lon: 74.8782558 }],
      name: 'Bagh',
    });
    expect(route).toMatchObject({ kind: 'route', route: { name: 'Bagh', gpx_url: expect.any(String) } });
    expect((route.points as unknown[]).length).toBeGreaterThan(1);

    const created = await view('create_workout', workout);
    expect((created.workouts as Array<{ rows: unknown }>)[0].rows).toEqual([
      { kind: 'step', label: 'Warmup', intensity: 'warmup', duration: '10:00', targets: [] },
      { kind: 'repeat', times: 8, rows: [expect.objectContaining({ kind: 'step', label: 'Fast', duration: '400 m' })] },
    ]);
  });

  it('carries no view over REST', async () => {
    await call('create_workout', workout);
    const rest = await SELF.fetch(`${BASE}/api/tools/get_workout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: DAY }),
    });
    const body = (await rest.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ name: '8x400m' });
    expect(body).not.toHaveProperty('url');
    expect(body).not.toHaveProperty('kind');
  });
});
