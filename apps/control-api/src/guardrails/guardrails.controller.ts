import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, ApiZodQuery, JsonObjectSchema, ZodPipe } from '../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { GuardrailsService, previewGuardrail } from './guardrails.service.js';

const Type = z.enum([
  'regex',
  'keyword',
  'pii',
  'secret',
  'json_schema',
  'max_input_tokens',
  'prompt_injection',
  'moderation',
  'external',
  'webhook',
  'judge',
  'topic',
]);
const Action = z.enum(['block', 'redact', 'flag']);
const Mode = z.enum(['enforce', 'monitor']);
export const GuardrailBody = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean().optional(),
  /** `tool_call`, `tool_result`, `tools` and `all` are the tool stages of card 39.3. */
  stage: z
    .enum(['request', 'response', 'both', 'tool_call', 'tool_result', 'tools', 'all'])
    .optional(),
  type: Type,
  action: Action.optional(),
  /** `monitor` records hits and changes nothing (card 39.4). */
  mode: Mode.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  message: z.string().max(500).optional(),
  virtualKeyId: z.string().optional(),
  projectId: z.string().optional(),
  /** A platform baseline policy (card 39.4); the platform organization only. */
  baseline: z.boolean().optional(),
  /**
   * Credential of an external service or signing secret of a webhook (cards 39.1 and 39.2):
   * write-only, stored encrypted; `""` removes it.
   */
  secret: z.string().max(16_384).optional(),
});
/** A tenant's stricter setting of a baseline policy (card 39.4). */
const TightenBody = z
  .object({ action: Action.optional(), mode: z.literal('enforce').optional() })
  .refine((v) => v.action !== undefined || v.mode !== undefined, 'action or mode is required');
const StatsQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  scope: z.enum(['organization', 'baseline']).default('organization'),
});
const GuardrailPatch = GuardrailBody.partial().refine(
  (value) => Object.keys(value).length > 0,
  'at least one field is required',
);
/** Preview input is bounded: the pattern is capped in regex-safety.ts and the text here. */
const TestBody = GuardrailBody.pick({ type: true, config: true, action: true }).extend({
  text: z.string().max(10_000),
});

@ApiTags('guardrails')
@ApiBearerAuth()
@Controller('orgs/:orgId/guardrails')
@UseGuards(AccessGuard, OrgGuard)
export class GuardrailsController {
  constructor(@Inject(GuardrailsService) private readonly service: GuardrailsService) {}

  @Get()
  @RequirePermission('guardrails:read')
  @ApiZodOk(z.array(z.record(z.string(), z.unknown())))
  list(@Org() org: OrgContext) {
    return this.service.list(org);
  }

  @Post()
  @RequirePermission('guardrails:write')
  @ApiZodBody(GuardrailBody)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(GuardrailBody)) body: z.infer<typeof GuardrailBody>,
  ) {
    return this.service.create(org, body);
  }

  @Patch(':id')
  @RequirePermission('guardrails:write')
  @ApiZodBody(GuardrailPatch)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(GuardrailPatch)) body: z.infer<typeof GuardrailPatch>,
  ) {
    return this.service.update(org, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('guardrails:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.service.remove(org, id);
  }

  /** Hit statistics (card 39.4): per policy, per stage and per day, from the gateway's counters. */
  @Get('stats')
  @RequirePermission('guardrails:read')
  @ApiZodQuery(StatsQuery)
  @ApiZodOk(JsonObjectSchema)
  stats(@Org() org: OrgContext, @Query(new ZodPipe(StatsQuery)) query: z.infer<typeof StatsQuery>) {
    return this.service.stats(org, query.days, query.scope);
  }

  /** Makes a platform baseline policy stricter for this organization; never weaker (card 39.4). */
  @Post(':id/tighten')
  @HttpCode(200)
  @RequirePermission('guardrails:write')
  @ApiZodBody(TightenBody)
  @ApiZodOk(JsonObjectSchema)
  tighten(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(TightenBody)) body: z.infer<typeof TightenBody>,
  ) {
    return this.service.tighten(org, id, body);
  }

  /** Back to the baseline as the operator set it. */
  @Delete(':id/tighten')
  @HttpCode(204)
  @RequirePermission('guardrails:write')
  @ApiNoContentResponse()
  async untighten(@Org() org: OrgContext, @Param('id') id: string) {
    await this.service.loosenToBaseline(org, id);
  }

  /**
   * Live preview before saving (card 15.2); no policy is persisted. It executes a caller-supplied
   * pattern on the server, so it needs the same permission as saving a policy.
   */
  @Post('test')
  @HttpCode(200)
  @RequirePermission('guardrails:write')
  @ApiZodBody(TestBody)
  @ApiZodOk(JsonObjectSchema)
  test(@Body(new ZodPipe(TestBody)) body: z.infer<typeof TestBody>) {
    return previewGuardrail(
      {
        name: 'preview',
        type: body.type,
        config: body.config,
        ...(body.action ? { action: body.action } : {}),
      },
      body.text,
    );
  }
}
