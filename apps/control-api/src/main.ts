import { createLogger, loadEnvOrExit } from '@dirouter/shared';

import { AuthService } from './auth/auth.service.js';
import { SETUP_TOKEN_COMMAND } from './auth/setup-token.js';
import { createApp } from './bootstrap.js';
import { envSchema } from './env.js';

const env = loadEnvOrExit(envSchema);
const logger = createLogger({ service: 'control-api', level: env.LOG_LEVEL });

const app = await createApp(env, logger);
await app.listen({ port: env.PORT, host: '0.0.0.0' });
logger.info({ port: env.PORT }, 'control-api listening');

// An empty installation: say how to get the setup token, never the token itself.
const auth = app.get(AuthService);
if (auth.setupToken !== undefined && (await auth.setupRequired().catch(() => false)))
  logger.warn(
    { command: SETUP_TOKEN_COMMAND },
    'Setup is open and needs the setup token: print it inside this container with the command',
  );
