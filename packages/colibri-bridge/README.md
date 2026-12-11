# @roomy/colibri-bridge

Migrates a Roomy space's records into a Colibri community, and keeps the
community current after the migration.

The bridge writes through Colibri's **bridge** API: records are authored by the
community account and carry a `bridged` attribution, so imported messages show
the original author's name and avatar with Colibri's "via Roomy" badge. That is
the supported shape for content whose authors do not have Colibri accounts —
they are not members and cannot have records of their own.

## Identities

The bridge acts as **one atproto account**. Its PDS signs the service-auth
JWTs for everything it does on Colibri's and Roomy's behalf:

| Work | Credential | Signed by |
|---|---|---|
| Read the space's records (`space.roomy.admin.getSpaceRecords`, profiles) | the bridge account | its PDS, addressed to the Roomy appserver |
| Post messages, reactions, images, avatars | the bridge account | its PDS, addressed to the Colibri AppView |
| Create categories, channels, threads; redeem the pairing code; open channels to the bridge | the space admin, in their browser, or a community manager (`COLIBRI_ADMIN_*`) for the CLI | their PDS mints a service-auth token |

The bridge never holds a user's password. In the browser flow the admin does
the structure work themselves and the bridge only writes content; the
`COLIBRI_ADMIN_*` credential exists for the single-migration CLI path, where
the admin is not present.

```
Roomy appserver ──(admin record export)──► plan ──► transform ──► Colibri AppView
                                              │                        ▲
                                              └── store (SQLite)       │
                                                                 admin │ bridge
                                                            (structure)│(content)
```

## Requirements

