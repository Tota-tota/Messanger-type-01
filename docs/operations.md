# Running Pulse on the free plans

Pulse runs as one Render web service with one Neon PostgreSQL database. The
Blueprint specifies Render Free. The database credentials live in Render's
`DATABASE_URL` secret. The project needs no paid email service, queue, cache, or disk.

## Release and rollback

1. Use Node 24 in development and run the integration and Chromium suites against a test database.
2. Before a schema release, record the current live commit and make a private backup. Check that `GET /api/health` currently returns HTTP 200.
3. Deploy the new commit. Startup runs pending SQL files in order in a transaction under an advisory lock. Startup fails if a migration fails. The migration lock timeout is eight seconds.
4. Check HTTPS and health, then use dedicated test accounts to send a private message, reconnect, and reopen its history. Check the Render deploy log for startup or connection errors.
5. For an application rollback, redeploy the previous working commit in Render. The current migrations are additive. Keep the new tables and indexes in place until the reason for the failure is understood. Use a separately restored database to investigate a data rollback.

Old reaction totals stay visible. Votes cast after the upgrade are counted at
most once for each account, emoji and message. Old votes have no account
attribution. Existing passwords are upgraded to versioned scrypt hashes on
successful login. Before a rollback across that change, deploy a version of the
old app that can read the new hash format, or use the newer account code.

### Separate runtime role

The default single-secret setup runs migrations on startup. To remove DDL
permissions from the web process, create a dedicated PostgreSQL login with no
membership in the owner role. Using the owner connection, apply migrations with
`npm run db:migrate` and grant the runtime login the following privileges. Run
this on Pulse's dedicated database and substitute the actual role name.

```sql
GRANT CONNECT ON DATABASE neondb TO pulse_runtime;
GRANT USAGE ON SCHEMA public TO pulse_runtime;
GRANT SELECT ON pulse_migrations TO pulse_runtime;
GRANT SELECT, INSERT, UPDATE ON pulse_accounts, pulse_dialogs TO pulse_runtime;
GRANT SELECT, INSERT, DELETE ON pulse_sessions, pulse_send_requests TO pulse_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON pulse_messages TO pulse_runtime;
GRANT SELECT, INSERT ON pulse_reaction_votes TO pulse_runtime;
GRANT SELECT, INSERT, UPDATE ON pulse_invites TO pulse_runtime;
GRANT SELECT, INSERT, DELETE ON pulse_blocks TO pulse_runtime;
GRANT USAGE, SELECT ON SEQUENCE pulse_messages_sequence_seq TO pulse_runtime;
```

Switch the web process to that role's TLS connection and set
`PULSE_SKIP_MIGRATIONS=1`. Keep the owner credentials for maintenance only.
Apply migrations and any new table grants before switching the running commit.

### Invite-only registration

Set `PULSE_INVITE_ADMIN` to the login of an existing account you control. Set
`PULSE_INVITE_ONLY=1` to require an invitation when creating new accounts.
The configured account gets an **Приглашения** panel for issuing and revoking
links. A link is valid for three days and creates one account. Existing users
can still sign in or recover their accounts. To reopen registration, unset
`PULSE_INVITE_ONLY` and redeploy. Existing accounts and messages stay intact.

## Backup and restore drill

A restart test demonstrates that the app uses persistent storage. A restore
drill demonstrates that an independent copy can be read.

Use PostgreSQL client tools at least as recent as the source server. Create
private local libpq service profiles named `pulse_source` and `pulse_restore`
with TLS verification for remote servers. Point `pulse_restore` to a newly
created empty local test database. Use a private password file or a password
prompt. The dump includes private messages and account records. Keep it on an
access-controlled disk outside the repository and restrict access to operators.

```powershell
pg_dump --dbname "service=pulse_source" --format custom --no-owner --no-acl --file "PATH-TO-PRIVATE-LOCATION/pulse.dump"
pg_restore --list "PATH-TO-PRIVATE-LOCATION/pulse.dump"
pg_restore --dbname "service=pulse_restore" --exit-on-error --no-owner --no-acl "PATH-TO-PRIVATE-LOCATION/pulse.dump"
```

Compare row counts across accounts, sessions, dialogs, messages, reaction votes
and send requests. For fixture data, compare content as well. Point a local
Pulse instance at the restored database and verify login and message history.
Do not use a live database as the restore destination. Neon Free's restore
window is limited. An independent local dump is the free option for longer retention.

## Availability and limits

- `/api/health` exercises PostgreSQL and shares probes within a five-second window. Render performs the readiness check. Use the Render deploy and application logs when it fails.
- WebSocket limits are per account on one Render instance. HTTP sign-in limits also use the client IP. The process protects its pool and password-hashing concurrency. The limits reset on process restart.
- Send-request records prevent duplicates from retrying the same request for seven days. Session and request records expire and are cleaned at startup and hourly.
- On Render Free, idle wake-up can make the first request slow. The GitHub Actions public health workflow checks once every six hours with a cold-start timeout. Check its runs and the hosting quotas in the provider dashboards. Off-site copies are manual.
- For a query-plan check, use `EXPLAIN (ANALYZE, BUFFERS)` on a local restored fixture with both long histories and many dialogs. Avoid load tests on the public demo.
