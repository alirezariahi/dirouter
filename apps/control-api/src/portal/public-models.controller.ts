import {
  PublicModelCompare,
  PublicModelDetail,
  PublicModelList,
} from '@dirouter/contracts/public-models';
import { Controller, Get, Header, Inject, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { ApiZodOk, ApiZodQuery, ZodPipe } from '../common/zod.js';
import { PUBLIC_CACHE_CONTROL, PublicRateLimitGuard } from './public-access.js';
import { COMPARE_LIMIT, MODEL_SORTS, PublicModelsService } from './public-models.service.js';

const Slug = z.string().trim().min(1).max(200);
const List = z.string().trim().max(1000).optional();
export const ModelsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  /** Comma-separated; every capability must be present. */
  capabilities: List,
  provider: z.string().trim().max(50).optional(),
  maxInputPrice: z.coerce.number().nonnegative().optional(),
  minContext: z.coerce.number().int().nonnegative().optional(),
  sort: z.enum(MODEL_SORTS).optional(),
});
const CompareQuery = z.object({ slugs: z.string().trim().min(1).max(1000) });
const DetailQuery = z.object({ slug: Slug });

const split = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * Public model pages (card 36.1): no session, rate limited per client address, cached for a short
 * time. The model name is a query parameter because it contains a slash (`openai/gpt-4.1`).
 */
@ApiTags('portal')
@Controller('portal')
@UseGuards(PublicRateLimitGuard)
export class PublicModelsController {
  constructor(@Inject(PublicModelsService) private readonly models: PublicModelsService) {}

  @Get('models')
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiZodQuery(ModelsQuery)
  @ApiZodOk(PublicModelList)
  list(@Query(new ZodPipe(ModelsQuery)) q: z.infer<typeof ModelsQuery>) {
    return this.models.list({ ...q, capabilities: split(q.capabilities) });
  }

  @Get('models/compare')
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiZodQuery(CompareQuery)
  @ApiZodOk(PublicModelCompare, `Up to ${String(COMPARE_LIMIT)} models side by side`)
  compare(@Query(new ZodPipe(CompareQuery)) q: z.infer<typeof CompareQuery>) {
    return this.models.compare(split(q.slugs));
  }

  @Get('models/detail')
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiZodQuery(DetailQuery)
  @ApiZodOk(PublicModelDetail)
  detail(@Query(new ZodPipe(DetailQuery)) q: z.infer<typeof DetailQuery>) {
    return this.models.detail(q.slug);
  }

  @Get('sitemap.xml')
  @Header('content-type', 'application/xml; charset=utf-8')
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiOkResponse({ content: { 'application/xml': { schema: { type: 'string' } } } })
  sitemap() {
    return this.models.sitemap();
  }
}
