import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
} from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { PaymentsService } from './payments.service';
import type { WebhookHandleResult } from './payments.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('bictorys')
  @Public()
  @HttpCode(200)
  @SkipThrottle()
  @ApiExcludeEndpoint()
  bictorys(
    @Headers('x-secret-key') secret: string | undefined,
    @Body() body: unknown,
  ): Promise<WebhookHandleResult> {
    return this.paymentsService.handleBictorysWebhook(secret, body);
  }
}
