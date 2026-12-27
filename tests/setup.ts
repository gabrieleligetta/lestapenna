import * as fs from 'fs';
import * as path from 'path';
import { TEMP_ROOT } from './tempRoot';

// Everything this suite writes lives under one directory, which `tempSweep`
// clears at both ends of the run. A worker cannot clear its own share: under
// `forceExit` it dies by signal and no exit hook runs.
const RUN_DIR = path.join(TEMP_ROOT, `${process.pid}_${Date.now()}`);
fs.mkdirSync(RUN_DIR, { recursive: true });

// ⚠️ DB ISOLATION: without this the tests used the default DB data/dnd_bot.db
// and wipeDatabase() in the tests really DID empty it on every `npm test`. Every jest
// worker works on a throwaway temporary file.
process.env.DB_PATH = path.join(RUN_DIR, 'db.db');

// Audio diagnostics isolation: the tests that simulate closing audio segments
// (recorder/e2e) must not write JSONL inside src/audio_diagnostics.
process.env.AUDIO_DIAGNOSTICS_DIR = path.join(RUN_DIR, 'audiodiag');

// Entity media tests must never touch a production/object-storage bucket or
// leave generated WebP files in the repository.
process.env.MEDIA_STORAGE_DRIVER = 'local';
process.env.MEDIA_LOCAL_DIR = path.join(RUN_DIR, 'media');

// Reports tests use the local driver too, in a separate throwaway directory so
// report JSON / screenshots never land in the repo or the production bucket.
process.env.REPORTS_STORAGE_DRIVER = 'local';
process.env.REPORTS_LOCAL_DIR = path.join(RUN_DIR, 'reports');

// The reports controller fires a real email to TECHNICAL_REPORT_RECIPIENT on
// submission. Tests must never send (or even attempt) real SMTP: route the
// nodemailer calls to a dry-run directory instead. Preview/dev stays unset so
// the mail is genuinely delivered during manual smoke testing.
process.env.EMAIL_DRY_RUN = 'true';
process.env.EMAIL_DRY_RUN_DIR = path.join(RUN_DIR, 'email');

// Set these before any module loads dotenv so the .env values don't override them.
// DEV_GUILD_ID restricts the bot to one guild - tests need to work with any guild ID.
process.env.DEV_GUILD_ID = '';
// Channel restriction comes from getGuildConfig DB call in tests, not env var.
process.env.DISCORD_COMMAND_AND_RESPONSE_CHANNEL_ID = '';
// Unit/e2e tests use deterministic in-memory queue/admission/web-session
// adapters. They must not open sockets to a developer's local Redis instance
// or keep Jest alive after the assertions have completed.
process.env.DISABLE_REDIS = 'true';
// Deterministic AI config: without this override the tests would inherit the
// machine's ai.config.local.json (e.g. the agentic pipeline active in strict
// mode), making the outcome depend on the developer's environment.
process.env.AI_CONFIG_LOCAL = path.join(__dirname, 'fixtures', 'ai.config.test.json');

// The janitor's debug switch is an operational choice on a machine, not a
// property of the code: with it set in a developer's `.env` the retention tests
// assert against a pass that deliberately deletes nothing, and five of them fail
// on that machine only. `janitorDryRun.test.ts` sets it back to 'true' itself,
// before it imports the janitor, because there the flag IS the subject.

// Credentials for the operator's bucket, deliberately useless. A unit test has
// no business authenticating anywhere, and on 07-09-2026 one did: `getS3Client`
// moved out of `backup.ts`, a test kept mocking it there, and the janitor listed
// a real production bucket with the developer's real keys. Mocks are how that is
// prevented; this is what stops it reaching the network when a mock goes stale.
process.env.OCI_REGION = 'test-region';
process.env.OCI_ENDPOINT = 'https://object-storage.invalid';
process.env.OCI_ACCESS_KEY_ID = 'test-access-key-id';
process.env.OCI_SECRET_ACCESS_KEY = 'test-secret-access-key';

// Deterministic fake Discord OAuth app credentials so auth.test.ts doesn't
// depend on (or accidentally hit) real Discord endpoints/config.
process.env.DISCORD_CLIENT_ID = 'test-client-id';
process.env.DISCORD_CLIENT_SECRET = 'test-client-secret';
process.env.PUBLIC_BASE_URL = 'https://app.example.test';

// `config` demands DISCORD_BOT_TOKEN and otherwise throws at import time, so
// without this half the suite does not start on a machine without a `.env` — that is, on
// every CI runner and on every freshly cloned copy of the repository.
// Setting it here also wins over the `.env` of those who have one, because dotenv does not
// overwrite variables that are already present: that is deliberate, the tests must not be able
// to wield the bot's real token.
process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
