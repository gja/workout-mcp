# Connecting an MCP client

The server speaks Streamable HTTP at revision **`2026-07-28`** and the handshake
revisions before it. It is stateless — one JSON-RPC request per POST, no sessions, no SSE
— which is what the modern revision assumes and what keeps this inside the free plan. A
notification gets a bare 202.

The wire is the official SDK's: `createMcpHandler` from
[`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol) routes both eras
off one factory, validates the envelope and mirrored headers, and stamps `resultType`,
`serverInfo` and the cache hints. `src/mcp.ts` is this server's surface and the two places
that surface does not fit. It was hand-rolled until three conformance bugs had been found by
clients rather than by tests. Cloudflare's `agents` package wraps the same function and is
not used: 192 further packages and a `nodejs_compat` flag for things this server does not
need.

## With OAuth

Point a browser-capable client at `https://<your-worker>/mcp` and it discovers the rest.
[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)
owns everything except the consent page:

| Endpoint | Owned by | Purpose |
| --- | --- | --- |
| `/.well-known/oauth-protected-resource/mcp` | the library | RFC 9728 |
| `/.well-known/oauth-authorization-server` | the library | RFC 8414 |
| `POST /oauth/register` | the library | RFC 7591 dynamic client registration |
| `POST /oauth/token` | the library | Code exchange, refresh, revocation |
| `GET /oauth/authorize` | us | The consent page |

The library validates the bearer token on `/mcp` before our code runs. Grants live in
`OAUTH_KV`. `resourceMetadata` is deliberately unconfigured, so the provider derives the
resource and issuer from the request and the same build works on localhost and on your
domain.

On the consent page a bad `client_id` or `redirect_uri` is reported rather than redirected
to, and approving posts the same query string back for the provider to re-validate. The
same bundle is also served as static `/authorize.html`, where nothing has been validated;
reached that way it refuses to follow a `redirect_uri` at all.

## With a static token

Mint one on the dashboard under *API tokens*. These are not OAuth tokens, so the Worker
registers a `resolveExternalToken` callback that resolves a `wk_` token to the same
identity, and both kinds arrive at the handler identically:

```json
{
  "mcpServers": {
    "workouts": {
      "type": "http",
      "url": "https://<your-worker>/mcp",
      "headers": { "Authorization": "Bearer wk_..." }
    }
  }
}
```

## Tools

`list_workouts`, `get_workout`, `create_workout`, `update_workout`, `reschedule_workout`,
`delete_workout`, `complete_workout`, `comment_workout`, `save_note`, `export_workout_fit`, `get_workout_stats`,
`get_workout_library`, `get_current_plan`, `get_scheduling_instructions`,
`get_workout_zones`, `get_onboarding_instructions`, `update_context`,
`list_recorded_workouts`, `plan_route`.

A workout is named by its `id` alone: where a tool takes a `date` beside one it is
optional and ignored, kept because callers hold it. `get_workout` is the exception — a
date with no id reads the day, and answers with the workouts on it when there is more
than one.

`update_workout` and `reschedule_workout` take an optional `change_reason`: one sentence
on why, kept as history on the workout. See
[workouts.md](workouts.md#saying-why-it-changed).

Each is also `POST /api/tools/<name>` with the same arguments. The schemas live in
`src/tools.ts` and are the contract an assistant reads before writing a workout, which is
why they carry worked examples. For what the fields mean, see [workouts.md](workouts.md).

**Descriptions are kept to about 50 words each**, because this list is sent in full on
every `tools/list` — context paid for before anything is called. What earns a sentence is
what a caller cannot get from the name and the schema: a non-obvious order of calls, a
unit or sentinel that would be misread, a limit that will be hit, a constraint that
protects the athlete.

`get_workout_stats` is the cheap way to read real training ([stats.md](stats.md));
`list_recorded_workouts` is the drill-down, and the only way to reach a session never
planned here ([recordings.md](recordings.md)). The four context readers and
`update_context` are described in [context.md](context.md), and `plan_route`, the one tool
that touches no athlete data, in [routes.md](routes.md).

**A tool returns a URL only when the URL works for whoever ends up holding it.**
`export_workout_fit` returns the file base64-encoded with the name to save it under, because
an assistant handed a download link passes the link on and the bytes sit behind the caller's
own credential. `list_recorded_workouts` and `plan_route` are the exceptions, precisely
because their links are signed rather than guarded — and neither a month of recordings nor
a route's hundreds of coordinates is something to put through the model.

**Annotations.** `readOnlyHint` on the eleven readers, so a client can allow them without
asking each time; `destructiveHint` on `update_workout`, `delete_workout`, `save_note` and
`update_context`: `save_note` replaces or deletes by id, and `update_context` replaces a
document the athlete wrote in full.
`complete_workout`, `comment_workout` and `reschedule_workout` are writes but cannot lose the
plan. The hints only
shape presentation; the server checks everything regardless.

## The card (MCP Apps)

A host that supports [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)
draws a card beside a tool's answer, ending in **Open in WorkoutsMCP**: the workout it is
about, or the dashboard. A host that does not ignores it, and nothing else about the tools
changes. One card, drawn per `kind`:

| Kind | Tools | Draws |
| --- | --- | --- |
| `workouts` | the workout reads and writes, `list_workouts` | one or two in full, steps and all; a range as rows, with its notes |
| `deleted` | `delete_workout` | what was deleted |
| `note` | `save_note` | the note and its days |
| `file` | `export_workout_fit` | the file's name and size, not its bytes |
| `stats` | `get_workout_stats` | session totals and a lap table |
| `recordings` | `list_recorded_workouts` | the sessions, and the signed `.zip` |
| `route` | `plan_route` | the line to scale, the turns, and the signed GPX |

The context readers, `update_context` and `get_onboarding_instructions` have no card
(`CARDLESS_TOOLS` in `src/tools.ts`): they return instructions for the assistant, which drawn
beside the chat were noise to the athlete. Every other tool names `ui://workout-mcp/card.html`
in its `_meta.ui.resourceUri` (and the flat `ui/resourceUri` older hosts read). `resources/read` serves that page as
`text/html;profile=mcp-app`, under a CSP that allows no network, because it fetches nothing —
the route is drawn without map tiles for that reason. The script formats with the dashboard's
own `src/client/format.ts`, so a card and the dashboard read the same, and both sides compile
against the shape in `src/views/types.ts`.

**The page is built before the Worker is.** `npm run build` first runs
`scripts/build-card.mjs`, which bundles `src/views/card.ts` into `src/views/card.template.html`
and writes the result to `src/views/card.html` (ignored by git). The Worker imports that as a
plain `.html` file, which both of its bundlers load as text — the same two-bundler constraint
[context.md](context.md#the-built-in-library) describes for markdown. Bundling inside the
import instead, with a Vite plugin, passed every test and failed on deploy: Workers Builds runs
`wrangler deploy`, whose esbuild never sees a Vite plugin. The host hands it the tool result over `postMessage`, and it takes the
host's theme from `ui/initialize`. A refused call is drawn as its message.

**The card's data travels in the result's `_meta`, under `workout-mcp/view`**, which a host
does not put in front of the model. So a write still answers the model with the brief while
the card draws the whole plan, with its steps as structured rows rather than the summary's prose, and the dashboard link it carries is not a URL the model is
handed — it sits behind the athlete's own sign-in, and the athlete is the one person who sees
the card. A route's line is thinned to at most 400 points. REST answers with the result alone.

## Prompts

`prompts/list` and `prompts/get`, advertised in `initialize`. There is one,
`getting-started`, offered as something the athlete picks. Only name, title and description
go out in the list, so the body can be long where a tool description cannot. See
[prompts.md](prompts.md).

## Two eras, decided by one header

Revision `2026-07-28` removed the handshake: protocol version, identity and capabilities
became per-request `_meta`, mirrored into HTTP headers. **The era is read off
`MCP-Protocol-Version`, and never off the body:**

| `MCP-Protocol-Version` | Era | What happens |
| --- | --- | --- |
| `2026-07-28` | modern | every mirrored header checked, then the method |
| a handshake revision, or absent | legacy | `initialize` and what it negotiates |
| anything else | — | `400` and `-32022`, naming what is served |

Absent means legacy because `initialize` carries no version header. The handshake revisions
are `2025-11-25`, `2025-06-18` and `2025-03-26` — set here rather than left to the SDK,
whose own list reaches back to `2024-11-05` — and `initialize` is answered **at the revision
the client asked for**, or the newest we speak.

Routing on the header is not cosmetic. Choosing off `_meta`, as the first attempt did, lets
a caller send the mirrored headers a gateway routes on with a body doing something else and,
by omitting `_meta`, land in the legacy path where no header is ever compared. Validation
that can be skipped by leaving a field out is not validation.

Both eras are served because this has been modern-only twice, and each time a real client
turned out to be on the older revision with no fall-forward and no error it could retry from.

### What every request has to satisfy

| Header | Mirrors | Required on |
| --- | --- | --- |
| `MCP-Protocol-Version` | `_meta` protocol version | every request |
| `Mcp-Method` | `method` | every request |
| `Mcp-Name` | `params.name`, or `params.uri` | `tools/call`, `prompts/get`, `resources/read` |

The `_meta` envelope those mirror is three fields, all required on every modern request:
`io.modelcontextprotocol/protocolVersion`, `/clientInfo` and `/clientCapabilities`. A
version-only envelope is `400` with `-32602` naming what is missing; a missing or mismatched
header is `400` with `-32020`. A name outside ASCII arrives as `=?base64?…?=` and is decoded
before comparison. A modern body is a single request object — an array, a `null` or an
object with no `method` is `400` with `-32600`; batching stays a handshake-era affordance.
An unknown method is **`404`** with `-32601`, and the status is part of the contract: it is
how a client tells a live MCP endpoint from a URL with nothing behind it.

`server/discover` replaces `initialize` and every modern server MUST implement it. It is
answered **without** a version header too, where the table above would send it to the
handshake era: a client probing for the modern era has nothing to put in that header yet,
and the SDK binds an instance to one era at construction — so left alone the probe gets
`-32601`, falls back to `initialize`, and pins a modern client to the handshake era for
good. `ping` was removed by the revision (SEP-2577), so it is `404`/`-32601` on
`2026-07-28` and still answered on the handshake era.

The handshake era is served through the transport directly rather than the SDK's own
fallback, which would answer over SSE and hold a client to `Accept: text/event-stream` with
a `406` — dropping a client that has been talking to this server in plain JSON. So
`enableJsonResponse` keeps the bodies as they were and the header is filled in when absent
rather than enforced.

`resultType` and `io.modelcontextprotocol/serverInfo` go on **every** modern result, not
only the cacheable ones — an absent `resultType` is read as `complete` only from a server
speaking an earlier revision. Neither goes on a handshake-era result.

### Which failures are whose

The JSON-RPC code decides the HTTP status, and only our own fault is a `5xx`:
`-32020`/`-32022`/`-32600`/`-32602`/`-32700` are `400`, `-32601` is `404`, `-32603` is
`500`. That last row matters — an internal fault answered with a `400` tells every retry
layer in between that a transient database failure is a permanent client error. The
handshake era answers a JSON-RPC error with a `200`, as it always has.

A tool that *refuses its input* is none of these: it stays a `200` carrying `isError`, so
the model reads the message and can try again. A tool *name* not in `tools/list` is
`-32602`, because it never reached a tool.

A tool that *breaks* is the one case the SDK will not let out as an error — it turns every
throw from a tool into an `isError` result, which is what the spec asks, and is **the one
place the code-to-status table does not reach**. What comes back carries no detail at all,
because a fault message may hold a table name, a query or a token:

```
internal error. Quote 9f230b3c-bf3e-4a4b-8965-1cdc20bffed6 when reporting this.
```

The same id is logged beside the real error; everything else reports through `onerror`.

Refusal messages are written in `src/tools.ts` and are what the model acts on. The SDK
would validate against the advertised JSON Schema first and answer in schema prose instead,
so the schema is registered as advertise-only: still what `tools/list` publishes, while the
parser in `src/tools.ts` says what went wrong.

### Cacheable results

`server/discover`, `tools/list` and `prompts/list` carry `resultType`, `ttlMs` and
`cacheScope`, all `public` — each is built from code rather than from the athlete's data.
**Anything per-athlete would have to be `private`**, since a public cache may serve it
across authorization contexts. This is why the onboarding interview lives behind a tool
rather than a discover-time field.

## Skills

The [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview) is
declared as `io.modelcontextprotocol/skills` and serves one skill: the onboarding
interview, the same body the prompt and `get_onboarding_instructions` serve. `skills/list`
and `skills/get` hand over the entry; the bytes come back through `resources/read`, which
is why `resources` is declared alongside. A skill is the one primitive the spec lets
*either* the model or the user choose, and the only one whose body is not paid for until it
is wanted.

The name is qualified — `workouts-mcp-onboarding-wizard` against the prompt's
`getting-started` — because a skill's name travels into a space holding every skill a host
knows, and it must match the last segment of its URI's parent directory.

**One file, deliberately**: deferring a file that is always needed buys nothing, and every
run of the interview ends by writing all three documents.

A host verifies each file's URI, digest and byte size, plus the frontmatter field by field,
before loading anything. So the digests are taken of exactly the bytes `resources/read`
returns, and the frontmatter is **double-quoted YAML** — a colon or a `#` in a plain scalar
would parse as something else and fail the comparison. The bytes are compiled into the
Worker, so the manifest is hashed once per isolate.

## What is not built

SSE response streams, `subscriptions/listen`, and multi round-trip requests: every tool
here answers in one shot. `resources/directory/read` is not implemented either, and the
extension is declared with the empty settings object that says so.

The `Origin` check the transport calls for is not implemented. It guards against DNS
rebinding, which works by borrowing a browser's ambient credentials, and `/mcp` has none to
borrow — it is bearer-token guarded and sets no cookie. Worth revisiting if that changes.
