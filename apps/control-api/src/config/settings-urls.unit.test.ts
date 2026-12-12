/** Addresses in the gateway settings follow the outbound URL policy on every write. */
import { describe, expect, it } from 'vitest';

import { settingsUrlIssues } from './settings-urls.js';

const privateDns = async () => [{ address: '10.0.0.5' }];
const publicDns = async () => [{ address: '93.184.216.34' }];

describe('settingsUrlIssues', () => {
  it('accepts no addresses at all and the documented collector outside enforcement', async () => {
    expect(await settingsUrlIssues({}, { production: false })).toEqual([]);
    expect(
      await settingsUrlIssues(
        {
          tracing: {
            endpoint: 'http://otel-collector:4318/v1/traces',
            metrics: { endpoint: 'http://otel-collector:4318/v1/metrics' },
            logs: { endpoint: 'http://otel-collector:4318/v1/logs' },
          },
          proxy: { url: 'socks5://user:pw@proxy.internal:1080' },
        },
        { production: false },
      ),
    ).toEqual([]);
  });

  it('refuses credentials and other schemes in an OTLP endpoint everywhere', async () => {
    const issues = await settingsUrlIssues(
      {
        tracing: {
          endpoint: 'https://user:pw@collector.example.com/v1/traces',
          metrics: { endpoint: 'ftp://collector.example.com' },
          logs: { endpoint: 'not a url' },
        },
      },
      { production: false },
    );
    expect(issues.map((issue) => issue.path)).toEqual([
      'tracing.endpoint',
      'tracing.metrics.endpoint',
      'tracing.logs.endpoint',
    ]);
  });

  it('refuses a malformed proxy or one of another scheme', async () => {
    for (const url of ['ftp://proxy.example.com', 'http://', 'nonsense'])
      expect(
        (await settingsUrlIssues({ proxy: { url } }, { production: false })).map((i) => i.path),
      ).toEqual(['proxy.url']);
  });

  it('where enforced, refuses private addresses and plain http for OTLP and the proxy', async () => {
    const settings = {
      tracing: { endpoint: 'https://collector.example.com/v1/traces' },
      proxy: { url: 'http://proxy.example.com:3128' },
    };
    const refused = await settingsUrlIssues(settings, {
      production: true,
      lookup: privateDns,
      resolve: async () => ['169.254.169.254'],
    });
    expect(refused.map((issue) => issue.path)).toEqual(['tracing.endpoint', 'proxy.url']);
    expect(
      await settingsUrlIssues(settings, {
        production: true,
        lookup: publicDns,
        resolve: async () => ['93.184.216.34'],
      }),
    ).toEqual([]);
    expect(
      (
        await settingsUrlIssues(
          { tracing: { endpoint: 'http://collector.example.com/v1/traces' } },
          { production: true, lookup: publicDns },
        )
      ).map((issue) => issue.message),
    ).toEqual(['url must use https']);
  });
});
