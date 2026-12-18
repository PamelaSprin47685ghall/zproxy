# Vendored: Prototyped/omp-commandcode-provider + PR #1

- Upstream: https://github.com/Prototyped/omp-commandcode-provider (main `480184a`)
- Plus unmerged PR #1 (https://github.com/Prototyped/omp-commandcode-provider/pull/1, commit `a214ab4`): `COMMAND_CODE_VERSION` 1.95.0 -> 1.96.2
- License: see LICENSE

## zproxy patches (see constants.ts / index.ts)

1. `PROVIDER_ID`: `commandcode-alpha` -> `commandcode`. zproxy routes, presets
   (`presets/adapters.json` requiresAttemptTrust), and the stored credential
   (`auth_credentials.provider = 'commandcode'`) all use `commandcode`; the old
   bundled plugin registered `commandcode` as well.
2. `index.ts`: `pi.pi.getAgentDir()` -> `pi.pi?.getAgentDir?.() ?? ""`. The zproxy
   gateway plugin host does not expose `pi.pi`, so model discovery threw a
   TypeError and the provider ended up with no models. With an empty agent dir
   the optional `models.yml` exclusion list is simply skipped.
3. `threadId`: the gateway rejects non-UUID threadIds (400 Invalid UUID at threadId).
   `resolveThreadId()` in session.ts keeps a UUID sessionId the gateway accepts
   (version nibble 1-8 with RFC 4122 variant 8/9/a/b, or nil/max), maps a non-empty
   non-UUID sessionId or a UUID-shaped sessionId with other version/variant nibbles
   (zproxy passes hashed session ids such as 669c754b-3866-77ab-5b90-...) deterministically to a UUID (SHA-256, version 5, RFC variant),
   and for a missing sessionId keeps the plugin's stable conversation-derived UUID
   (random UUID only if that derivation fails). Tests: test/thread-id.test.mjs.
