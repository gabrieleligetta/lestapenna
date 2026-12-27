import * as fs from 'fs';
import { TEMP_ROOT } from './tempRoot';

/**
 * Wipes the tests' temp directory. Jest runs it both before and after a run.
 *
 * Every suite gets its own SQLite file (see `setup.ts`), and in WAL mode each
 * one drags a `-wal` of a couple of megabytes behind it. Nothing ever removed
 * them: about 400 MB per full run, 18 000 files and 35 GB by the time a
 * developer's disk filled up.
 *
 * Both ends, because neither alone is enough: the teardown cannot run after a
 * crash or a Ctrl-C, and the workers die by signal under `forceExit`, so an
 * exit hook inside them never fires.
 */
export default function sweepTemp(): void {
    fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
}
