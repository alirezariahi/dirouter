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
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { PlatformGuard } from '../billing/platform.guard.js';
import { ApiZodBody, ApiZodOk, ZodPipe } from '../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { ByokService, ByokSettings } from './byok.service.js';

const Secret = z.string().min(8).max(4_000);
const BaseUrl = z.url().max(500);
export const CustomerKeyBody = z.object({
  /** The platform provider the key is for (from `GET byok`). */
  providerId: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(100).optional(),
  /** The provider API key; stored encrypted and never returned. */
  secret: Secret,
  /** The customer's own endpoint; public addresses only. */
  baseUrl: BaseUrl.nullable().optional(),
  /** Serve from the platform's capacity, at the normal price, when the key fails. */
  fallback: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
const CustomerKeyPatch = CustomerKeyBody.omit({ providerId: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'empty patch');

const KeyView = z.object({
  id: z.string(),
  providerId: z.string(),
  provider: z.object({ slug: z.string(), name: z.string() }).nullable(),
  name: z.string(),
  /** Masked: `••••` and the last four characters. */
  secret: z.string(),
  baseUrl: z.string().nullable(),
  enabled: z.boolean(),
  fallback: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const Overview = z.object({
  enabled: z.boolean(),
  feePercent: z.string(),
  providers: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      type: z.string(),
      models: z.array(z.string()),
    }),
  ),
  keys: z.array(KeyView),
});
const AdminView = z.object({
  enabled: z.boolean(),
  feePercent: z.string(),
  keys: z.int(),
  customers: z.int(),
});

/** A customer organization's own provider keys (BYOK, card 35.8). */
@ApiTags('byok')
@ApiBearerAuth()
@Controller('orgs/:orgId/byok')
@UseGuards(AccessGuard, OrgGuard)
export class ByokController {
  constructor(@Inject(ByokService) private readonly byok: ByokService) {}

  @Get()
  @RequirePermission('providers:read')
  @ApiZodOk(Overview, 'Whether BYOK is on, the fee, the providers on offer and own keys')
  overview(@Org() org: OrgContext) {
    return this.byok.overview(org);
  }

  @Post('keys')
  @RequirePermission('providers:write')
  @ApiZodBody(CustomerKeyBody)
  @ApiZodOk(KeyView)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(CustomerKeyBody)) body: z.infer<typeof CustomerKeyBody>,
  ) {
    return this.byok.create(org, body);
  }

  @Patch('keys/:id')
  @RequirePermission('providers:write')
  @ApiZodBody(CustomerKeyPatch)
  @ApiZodOk(KeyView)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(CustomerKeyPatch)) body: z.infer<typeof CustomerKeyPatch>,
  ) {
    return this.byok.update(org, id, body);
  }

  @Delete('keys/:id')
  @HttpCode(204)
  @RequirePermission('providers:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.byok.remove(org, id);
  }
}

/** Operator: whether customers may bring keys, and the fee (card 35.8). */
@ApiTags('byok')
@ApiBearerAuth()
@Controller('orgs/:orgId/billing/byok')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class ByokAdminController {
  constructor(@Inject(ByokService) private readonly byok: ByokService) {}

  @Get()
  @RequirePermission('billing:read')
  @ApiZodOk(AdminView)
  get() {
    return this.byok.adminView();
  }

  @Put()
  @RequirePermission('billing:write')
  @ApiZodBody(ByokSettings)
  @ApiZodOk(AdminView)
  put(@Org() org: OrgContext, @Body(new ZodPipe(ByokSettings)) body: z.input<typeof ByokSettings>) {
    return this.byok.putSettings(org, body);
  }
}
