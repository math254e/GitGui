# SSH host authentication

The managed server uses `AuthStore::open(environment_id, bootstrap, data_dir)` on a blocking startup worker after loading the durable `server.json` identity. Unlike `AuthStore::new`, this always requires authentication, even with no bootstrap or existing grants. `open` persists that requirement in the independent `auth-required.json` policy marker, bound to the environment ID. Deleting `auth.sqlite3` therefore does not turn the managed server into an anonymous server: a missing database under that policy, a missing policy marker beside an existing database, or a corrupt database or policy marker, fails startup closed. Existing databases with missing metadata, including truncated files, are never reinitialized. Both files were introduced together by this unreleased durable format; there is no implicit database-only migration. Use `AuthStore::new` only for the explicitly anonymous standalone development mode. The primary bootstrap remains reusable for the process lifetime.

The host runner calls `AuthStore::issue_owner_pairing(data_dir, expected_environment_id).await` after authenticating the OS owner over SSH. It requires a matching existing `server.json` and issues a single-use, ten-minute credential with repository read, operate, and manage scopes, never access write. Deliver the result through the protected SSH channel, without logging or putting it in command arguments. Ordinary authenticated direct pairing retains `CLIENT_SCOPES`. The helper must only be exposed to the owner of the selected data directory; this function does not itself authenticate the caller.

`auth.sqlite3` contains a persistent random digest key and keyed digests rather than bearer or pairing tokens. On Unix its file mode is restricted to 0600. Protect the data directory and its backups with OS permissions as well; Windows ACL hardening remains the host installer's responsibility. Every authentication-repository operation validates the stored environment ID and digest key inside its SQLite transaction before reading or changing grants and sessions. SQLite transactions serialize grant consumption with session creation across processes. Sessions survive restart. Token revocation is exercised only by test fixtures. WebSocket tickets remain process-bound. Missing or corrupt database metadata fails closed. The policy marker and database key are separate files: the marker preserves the authentication-required decision if the database is deleted, while the key and database remain in the database file. This limits accidental token disclosure but does not protect against an OS user who can read or replace the protected files.

Discovery and owner pairing share a bounded 4 KiB read of the existing
`server.json`. The helper checks the schema and opaque environment ID again
before opening the store. A missing, unreadable, malformed or oversized file
fails with a storage error. An incompatible schema or different or invalid ID
fails with an identity mismatch. Pairing never initializes a missing identity.

A pairing grant is consumed on successful exchange. Both stores reject the
entire request if any requested scope is outside the grant. A caller can
correct the request before expiry. Omitted or ASCII-whitespace-only scopes
accept the original grant. Explicit scopes are deduplicated in request order.
Invalid, expired and consumed credentials fail before scope checks.

GitGui keeps this all-or-nothing scope policy across storage backends. T3 at
`70cd258d` consumes a grant before the subset check. The runtime reference at
`1688f965` retains links on failure and permits a scope intersection.
Expired tickets and in-memory sessions and grants are pruned on use and
issuance. Successful durable issuance and exchange also prune expired rows
inside the existing SQLite transaction.

This translates T3's durable pairing/session repositories and independent CLI issuance to SQLite and GitGui's existing opaque tokens. T3's signed token representation and metadata-rich session administration are not copied. Wire contracts and endpoint integration remain the caller's responsibility. Map `AuthError::Storage` to a generic server error and `IdentityMismatch` to a non-secret failure; never log credentials.
