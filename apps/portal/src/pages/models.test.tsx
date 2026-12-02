/** Public model pages in the browser (card 36.1): rendered without a session, from the public API. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LANG_STORAGE } from '../lib/i18n';
import { I18nProvider } from '../lib/i18n-provider';
import { ComparePage } from './compare';
import { modelPath, slugFromPath } from '../lib/model-path';
import { ModelPage } from './model';
import { ModelsPage } from './models';
import type { PublicModel } from './models-shared';

const model = (slug: string, over: Partial<PublicModel> = {}): PublicModel => ({
  slug,
  name: slug,
  provider: { name: 'Acme AI', type: 'openai' },
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  capabilities: ['streaming', 'tools'],
  deprecationDate: null,
  price: { inputPerMTok: '3.00000000', outputPerMTok: '12.00000000' },
  stats: {
    windowDays: 30,
    uptimePercent: 99.87,
    samples: 1000,
    latencyMs: 210,
    latencyP95Ms: 480,
    lastCheckedAt: '2026-12-01T10:00:00.000Z',
    tokensPerSecond: 52.5,
    ttftMs: 390,
  },
  ...over,
});

const requests: { url: string; authorization: string | null }[] = [];
let answers: Record<string, unknown> = {};

const show = (page: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <I18nProvider>{page}</I18nProvider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  localStorage.setItem(LANG_STORAGE, 'en');
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input);
      requests.push({
        url: `${url.pathname}${url.search}`,
        authorization: new Headers(init?.headers).get('authorization'),
      });
      const key = Object.keys(answers).find((prefix) =>
        `${url.pathname}${url.search}`.includes(prefix),
      );
      return Promise.resolve(
        key === undefined
          ? new Response(JSON.stringify({ status: 404, detail: 'model not found' }), {
              status: 404,
            })
          : new Response(JSON.stringify(answers[key]), { status: 200 }),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.head.querySelector('link[rel="canonical"]')?.remove();
  document.getElementById('page-json-ld')?.remove();
});

describe('model page', () => {
  it('shows price, live statistics and the calculator without a session, and describes itself to search engines', async () => {
    answers = {
      '/portal/models/detail?slug=acme%2Fgpt-x': {
        ...model('acme/gpt-x', { name: 'GPT X' }),
        daily: [
          { day: '2026-11-30', samples: 1440, uptimePercent: 100, latencyMs: 200 },
          { day: '2026-12-01', samples: 1440, uptimePercent: 91.2, latencyMs: 260 },
        ],
      },
    };
    show(<ModelPage slug="acme/gpt-x" signedIn={false} />);
    expect(await screen.findByRole('heading', { name: 'GPT X' })).toBeTruthy();
    // No session: the request carries no token.
    expect(requests).toEqual([
      { url: '/api/v1/portal/models/detail?slug=acme%2Fgpt-x', authorization: null },
    ]);
    expect(screen.getByText('99.87%')).toBeTruthy();
    expect(screen.getByText('52.5')).toBeTruthy();
    expect(screen.getByText('Acme AI', { exact: false })).toBeTruthy();
    expect(screen.getByTestId('daily-uptime').children).toHaveLength(2);
    // Default workload: 10 000 × (1 000 × $3/M + 500 × $12/M) = $90.
    expect(screen.getByTestId('cost-acme/gpt-x').textContent).toBe('$90.00');
    fireEvent.change(screen.getByLabelText('Requests per month'), { target: { value: '20000' } });
    expect(screen.getByTestId('cost-acme/gpt-x').textContent).toBe('$180.00');

    await waitFor(() => {
      expect(document.title).toBe('GPT X — DiRouter');
    });
    expect(document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href).toBe(
      `${window.location.origin}/models/acme/gpt-x`,
    );
    const structured = JSON.parse(document.getElementById('page-json-ld')?.textContent ?? '{}') as {
      '@type': string;
      sku: string;
    };
    expect(structured).toMatchObject({ '@type': 'Product', sku: 'acme/gpt-x' });
    expect(screen.getByRole('link', { name: 'Start using it' }).getAttribute('href')).toBe(
      '/signup',
    );
  });

  it('shows the display currency under every price when the app provides one', async () => {
    answers = { '/portal/models/detail': { ...model('acme/gpt-x'), daily: [] } };
    show(
      <ModelPage slug="acme/gpt-x" signedIn displayCurrency={{ label: 'IRT', perUsd: '100000' }} />,
    );
    await screen.findByRole('heading', { name: 'acme/gpt-x' });
    expect(screen.getAllByTestId('display-currency').map((el) => el.textContent)).toEqual([
      '300,000 IRT',
      '1,200,000 IRT',
      '9,000,000 IRT',
    ]);
  });

  it('says so when the model does not exist', async () => {
    answers = {};
    show(<ModelPage slug="acme/gone" signedIn={false} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('not found');
  });

  it('maps a model name to a path and back', () => {
    expect(modelPath('acme/gpt x')).toBe('/models/acme/gpt%20x');
    expect(slugFromPath('/models/acme/gpt%20x')).toBe('acme/gpt x');
  });
});

describe('model directory', () => {
  it('searches and filters through the public API and offers a comparison of the picked models', async () => {
    const all = {
      total: 2,
      capabilities: ['streaming', 'tools', 'vision'],
      providers: ['anthropic', 'openai'],
      models: [
        model('acme/gpt-x'),
        model('acme/vision', { stats: { ...model('x').stats, uptimePercent: null } }),
      ],
    };
    answers = {
      'q=vision': { ...all, models: [all.models[1]] },
      'capabilities=vision': { ...all, models: [all.models[1]] },
      '/portal/models': all,
    };
    show(<ModelsPage />);
    expect(await screen.findByRole('link', { name: 'acme/gpt-x' })).toBeTruthy();
    expect(screen.getByText('2 models shown of 2')).toBeTruthy();
    expect(screen.getByText('No data')).toBeTruthy();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'vision' } });
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'acme/gpt-x' })).toBeNull();
    });
    expect(requests.at(-1)).toEqual({ url: '/api/v1/portal/models?q=vision', authorization: null });

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText('vision'));
    await waitFor(() => {
      expect(requests.at(-1)?.url).toBe('/api/v1/portal/models?capabilities=vision');
    });

    fireEvent.click(screen.getByLabelText('vision'));
    const compare = screen.getByRole('button', { name: /Compare selected models/ });
    expect(compare).toHaveProperty('disabled', true);
    fireEvent.click(await screen.findByLabelText('Select for comparison: acme/gpt-x'));
    fireEvent.click(screen.getByLabelText('Select for comparison: acme/vision'));
    expect(compare).toHaveProperty('disabled', false);
    fireEvent.click(compare);
    expect(`${window.location.pathname}${window.location.search}`).toBe(
      '/compare?models=acme%2Fgpt-x,acme%2Fvision',
    );
  });
});

describe('model comparison', () => {
  it('puts the models named in the address side by side with one calculator', async () => {
    window.history.replaceState(null, '', '/compare?models=acme%2Fgpt-x,acme%2Fcheap');
    answers = {
      '/portal/models/compare': {
        models: [
          model('acme/gpt-x'),
          model('acme/cheap', {
            price: { inputPerMTok: '0.30000000', outputPerMTok: '1.20000000' },
          }),
        ],
      },
    };
    show(<ComparePage />);
    expect(await screen.findByRole('columnheader', { name: 'acme/cheap' })).toBeTruthy();
    expect(requests[0]?.url).toBe(
      '/api/v1/portal/models/compare?slugs=acme%2Fgpt-x%2Cacme%2Fcheap',
    );
    expect(screen.getByTestId('cost-acme/gpt-x').textContent).toBe('$90.00');
    expect(screen.getByTestId('cost-acme/cheap').textContent).toBe('$9.00');
  });
});
