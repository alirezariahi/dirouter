import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, ApiZodQuery, JsonObjectSchema, ZodPipe } from '../../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../../rbac/org.guard.js';
import { PlatformGuard } from '../platform.guard.js';
import { DISPLAY_CURRENCIES, FxService } from './fx.service.js';

const CurrencyBody = z.object({ displayCurrency: z.enum(DISPLAY_CURRENCIES) });
const RefreshQuery = z.object({
  /** Accept a rate far from the last one (the operator confirms the jump is real). */
  acceptAnyChange: z.enum(['true', 'false']).optional(),
});

/** The currency an organization sees amounts in, and the rate used to show them (card 35.3). */
@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/wallet')
@UseGuards(AccessGuard, OrgGuard)
export class DisplayCurrencyController {
  constructor(@Inject(FxService) private readonly fx: FxService) {}

  @Get('currency')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonObjectSchema)
  get(@Org() org: OrgContext) {
    return this.fx.displayCurrency(org.organizationId);
  }

  @Put('currency')
  @RequirePermission('billing:write')
  @ApiZodBody(CurrencyBody)
  @ApiZodOk(JsonObjectSchema)
  put(@Org() org: OrgContext, @Body(new ZodPipe(CurrencyBody)) body: z.infer<typeof CurrencyBody>) {
    return this.fx.setDisplayCurrency(org, body.displayCurrency);
  }
}

/** The rate for visitors of the public model market; carries no tenant data. */
@ApiTags('portal')
@Controller('portal')
export class PublicFxController {
  constructor(@Inject(FxService) private readonly fx: FxService) {}

  @Get('fx-rate')
  @ApiZodOk(JsonObjectSchema)
  rate() {
    return this.fx.publicRate();
  }
}

/** Operator: the rate in force, the source's history and a manual refresh. */
@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/billing')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class FxAdminController {
  constructor(@Inject(FxService) private readonly fx: FxService) {}

  @Get('fx-rate')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonObjectSchema)
  status() {
    return this.fx.status();
  }

  @Post('fx-rate/refresh')
  @HttpCode(200)
  @RequirePermission('billing:write')
  @ApiZodQuery(RefreshQuery)
  @ApiZodOk(JsonObjectSchema)
  async refresh(@Query(new ZodPipe(RefreshQuery)) q: z.infer<typeof RefreshQuery>) {
    const result = await this.fx.refresh({ acceptAnyChange: q.acceptAnyChange === 'true' });
    return { result, ...(await this.fx.status()) };
  }
}
