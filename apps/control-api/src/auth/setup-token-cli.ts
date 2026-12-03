/**
 * Prints the setup token (see setup-token.ts). Run it where the control-api runs, with the same
 * environment, e.g. `docker compose exec control-api node dist/auth/setup-token-cli.js`.
 */
import { loadEnvOrExit } from '@dirouter/shared';

import { envSchema } from '../env.js';
import { setupToken } from './setup-token.js';

const token = setupToken(loadEnvOrExit(envSchema));
process.stdout.write(
  token === undefined
    ? 'Setup needs no token here (not production and SETUP_TOKEN is not set).\n'
    : `${token}\n`,
);
