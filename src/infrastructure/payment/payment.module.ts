import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.validation';
import { getPaymentOptions } from '../../config/payment.config';
import { BictorysGateway } from './bictorys/bictorys.gateway';
import { FakePaymentGateway } from './fake/fake-payment.gateway';
import { PAYMENT_GATEWAY, type PaymentGateway } from './payment-gateway.port';

@Module({
  providers: [
    BictorysGateway,
    FakePaymentGateway,
    {
      provide: PAYMENT_GATEWAY,
      inject: [ConfigService, BictorysGateway, FakePaymentGateway],
      useFactory: (
        config: ConfigService<Env, true>,
        bictorys: BictorysGateway,
        fake: FakePaymentGateway,
      ): PaymentGateway => {
        return getPaymentOptions(config).driver === 'bictorys'
          ? bictorys
          : fake;
      },
    },
  ],
  exports: [PAYMENT_GATEWAY],
})
export class PaymentGatewayModule {}
