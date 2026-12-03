/**
 * Signed-in pages are lazy chunks (app.tsx); under a busy machine (turbo runs every package's
 * tests at once) the first import of one can take longer than Testing Library's 1 s default wait.
 */
import { configure } from '@testing-library/react';

configure({ asyncUtilTimeout: 5_000 });
