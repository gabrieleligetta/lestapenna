import * as os from 'os';
import * as path from 'path';

/** One directory for everything the tests write outside the repository. */
export const TEMP_ROOT = path.join(os.tmpdir(), 'lestapenna-tests');