- [Bun](https://bun.sh) 1.3+.
- A Colibri community (Colibri Space) to import into.
- An atproto account for the bridge (see below). The Discord bridge uses the
  same account, so one credential covers both services.
- That account must be able to read the space: either an appserver operator
  DID (any space) or an admin of the space being imported.

## The bridge account

The bridge logs in as a normal atproto account and asks its PDS for one
service-auth JWT per call, addressed to the receiving AppView. Colibri verifies
the token against the account's DID; the account's DID is also the `bridge` in
every `bridge.registration` it creates. Nothing is stored on the account's
repo: records are authored by the community account, and the account's local
SQLite store holds only mapping and idempotency state.

Use `ATPROTO_BRIDGE_DID` and `ATPROTO_BRIDGE_APP_PASSWORD`. The PDS is resolved
from the DID; `ATPROTO_BRIDGE_PDS` overrides that when resolution is not
possible.

## Configure

Copy `.env.example` and fill it in.

- `ATPROTO_BRIDGE_DID` + `ATPROTO_BRIDGE_APP_PASSWORD` are the only identity
  the bridge needs, for both Colibri writes and Roomy reads.
- The CLI commands (`import`, `verify`, `relay`, `pair`) also need
  `ROOMY_SPACE` and `COLIBRI_COMMUNITY`.
- `serve` does not: each migration request names its own space and community.
- Add `COLIBRI_ADMIN_IDENTIFIER` and `COLIBRI_ADMIN_APP_PASSWORD` to let the
  CLI create structure itself. `serve` never needs them — the browser creates
  structure as the space's admin.

## Run a migration

```sh
# 1. See what would happen. Reads the space, writes nothing.
bun run src/cli.ts import --dry-run

# 2. Pair the bridge with the community.
#    Without admin credentials: prints a code to enter in
#    Colibri → Manage Space → Bridges, then rerun with --redeem.
bun run src/cli.ts pair            # or: pair --redeem

# 3. Import everything.
bun run src/cli.ts import

# 4. Compare the result channel by channel (needs COLIBRI_ADMIN_*: it reads
#    the community's channels back as a member).
bun run src/cli.ts verify
```

`import` is idempotent and resumable. It records every created channel and
posted message in `${DATA_DIR}/bridge.sqlite`; a rerun posts only what is
missing. Flags: `--no-structure`, `--no-avatars`, `--no-images`, `--max <n>`.

### What is carried over

- Categories, channels (text and voice), and threads, mapped one-to-one from
  the space's sidebar and rooms. Soft-deleted rooms are skipped, as are thread
  rooms with no parent channel.
- Message text, with rich-text documents rendered to text and anything over
  Colibri's 2,048-character limit split into numbered posts.
- Replies (`parent`), image attachments (uploaded to the community's repo),
  author display names (Roomy profile, then Bluesky, then the DID), and author
  avatars up to Colibri's 1 MB cap.
- Reactions, deduplicated the way Colibri stores them: one per emoji per
  message. A second person reacting with the same emoji is not an error.

### What is not carried over

- Deletions and edits after the import. The relay re-reads the record set, so a
  deleted message is simply absent from later ticks, but a copy already posted
  stays until it is deleted in Colibri.
- Memberships, roles and grants (Colibri membership is real accounts), read
  state, unread counts, notifications, and link previews.
- Colibri → Roomy. The relay is one-way.

## Serve the migration API

`bun run src/cli.ts serve` runs the multi-migration service. It needs the
bridge account; it does not need a space or community in the environment.

| Endpoint | Caller | Purpose |
|---|---|---|
| `POST /pairings` `{remoteSpace, remoteSpaceName}` | the Roomy browser | Mint a one-use pairing code for a space (rate-limited, unauthenticated: the code is inert until a community admin redeems it) |
| `POST /migrations` `{roomySpace, colibriCommunity, registration, channels, threads}` | the Roomy browser, with the admin's `Authorization: Bearer <token>` | Start importing one migration |
| `GET /migrations`, `GET /migrations/:id` | anyone with the id | Progress and the import report |
| `POST /pair` | the operator, with `BRIDGE_PAIR_TOKEN` | Pair the one space in the environment |

The browser (`app-lite` → space settings → Colibri) is the intended client. It
redeems the pairing code as the community's admin, creates the categories,
channels and threads, opens the channels to the bridge, and then posts the
mapping here. `POST /migrations` checks both halves of that approval before
writing anything:

1. the token is accepted by the appserver's `space.roomy.admin.getSpaceRecords`
   family, so its holder administers the space;
2. the registration exists on Colibri, belongs to this bridge, names this
   community, and names this space as its remote space.

Each migration gets `${DATA_DIR}/migrations/<id>/bridge.sqlite`, so retries
resume and two spaces never share a store. The token is used once and never
stored.

## Keep it current

```sh
bun run src/cli.ts relay --interval 60
```

Each tick reads the space's records and runs the same import path, so it shares
idempotency and rate-limit handling. It does not create structure; run
`import` once after a channel is added.

## Operating notes

- **Rate limits.** Colibri throttles bridged blob uploads hard. Uploads are
  paced by `BRIDGE_UPLOAD_DELAY_MS` (default 2 s) and every request retries
  429s with the server's `Retry-After`. Message writes are not throttled in
  practice; a few thousand messages import in minutes.
- **Least privilege.** A registration with open channels lets the bridge read
  every message in those channels and write as the community. Keep the channel
  list to what is being bridged, and disconnect with Colibri's bridge UI (or
  `bridge.revoke`) when a migration is finished.
- **Persistence.** `DATA_DIR` holds the SQLite store. Losing it costs
  re-verification, not data: Colibri owns the records. Keep it across deploys
  so reruns stay idempotent.
- **Colibri beta.** The `social.colibri.beta.*` lexicons can change. The
  commands above are the stable surface; the lexicons are used directly in
  `src/colibri.ts`.

## Commands

| Command | Purpose |
|---|---|
| `pair [--redeem]` | Create a pairing code, optionally redeem it |
| `config` | List this bridge's registrations |
| `import` | Migrate structure and content |
| `verify` | Compare source and target per channel |
| `relay` | Poll the space and post what is new |
| `serve` | Serve health and the migration API |
| `status` | Show local store counts and registration |

## Development

```sh
bun test
bun run typecheck
```

Tests cover the transforms (rich text, chunking, system messages), the plan
builder's handling of deleted rooms and parentless threads, store idempotency,
and the migration service's approval checks and status transitions.
