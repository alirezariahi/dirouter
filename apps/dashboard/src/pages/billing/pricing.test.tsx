/** @vitest-environment jsdom */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, setupI18n } from '../../i18n';
import { multiplyUsd } from '../../lib/billing';
import { resetSessionForTests } from '../../lib/session';
import PricingPage from './pricing';
import { ALL_BILLING, type Call, member, mockApi, renderPage, stubMatchMedia } from './test-kit';

stubMatchMedia();

const MODEL = {
  id: 'mdl_1',
  slug: 'mock/small',
  displayName: null,
  enabled: true,
  pricing: { inputPerMTok: '2', outputPerMTok: '8' },
  isPublic: false,
  sale: { multiplier: '1', perRequestUsd: null, cacheMultiplier: '0' },
};

function routes() {
  const state = { model: { ...MODEL }, groups: [] as Record<string, unknown>[] };
  return (call: Call) => {
    const p = call.path;
    if (p === '/orgs/org_p/models') return { status: 200, body: [state.model] };
    if (p === '/orgs/org_p/models/mdl_1' && call.method === 'PATCH') {
      const body = call.body as { isPublic: boolean; sale: typeof MODEL.sale };
      state.model = { ...state.model, isPublic: body.isPublic, sale: { ...body.sale } };
      return { status: 200, body: state.model };
    }
    if (p === '/orgs/org_p/billing/groups' && call.method === 'GET')
      return { status: 200, body: state.groups };
    if (p === '/orgs/org_p/billing/groups' && call.method === 'POST') {
      state.groups.push({
        id: 'cgr_1',
        name: call.body?.name,
        multiplier: `${String(call.body?.multiplier)}0000000`,
        description: null,
        organizations: 0,
      });
      return { status: 201, body: state.groups[0] };
    }
    if (p === '/orgs/org_p/billing/groups/cgr_1' && call.method === 'PATCH') {
      state.groups = state.groups.map((g) => ({ ...g, multiplier: call.body?.multiplier }));
      return { status: 200, body: state.groups[0] };
    }
    if (p === '/orgs/org_p/billing/groups/cgr_1' && call.method === 'DELETE') {
      state.groups = [];
      return { status: 204 };
    }
    if (p === '/orgs/org_p/billing/wallets')
      return {
        status: 200,
        body: [
          {
            organizationId: 'org_a',
            name: 'Acme',
            slug: 'acme',
            prepaid: true,
            walletId: 'w',
            balanceUsd: '1.00000000',
            customerGroupId: null,
          },
        ],
      };
    if (p === '/orgs/org_p/billing/wallets/org_a/group')
      return { status: 200, body: { organizationId: 'org_a', ...call.body } };
    return undefined;
  };
}

