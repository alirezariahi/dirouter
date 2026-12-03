import { node } from '@dirouter/eslint-config';

export default [
  ...node,
  {
    rules: {
      // The gateway answers from its config snapshot and never talks to PostgreSQL (it must keep
      // serving while the control plane and the database are down).
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@dirouter/db', '@dirouter/db/*', '@prisma/*'],
              message: 'The gateway must not depend on the database; use the config snapshot.',
            },
          ],
        },
      ],
    },
  },
];
