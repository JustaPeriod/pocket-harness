# Pocket Harness

## Reference

- If `t3code` is linked in the repository root, use it as the T3 Code source.

## Testing

- Tests run against `dist/`, so run `npm run build` before running `node --test` after editing `src/`.
- Guard `npm run build` and `node --test` runs (verify exit status and use a timeout or `--test-force-exit` if a run hangs), because commands can occasionally stall or time out without the harness clearly reporting the stall or failure.
- Tests that launch the app or call `loadConfig()` must isolate from saved config files by setting `POCKET_HARNESS_NO_CONFIG=1` (or passing `{ noConfig: true }` / `--no-config`).
- Tests that verify default settings or config-file loading must clear any inherited `POCKET_HARNESS_*` environment variables that could override the fixture.