describe('billing pricing (card 25.2)', () => {
  beforeEach(async () => {
    resetSessionForTests();
    setupI18n('en');
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('a new multiplier and publishing are saved on the model for the next request', async () => {
    const calls = mockApi(routes());
    await renderPage(PricingPage);
    const row = (await screen.findAllByTestId('model-price-row'))[0] as HTMLElement;
    const r = within(row);
    expect(r.getByTestId('sale-price').textContent).toBe('2 / 8');
    fireEvent.change(r.getByLabelText('Multiplier of mock/small'), { target: { value: '1.5' } });
    // The preview is the gateway's own arithmetic (cost × multiplier, 8 decimals).
    expect(r.getByTestId('sale-price').textContent).toBe('3 / 12');
    fireEvent.click(r.getByRole('checkbox', { name: 'Publish mock/small in the marketplace' }));
    fireEvent.click(r.getByRole('button', { name: 'Save price of mock/small' }));
    expect(await r.findByText('Saved; applies from the next request.')).toBeTruthy();
    expect(calls.find((c) => c.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: '/orgs/org_p/models/mdl_1',
      query: {},
      body: {
        isPublic: true,
        sale: { multiplier: '1.5', perRequestUsd: null, cacheMultiplier: '0' },
      },
    });
    expect(r.getByText('Published')).toBeTruthy();
  });

  it('a fixed price per request replaces the token price; a bad multiplier is refused locally', async () => {
    const calls = mockApi(routes());
    await renderPage(PricingPage);
    const row = within((await screen.findAllByTestId('model-price-row'))[0] as HTMLElement);
    fireEvent.change(row.getByLabelText('Fixed price of mock/small'), {
      target: { value: '0.04' },
    });
    expect(row.getByTestId('sale-price').textContent).toContain('per request');
    fireEvent.change(row.getByLabelText('Multiplier of mock/small'), { target: { value: '-1' } });
    fireEvent.click(row.getByRole('button', { name: 'Save price of mock/small' }));
    expect(
      row.getByText('The multiplier is a non-negative number with at most 8 decimals.'),
    ).toBeTruthy();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('creates, changes and deletes a customer group and assigns customers to it', async () => {
    const calls = mockApi(routes());
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await renderPage(PricingPage);
    const form = await screen.findByRole('form', { name: 'New group' });
    fireEvent.change(within(form).getByLabelText('Group name'), { target: { value: 'Resellers' } });
    fireEvent.change(within(form).getByLabelText('Multiplier'), { target: { value: '0.8' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add group' }));
    const row = await screen.findByTestId('group-row');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'Resellers',
      multiplier: '0.8',
    });

    fireEvent.change(within(row).getByLabelText('Multiplier of group Resellers'), {
      target: { value: '0.75' },
    });
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ multiplier: '0.75' });
    });

    const select = await screen.findByLabelText('Group of Acme');
    await within(select).findByRole('option', { name: /Resellers/ });
    fireEvent.change(select, { target: { value: 'cgr_1' } });
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ customerGroupId: 'cgr_1' });
    });

    fireEvent.click(
      within(screen.getByTestId('group-row')).getByRole('button', { name: 'Remove' }),
    );
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'DELETE')?.path).toBe(
        '/orgs/org_p/billing/groups/cgr_1',
      );
    });
  });

  it('tiers and a price expression are previewed with the API and saved on the model (card 35.6)', async () => {
    const base = routes();
    const calls = mockApi((call) => {
      if (call.path === '/orgs/org_p/models/mdl_1/sale-preview')
        return {
          status: 200,
          body: {
            costUsd: '0.60000000',
            listUsd: '1.20000000',
            chargeUsd: '1.20000000',
            profitUsd: '0.60000000',
            marginPercent: 50,
            contextTier: 200000,
            expressionApplied: false,
            belowCost: false,
          },
        };
      return base(call);
    });
    await renderPage(PricingPage);
    const rules = within((await screen.findAllByTestId('sale-rules'))[0] as HTMLElement);
    fireEvent.click(rules.getByRole('button', { name: 'Add tier' }));
    // A tier without a threshold is refused before any request.
    fireEvent.click(rules.getByRole('button', { name: 'Calculate' }));
    expect(rules.getByRole('alert').textContent).toContain('positive whole number');
    expect(calls.some((c) => c.path.endsWith('/sale-preview'))).toBe(false);
    fireEvent.change(rules.getByLabelText('Input token threshold of tier 1'), {
      target: { value: '200000' },
    });
    fireEvent.change(rules.getByLabelText('Multiplier of tier 1'), { target: { value: '2' } });
    fireEvent.change(rules.getByLabelText('Input tokens'), { target: { value: '300000' } });
    fireEvent.change(rules.getByLabelText('Output tokens'), { target: { value: '0' } });
    fireEvent.click(rules.getByRole('button', { name: 'Calculate' }));
    const preview = await rules.findByTestId('sale-preview');
    expect(preview.textContent).toContain('1.2');
    expect(preview.textContent).toContain('the tier above 200000 tokens');
    const sale = {
      contextTiers: [{ aboveInputTokens: 200000, multiplier: '2' }],
      expression: null,
    };
    expect(calls.find((c) => c.path.endsWith('/sale-preview'))?.body).toEqual({
      sale,
      usage: { inputTokens: 300000, outputTokens: 0 },
    });
    fireEvent.change(rules.getByPlaceholderText('max(cost.usd * 1.3, 0.0005)'), {
      target: { value: 'max(price.usd, 0.001)' },
    });
    fireEvent.click(rules.getByRole('button', { name: 'Save tiers and expression' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        sale: { ...sale, expression: 'max(price.usd, 0.001)' },
      });
    });
  });

  it('what the API refuses about an expression is shown as it is', async () => {
    const base = routes();
    mockApi((call) => {
      if (call.method === 'PATCH')
        return {
          status: 422,
          body: {
            status: 422,
            code: 'validation_failed',
            detail: 'sale: price expression: the price would be negative (-1) for cost.usd=0',
          },
        };
      return base(call);
    });
    await renderPage(PricingPage);
    const rules = within((await screen.findAllByTestId('sale-rules'))[0] as HTMLElement);
    fireEvent.change(rules.getByPlaceholderText('max(cost.usd * 1.3, 0.0005)'), {
      target: { value: 'cost.usd - 1' },
    });
    fireEvent.click(rules.getByRole('button', { name: 'Save tiers and expression' }));
    expect((await rules.findByRole('alert')).textContent).toContain('negative');
  });

  it("a group's monthly volume tiers are saved as thresholds and multipliers", async () => {
    const base = routes();
    const calls = mockApi((call) => {
      if (call.path === '/orgs/org_p/billing/groups' && call.method === 'GET')
        return {
          status: 200,
          body: [
            {
              id: 'cgr_1',
              name: 'Volume',
              multiplier: '1.00000000',
              volumeTiers: [{ aboveMonthlyUsd: '100', multiplier: '0.95' }],
              description: null,
              organizations: 0,
            },
          ],
        };
      return base(call);
    });
    await renderPage(PricingPage);
    const row = within(await screen.findByTestId('group-row'));
    const field = row.getByLabelText('Monthly volume tiers of group Volume');
    expect((field as HTMLInputElement).value).toBe('100=0.95');
    fireEvent.change(field, { target: { value: '100=0.95, oops' } });
    expect(row.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true);
    fireEvent.change(field, { target: { value: '100=0.95, 1000=0.9' } });
    fireEvent.click(row.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        volumeTiers: [
          { aboveMonthlyUsd: '100', multiplier: '0.95' },
          { aboveMonthlyUsd: '1000', multiplier: '0.9' },
        ],
      });
    });
  });

  it('the operator switches customer keys on and sets the fee (card 35.8)', async () => {
    const base = routes();
    let stored = { enabled: false, feePercent: '5' };
    const calls = mockApi((call) => {
      if (call.path === '/orgs/org_p/billing/byok') {
        if (call.method === 'PUT') stored = call.body as typeof stored;
        return { status: 200, body: { ...stored, keys: 3, customers: 2 } };
      }
      return base(call);
    });
    await renderPage(PricingPage);
    const section = within(await screen.findByTestId('byok-settings'));
    expect(await section.findByText('3 keys from 2 customers')).toBeTruthy();
    const save = section.getByRole('button', { name: 'Save' });
    expect(save.matches(':disabled')).toBe(true);
    fireEvent.click(
      section.getByRole('checkbox', { name: 'Customers may register their own keys' }),
    );
    fireEvent.change(section.getByLabelText('Fee (% of the normal price)'), {
      target: { value: '120' },
    });
    expect(save.matches(':disabled')).toBe(true);
    fireEvent.change(section.getByLabelText('Fee (% of the normal price)'), {
      target: { value: '7.5' },
    });
    fireEvent.click(save);
    expect(await screen.findByText('Saved; applies with the next snapshot.')).toBeTruthy();
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
      path: '/orgs/org_p/billing/byok',
      body: { enabled: true, feePercent: '7.5' },
    });
  });

  it('model prices stay read-only without models:write', async () => {
    mockApi(routes(), member({ role: 'MEMBER', permissions: ALL_BILLING }));
    await renderPage(PricingPage);
    const row = within((await screen.findAllByTestId('model-price-row'))[0] as HTMLElement);
    expect(row.getByLabelText('Multiplier of mock/small').matches(':disabled')).toBe(true);
    expect(screen.getByText('Saving a model price also needs models:write.')).toBeTruthy();
  });

  it('multiplies like the gateway: half up at 8 decimals', () => {
    expect(multiplyUsd('0.00000003', '0.5')).toBe('0.00000002');
    expect(multiplyUsd('2', '1.3')).toBe('2.60000000');
    expect(multiplyUsd('1.23456789', '3')).toBe('3.70370367');
  });
});
