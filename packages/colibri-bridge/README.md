# @roomy/colibri-bridge

Migrates a Roomy space's records into a Colibri community, and keeps the
community current after the migration.

The bridge writes through Colibri's **bridge** API: records are authored by the
community account and carry a `bridged` attribution, so imported messages show
the original author's name and avatar with Colibri's "via Roomy" badge. That is
the supported shape for content whose authors do not have Colibri accounts —
they are not members and cannot have records of their own.

## How it is split across two credentials

Colibri authorizes two different things with two different identities, and the
bridge follows that split:

| Work | Credential | Signed by |
|---|---|---|
| Create categories, channels, threads; redeem the pairing code; open channels to the bridge | a community owner or manager (`COLIBRI_ADMIN_*`) | their PDS mints a service-auth token |
| Post messages, reactions, images, avatars | the bridge identity (`BRIDGE_DID`, `BRIDGE_PRIVATE_KEY`) | the bridge's own key |

The bridge never holds a user's password. The admin credential is optional:
when it is absent, structure and pairing are done by hand in the Colibri app
and the bridge only writes content.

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
- A DID and signing key for the bridge, published in its DID document.
- A Roomy account that administers the space (or holds an appserver operator
  DID), to read the space's records through
  `space.roomy.admin.getSpaceRecords`.

## The bridge identity

The bridge is a DID with a signing key; it has no PDS and stores no records.
Colibri verifies every bridge call by resolving that DID and checking the JWT
signature, so the published key must match `BRIDGE_PRIVATE_KEY`.

**did:web** (recommended for production):

1. Generate a key: `openssl rand -hex 32` (or any secp256k1 secret).
2. Set `BRIDGE_DID=did:web:bridge.example.com` and the key.
3. Run `bun run src/cli.ts did` and serve the printed document at
   `https://bridge.example.com/.well-known/did.json`. `bun run src/cli.ts serve`
   does this, plus `/health`, and a token-guarded `POST /pair`.

**did:plc**: any account whose signing key you control can be the bridge; put
the key's `did:key` in the account's `atproto` verification method.

## Configure

Copy `.env.example` and fill it in. The required values are
`COLIBRI_COMMUNITY`, `BRIDGE_DID`, `BRIDGE_PRIVATE_KEY`, `ROOMY_SPACE`,
`ROOMY_IDENTIFIER`, and `ROOMY_APP_PASSWORD`. Add `COLIBRI_ADMIN_IDENTIFIER`
and `COLIBRI_ADMIN_APP_PASSWORD` to let the bridge create structure itself.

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
| `did` | Print the DID document to host |
| `pair [--redeem]` | Create a pairing code, optionally redeem it |
| `config` | List this bridge's registrations |
| `import` | Migrate structure and content |
| `verify` | Compare source and target per channel |
| `relay` | Poll the space and post what is new |
| `serve` | Serve the DID document, health, `POST /pair` |
| `status` | Show local store counts and registration |

## Development

```sh
bun test
bun run typecheck
```

Tests cover the transforms (rich text, chunking, system messages), the DID
document and service-auth JWT, the plan builder's handling of deleted rooms and
parentless threads, and store idempotency.
