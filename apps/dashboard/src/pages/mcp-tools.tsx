/**
 * MCP tool controls (epic 38): virtual servers with curated toolsets (card 38.2), tool access
 * policies with a log-only mode and the approval effect (cards 38.4 and 38.5), per-tool limits and
 * prices (card 38.6) and what the priced tools cost.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ToolCostsSection } from '../components/mcp/tool-costs';
import { PageHeader, Section, selectClass, textareaClass } from '../components/s2/common';
import { Button } from '../components/ui/button';
import { Field, FormError } from '../components/ui/field';
import { Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import type { SubmitEvent } from '../lib/form';
import { formatToolset, idList, parseToolset, type VirtualTool } from '../lib/mcp-controls';
import { listOf } from '../lib/s2-format';
import { can, currentOrg, useSession } from '../lib/session';

interface Server {
  id: string;
  slug: string;
  transport: string;
}
interface VirtualServer {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  enabled: boolean;
  endpoint: string;
  tools: VirtualTool[];
  teamIds: string[];
  projectIds: string[];
  keyIds: string[];
}
type Effect = 'allow' | 'deny' | 'approval';
type Mode = 'enforce' | 'log_only';
interface Policy {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  mode: Mode;
  effect: Effect;
  condition: string;
  message: string | null;
  approvalTimeoutSeconds: number | null;
  approvalChannelIds: string[];
}
interface Limit {
  id: string;
  tool: string;
  keyId: string | null;
  perKey: boolean;
  requestsPerMinute: number | null;
  maxConcurrency: number | null;
  priceUsd: string | null;
}

const rowClass = 'flex flex-col gap-2 rounded-lg border border-border px-3 py-2 text-sm';
const smallButton = 'h-7 px-2 text-xs';

function useOrgBase() {
  const user = useSession();
  const org = currentOrg();
  return {
    org,
    base: `/orgs/${org?.id ?? ''}`,
    canWrite: can(
      user?.organizations.find((o) => o.id === org?.id),
      'mcp:write',
    ),
  };
}

// ───────────── Virtual servers (card 38.2) ─────────────

interface VsDraft {
  id?: string;
  name: string;
  slug: string;
  description: string;
  tools: string;
  teamIds: string;
  projectIds: string;
  keyIds: string;
}
const EMPTY_VS: VsDraft = {
  name: '',
  slug: '',
  description: '',
  tools: '',
  teamIds: '',
  projectIds: '',
  keyIds: '',
};

function VirtualServers({ servers }: { servers: Server[] }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { org, base, canWrite } = useOrgBase();
  const [draft, setDraft] = useState<VsDraft>(EMPTY_VS);
  const [formError, setFormError] = useState<string>();
  const list = useQuery({
    queryKey: ['mcp-virtual-servers', org?.id],
    queryFn: () => api<unknown>(`${base}/mcp/virtual-servers`),
    enabled: Boolean(org),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['mcp-virtual-servers', org?.id] });
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      draft.id
        ? api(`${base}/mcp/virtual-servers/${draft.id}`, { method: 'PATCH', body })
        : api(`${base}/mcp/virtual-servers`, { method: 'POST', body }),
    onSuccess: () => {
      setDraft(EMPTY_VS);
      void refresh();
    },
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`${base}/mcp/virtual-servers/${id}`, { method: 'PATCH', body }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`${base}/mcp/virtual-servers/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const mcpServers = servers.filter((s) => s.transport !== 'a2a');
  const items = listOf<VirtualServer>(list.data);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const tools = parseToolset(draft.tools, mcpServers);
    if ('badLine' in tools) {
      setFormError(t('mcpControls.virtual.badLine', { line: tools.badLine }));
      return;
    }
    setFormError(undefined);
    save.mutate({
      name: draft.name,
      slug: draft.slug,
      description: draft.description || null,
      tools,
      teamIds: idList(draft.teamIds),
      projectIds: idList(draft.projectIds),
      keyIds: idList(draft.keyIds),
    });
  };
  const set = (key: keyof VsDraft, value: string) => {
    setDraft((old) => ({ ...old, [key]: value }));
  };

  return (
    <Section title={t('mcpControls.virtual.title')} help={t('mcpControls.virtual.help')}>
      <FormError
        message={
          (list.error ?? patch.error ?? remove.error)
            ? errorMessage(list.error ?? patch.error ?? remove.error, t)
            : undefined
        }
      />
      {list.isPending ? (
        <Loading />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">{t('mcpControls.virtual.empty')}</p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="virtual-servers">
          {items.map((vs) => {
            const assigned = [...vs.teamIds, ...vs.projectIds, ...vs.keyIds];
            return (
              <li key={vs.id} className={rowClass} data-testid="virtual-server">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">
                      {vs.name} <code className="text-xs text-muted">{vs.slug}</code>
                    </p>
                    <p className="text-xs text-muted">
                      {vs.enabled ? t('mcpControls.on') : t('mcpControls.off')} ·{' '}
                      {t('mcpControls.virtual.toolCount', { count: vs.tools.length })} ·{' '}
                      {t('mcpControls.virtual.endpoint')}: <code dir="ltr">{vs.endpoint}</code>
                    </p>
                    <p className="text-xs text-muted">
                      {assigned.length > 0 ? (
                        <bdi dir="ltr">{assigned.join(', ')}</bdi>
                      ) : (
                        t('mcpControls.virtual.everyone')
                      )}
                    </p>
                  </div>
                  {canWrite ? (
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        variant="outline"
                        className={smallButton}
                        onClick={() => {
                          setDraft({
                            id: vs.id,
                            name: vs.name,
                            slug: vs.slug,
                            description: vs.description ?? '',
                            tools: formatToolset(vs.tools, mcpServers),
                            teamIds: vs.teamIds.join(', '),
                            projectIds: vs.projectIds.join(', '),
                            keyIds: vs.keyIds.join(', '),
                          });
                        }}
                      >
                        {t('mcpControls.edit')}
                      </Button>
                      <Button
                        variant="outline"
                        className={smallButton}
                        onClick={() => {
                          patch.mutate({ id: vs.id, body: { enabled: !vs.enabled } });
                        }}
                      >
                        {vs.enabled ? t('mcpControls.disable') : t('mcpControls.enable')}
                      </Button>
                      <Button
                        variant="outline"
                        className={smallButton}
                        onClick={() => {
                          remove.mutate(vs.id);
                        }}
                      >
                        {t('mcpControls.remove')}
                      </Button>
                    </div>
                  ) : null}
                </div>
                <ul className="flex flex-col gap-0.5 text-xs">
                  {vs.tools.map((tool) => (
                    <li key={`${tool.serverId}:${tool.tool}`}>
                      <code dir="ltr">
                        {formatToolset([{ ...tool, description: '' }], mcpServers)}
                      </code>
                      {tool.description ? (
                        <span className="text-muted"> — {tool.description}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
      {canWrite ? (
        <form className="flex flex-col gap-3" onSubmit={submit} data-testid="virtual-server-form">
          <h3 className="text-sm font-medium">
            {draft.id
              ? t('mcpControls.virtual.editTitle', { name: draft.name })
              : t('mcpControls.virtual.add')}
          </h3>
          <FormError
            message={formError ?? (save.error ? errorMessage(save.error, t) : undefined)}
          />
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              name="vs-name"
              label={t('mcpControls.virtual.name')}
              required
              value={draft.name}
              onChange={(e) => {
                set('name', e.target.value);
              }}
            />
            <Field
              name="vs-slug"
              label={t('mcpControls.virtual.slug')}
              required
              pattern="[a-z0-9][a-z0-9-]{0,40}"
              dir="ltr"
              value={draft.slug}
              onChange={(e) => {
                set('slug', e.target.value);
              }}
            />
            <Field
              name="vs-description"
              label={t('mcpControls.virtual.description')}
              value={draft.description}
              onChange={(e) => {
                set('description', e.target.value);
              }}
            />
          </div>
          <label htmlFor="vs-tools" className="flex flex-col gap-1.5 text-sm">
            <span className="text-[13px] font-medium text-fg-2">
              {t('mcpControls.virtual.tools')}
            </span>
            <textarea
              id="vs-tools"
              dir="ltr"
              className={textareaClass}
              value={draft.tools}
              onChange={(e) => {
                set('tools', e.target.value);
              }}
            />
            <span className="text-xs text-muted">{t('mcpControls.virtual.toolsHelp')}</span>
          </label>
          <div className="grid gap-3 md:grid-cols-3">
            {(['teamIds', 'projectIds', 'keyIds'] as const).map((field) => (
              <Field
                key={field}
                name={`vs-${field}`}
                label={t(`mcpControls.virtual.${field.replace('Ids', 's')}`)}
                placeholder={t('mcpControls.idsHelp')}
                dir="ltr"
                value={draft[field]}
                onChange={(e) => {
                  set(field, e.target.value);
                }}
              />
            ))}
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending}>
              {draft.id ? t('mcpControls.save') : t('mcpControls.create')}
            </Button>
            {draft.id ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDraft(EMPTY_VS);
                }}
              >
                {t('mcpControls.cancel')}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
    </Section>
  );
}

// ───────────── Policies (cards 38.4 and 38.5) ─────────────

interface PolicyDraft {
  id?: string;
  name: string;
  mode: Mode;
  effect: Effect;
  condition: string;
  message: string;
  timeout: string;
  channels: string;
}
const EMPTY_POLICY: PolicyDraft = {
  name: '',
  mode: 'enforce',
  effect: 'deny',
  condition: '',
  message: '',
  timeout: '300',
  channels: '',
};

interface Evaluation {
  effect: string;
  decidedBy: { id: string; name: string } | null;
  logOnly: { id: string; name: string; effect: string }[];
}

function Policies() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { org, base, canWrite } = useOrgBase();
  const [draft, setDraft] = useState<PolicyDraft>(EMPTY_POLICY);
  const [sample, setSample] = useState({ tool: '', role: 'member', args: '{}' });
  const [sampleError, setSampleError] = useState<string>();
  const list = useQuery({
    queryKey: ['mcp-policies', org?.id],
    queryFn: () => api<unknown>(`${base}/mcp/policies`),
    enabled: Boolean(org),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['mcp-policies', org?.id] });
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      draft.id
        ? api(`${base}/mcp/policies/${draft.id}`, { method: 'PATCH', body })
        : api(`${base}/mcp/policies`, { method: 'POST', body }),
    onSuccess: () => {
      setDraft(EMPTY_POLICY);
      void refresh();
    },
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`${base}/mcp/policies/${id}`, { method: 'PATCH', body }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`${base}/mcp/policies/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const evaluate = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<Evaluation>(`${base}/mcp/policies/evaluate`, { method: 'POST', body }),
  });
  const items = listOf<Policy>(list.data);
  const set = <K extends keyof PolicyDraft>(key: K, value: PolicyDraft[K]) => {
    setDraft((old) => ({ ...old, [key]: value }));
  };
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    save.mutate({
      name: draft.name,
      mode: draft.mode,
      effect: draft.effect,
      condition: draft.condition,
      message: draft.message || null,
      ...(draft.effect === 'approval'
        ? {
            approvalTimeoutSeconds: Number(draft.timeout) || null,
            approvalChannelIds: idList(draft.channels),
          }
        : {}),
    });
  };
  const runSample = (event: SubmitEvent) => {
    event.preventDefault();
    let args: unknown;
    try {
      args = JSON.parse(sample.args || '{}');
    } catch {
      args = undefined;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      setSampleError(t('mcpControls.policies.badArgs'));
      return;
    }
    setSampleError(undefined);
    evaluate.mutate({ identity: { role: sample.role }, tool: { name: sample.tool, args } });
  };
  const result = evaluate.data;

  return (
    <Section title={t('mcpControls.policies.title')} help={t('mcpControls.policies.help')}>
      <FormError
        message={
          (list.error ?? patch.error ?? remove.error)
            ? errorMessage(list.error ?? patch.error ?? remove.error, t)
            : undefined
        }
      />
      {list.isPending ? (
        <Loading />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">{t('mcpControls.policies.empty')}</p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="tool-policies">
          {items.map((p) => (
            <li key={p.id} className={rowClass} data-testid="tool-policy">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium">
                    {p.name}{' '}
                    <span className="text-xs text-muted">
                      #{p.priority} · {t(`mcpControls.policies.effects.${p.effect}`)} ·{' '}
                      {t(`mcpControls.policies.modes.${p.mode}`)}
                      {p.enabled ? '' : ` · ${t('mcpControls.off')}`}
                    </span>
                  </p>
                  <code className="text-xs" dir="ltr">
                    {p.condition}
                  </code>
                </div>
                {canWrite ? (
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      variant="outline"
                      className={smallButton}
                      onClick={() => {
                        patch.mutate({
                          id: p.id,
                          body: { mode: p.mode === 'enforce' ? 'log_only' : 'enforce' },
                        });
                      }}
                    >
                      {t(
                        `mcpControls.policies.modes.${p.mode === 'enforce' ? 'log_only' : 'enforce'}`,
                      )}
                    </Button>
                    <Button
                      variant="outline"
                      className={smallButton}
                      onClick={() => {
                        setDraft({
                          id: p.id,
                          name: p.name,
                          mode: p.mode,
                          effect: p.effect,
                          condition: p.condition,
                          message: p.message ?? '',
                          timeout: String(p.approvalTimeoutSeconds ?? 300),
                          channels: p.approvalChannelIds.join(', '),
                        });
                      }}
                    >
                      {t('mcpControls.edit')}
                    </Button>
                    <Button
                      variant="outline"
                      className={smallButton}
                      onClick={() => {
                        patch.mutate({ id: p.id, body: { enabled: !p.enabled } });
                      }}
                    >
                      {p.enabled ? t('mcpControls.disable') : t('mcpControls.enable')}
                    </Button>
                    <Button
                      variant="outline"
                      className={smallButton}
                      onClick={() => {
                        remove.mutate(p.id);
                      }}
                    >
                      {t('mcpControls.remove')}
                    </Button>
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
        <form className="flex flex-col gap-3" onSubmit={submit} data-testid="policy-form">
          <h3 className="text-sm font-medium">{t('mcpControls.policies.add')}</h3>
          <FormError message={save.error ? errorMessage(save.error, t) : undefined} />
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              name="policy-name"
              label={t('mcpControls.policies.name')}
              required
              value={draft.name}
              onChange={(e) => {
                set('name', e.target.value);
              }}
            />
            <label htmlFor="policy-effect" className="flex flex-col gap-1.5 text-sm">
              <span className="text-[13px] font-medium text-fg-2">
                {t('mcpControls.policies.effect')}
              </span>
              <select
                id="policy-effect"
                className={selectClass}
                value={draft.effect}
                onChange={(e) => {
                  set('effect', e.target.value as Effect);
                }}
              >
                {(['deny', 'allow', 'approval'] as const).map((effect) => (
                  <option key={effect} value={effect}>
                    {t(`mcpControls.policies.effects.${effect}`)}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="policy-mode" className="flex flex-col gap-1.5 text-sm">
              <span className="text-[13px] font-medium text-fg-2">
                {t('mcpControls.policies.mode')}
              </span>
              <select
                id="policy-mode"
                className={selectClass}
                value={draft.mode}
                onChange={(e) => {
                  set('mode', e.target.value as Mode);
                }}
              >
                {(['enforce', 'log_only'] as const).map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`mcpControls.policies.modes.${mode}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label htmlFor="policy-condition" className="flex flex-col gap-1.5 text-sm">
            <span className="text-[13px] font-medium text-fg-2">
              {t('mcpControls.policies.condition')}
            </span>
            <textarea
              id="policy-condition"
              dir="ltr"
              required
              className={textareaClass}
              placeholder="tool.upstream.startsWith('delete') && identity.role != 'admin'"
              value={draft.condition}
              onChange={(e) => {
                set('condition', e.target.value);
              }}
            />
          </label>
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              name="policy-message"
              label={t('mcpControls.policies.message')}
              value={draft.message}
              onChange={(e) => {
                set('message', e.target.value);
              }}
            />
            {draft.effect === 'approval' ? (
              <>
                <Field
                  name="policy-timeout"
                  type="number"
                  min={10}
                  max={86400}
                  label={t('mcpControls.policies.timeout')}
                  value={draft.timeout}
                  onChange={(e) => {
                    set('timeout', e.target.value);
                  }}
                />
                <Field
                  name="policy-channels"
                  dir="ltr"
                  label={t('mcpControls.policies.channels')}
                  placeholder={t('mcpControls.idsHelp')}
                  value={draft.channels}
                  onChange={(e) => {
                    set('channels', e.target.value);
                  }}
                />
              </>
            ) : null}
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={save.isPending}>
              {draft.id ? t('mcpControls.save') : t('mcpControls.create')}
            </Button>
            {draft.id ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setDraft(EMPTY_POLICY);
                }}
              >
                {t('mcpControls.cancel')}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
      {canWrite ? (
        <form className="flex flex-col gap-3" onSubmit={runSample} data-testid="policy-try">
          <h3 className="text-sm font-medium">{t('mcpControls.policies.tryTitle')}</h3>
          <FormError
            message={sampleError ?? (evaluate.error ? errorMessage(evaluate.error, t) : undefined)}
          />
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              name="try-tool"
              dir="ltr"
              required
              label={t('mcpControls.policies.tryTool')}
              value={sample.tool}
              onChange={(e) => {
                setSample((old) => ({ ...old, tool: e.target.value }));
              }}
            />
            <label htmlFor="try-role" className="flex flex-col gap-1.5 text-sm">
              <span className="text-[13px] font-medium text-fg-2">
                {t('mcpControls.policies.tryRole')}
              </span>
              <select
                id="try-role"
                className={selectClass}
                value={sample.role}
                onChange={(e) => {
                  setSample((old) => ({ ...old, role: e.target.value }));
                }}
              >
                {['owner', 'admin', 'member', 'viewer'].map((role) => (
                  <option key={role} value={role}>
                    {role}
                  </option>
                ))}
              </select>
            </label>
            <Field
              name="try-args"
              dir="ltr"
              label={t('mcpControls.policies.tryArgs')}
              value={sample.args}
              onChange={(e) => {
                setSample((old) => ({ ...old, args: e.target.value }));
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" variant="outline" disabled={evaluate.isPending}>
              {t('mcpControls.policies.tryRun')}
            </Button>
            {result ? (
              <p className="text-sm" data-testid="policy-try-result">
                {t('mcpControls.policies.tryResult', {
                  effect: t(`mcpControls.policies.effects.${result.effect as Effect}`),
                })}
                {result.decidedBy
                  ? ` · ${t('mcpControls.policies.decidedBy', { name: result.decidedBy.name })}`
                  : ''}
                {result.logOnly.length > 0
                  ? ` · ${t('mcpControls.policies.logOnlyMatches', {
                      names: result.logOnly.map((p) => p.name).join(', '),
                    })}`
                  : ''}
              </p>
            ) : null}
          </div>
        </form>
      ) : null}
    </Section>
  );
}

// ───────────── Limits and prices (card 38.6) ─────────────

interface LimitDraft {
  tool: string;
  keyId: string;
  perKey: boolean;
  rpm: string;
  concurrency: string;
  price: string;
}
const EMPTY_LIMIT: LimitDraft = {
  tool: '',
  keyId: '',
  perKey: true,
  rpm: '',
  concurrency: '',
  price: '',
};

function Limits() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { org, base, canWrite } = useOrgBase();
  const [draft, setDraft] = useState<LimitDraft>(EMPTY_LIMIT);
  const list = useQuery({
    queryKey: ['mcp-tool-limits', org?.id],
    queryFn: () => api<unknown>(`${base}/mcp/tool-limits`),
    enabled: Boolean(org),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['mcp-tool-limits', org?.id] });
  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`${base}/mcp/tool-limits`, { method: 'POST', body }),
    onSuccess: () => {
      setDraft(EMPTY_LIMIT);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`${base}/mcp/tool-limits/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const items = listOf<Limit>(list.data);
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    create.mutate({
      tool: draft.tool,
      ...(draft.keyId ? { keyId: draft.keyId } : {}),
      perKey: draft.perKey,
      ...(draft.rpm ? { requestsPerMinute: Number(draft.rpm) } : {}),
      ...(draft.concurrency ? { maxConcurrency: Number(draft.concurrency) } : {}),
      ...(draft.price ? { priceUsd: draft.price } : {}),
    });
  };
  return (
    <Section title={t('mcpControls.limits.title')} help={t('mcpControls.limits.help')}>
      <FormError
        message={
          (list.error ?? remove.error) ? errorMessage(list.error ?? remove.error, t) : undefined
        }
      />
      {list.isPending ? (
        <Loading />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">{t('mcpControls.limits.empty')}</p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="tool-limits">
          {items.map((l) => (
            <li
              key={l.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm"
              data-testid="tool-limit"
            >
              <span>
                <code dir="ltr">{l.tool}</code>
                {l.keyId ? (
                  <span className="text-xs text-muted">
                    {' '}
                    · <bdi dir="ltr">{l.keyId}</bdi>
                  </span>
                ) : null}
                <span className="text-xs text-muted">
                  {' '}
                  · {l.perKey ? t('mcpControls.limits.perKey') : t('mcpControls.limits.shared')}
                  {l.requestsPerMinute
                    ? ` · ${t('mcpControls.limits.rpm')}: ${String(l.requestsPerMinute)}`
                    : ''}
                  {l.maxConcurrency
                    ? ` · ${t('mcpControls.limits.concurrency')}: ${String(l.maxConcurrency)}`
                    : ''}
                  {l.priceUsd ? ` · $${l.priceUsd}` : ''}
                </span>
              </span>
              {canWrite ? (
                <Button
                  variant="outline"
                  className={smallButton}
                  onClick={() => {
                    remove.mutate(l.id);
                  }}
                >
                  {t('mcpControls.remove')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
        <form className="flex flex-col gap-3" onSubmit={submit} data-testid="limit-form">
          <h3 className="text-sm font-medium">{t('mcpControls.limits.add')}</h3>
          <FormError message={create.error ? errorMessage(create.error, t) : undefined} />
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              name="limit-tool"
              dir="ltr"
              required
              label={t('mcpControls.limits.tool')}
              value={draft.tool}
              onChange={(e) => {
                setDraft((old) => ({ ...old, tool: e.target.value }));
              }}
            />
            <Field
              name="limit-key"
              dir="ltr"
              label={t('mcpControls.limits.key')}
              value={draft.keyId}
              onChange={(e) => {
                setDraft((old) => ({ ...old, keyId: e.target.value }));
              }}
            />
            <label className="flex items-center gap-2 self-end text-sm">
              <input
                type="checkbox"
                className="size-4 accent-brand"
                checked={draft.perKey}
                onChange={(e) => {
                  setDraft((old) => ({ ...old, perKey: e.target.checked }));
                }}
              />
              {t('mcpControls.limits.perKey')}
            </label>
            <Field
              name="limit-rpm"
              type="number"
              min={1}
              label={t('mcpControls.limits.rpm')}
              value={draft.rpm}
              onChange={(e) => {
                setDraft((old) => ({ ...old, rpm: e.target.value }));
              }}
            />
            <Field
              name="limit-concurrency"
              type="number"
              min={1}
              label={t('mcpControls.limits.concurrency')}
              value={draft.concurrency}
              onChange={(e) => {
                setDraft((old) => ({ ...old, concurrency: e.target.value }));
              }}
            />
            <Field
              name="limit-price"
              dir="ltr"
              inputMode="decimal"
              pattern="\d{1,10}(\.\d{1,8})?"
              label={t('mcpControls.limits.price')}
              value={draft.price}
              onChange={(e) => {
                setDraft((old) => ({ ...old, price: e.target.value }));
              }}
            />
          </div>
          <div>
            <Button type="submit" disabled={create.isPending}>
              {t('mcpControls.create')}
            </Button>
          </div>
        </form>
      ) : null}
    </Section>
  );
}

export default function McpToolsPage() {
  const { t } = useTranslation();
  const { org, base, canWrite } = useOrgBase();
  const servers = useQuery({
    queryKey: ['mcp-servers', org?.id],
    queryFn: () => api<unknown>(`${base}/mcp/servers`),
    enabled: Boolean(org),
  });
  return (
    <section className="enter flex flex-col gap-6" data-testid="mcp-tools-page">
      <PageHeader title={t('mcpControls.title')} subtitle={t('mcpControls.subtitle')} />
      {canWrite ? null : <p className="text-sm text-muted">{t('mcpControls.readOnly')}</p>}
      <VirtualServers servers={listOf<Server>(servers.data)} />
      <Policies />
      <Limits />
      <ToolCostsSection />
    </section>
  );
}
