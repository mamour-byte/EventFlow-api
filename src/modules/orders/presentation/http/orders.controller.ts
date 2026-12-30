import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { Authenticate, CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import type { AuthUserPayload } from '../../../auth/auth.types';
import { OrderStatus } from '../../../../generated/prisma/client.js';
import { PaymentsService } from '../../../payments/payments.service';
import { TicketsService } from '../../../tickets/tickets.service';
import { CancelOrderUseCase } from '../../application/use-cases/cancel-order/cancel-order.use-case';
import { CreateOrderUseCase } from '../../application/use-cases/create-order/create-order.use-case';
import { GetOrderUseCase } from '../../application/use-cases/get-order/get-order.use-case';
import {
  OrderExpiredException,
  OrderNotPayableException,
} from '../../domain/exceptions/order-expired.exception';
import { OrderPresenter } from '../presenters/order.presenter';
import {
  createOrderSchema,
  paymentInitiationSchema,
} from './dto/create-order.dto';
import type {
  CreateOrderDto,
  PaymentInitiationDto,
} from './dto/create-order.dto';
import type { OrderResponseDto } from './dto/order-response.dto';

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly createOrder: CreateOrderUseCase,
    private readonly getOrder: GetOrderUseCase,
    private readonly cancelOrder: CancelOrderUseCase,
    private readonly payments: PaymentsService,
    private readonly tickets: TicketsService,
  ) {}

  @Post()
  @Authenticate({ optional: true })
  @Can.Anyone()
  @HttpCode(201)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async create(
    @Body({ schema: createOrderSchema }) body: CreateOrderDto,
    @Headers('idempotency-key') idempotencyHeader?: string | string[],
    @CurrentUser() user?: AuthUserPayload | null,
  ): Promise<OrderResponseDto> {
    const rawKey = Array.isArray(idempotencyHeader)
      ? idempotencyHeader[0]
      : idempotencyHeader;
    const idempotencyKey =
      rawKey !== undefined ? this.validateIdempotencyKey(rawKey) : undefined;

    const result = await this.createOrder.execute({
      ...body,
      userId: user?.id ?? null,
      idempotencyKey,
    });
    const view = await this.getOrder.getViewById(result.order.id);
    return OrderPresenter.toHttp(view, { accessToken: result.accessToken });
  }

  @Get(':reference')
  @Authenticate({ optional: true })
  @Can.Anyone()
  async findOne(
    @Param('reference') reference: string,
    @Headers('x-order-access-token') token?: string | string[],
    @CurrentUser() user?: AuthUserPayload | null,
  ): Promise<OrderResponseDto> {
    const accessToken = Array.isArray(token) ? token[0] : token;
    const view = await this.getOrder.execute(reference, accessToken, user);
    return OrderPresenter.toHttp(view);
  }

  @Post(':reference/payments')
  @Authenticate({ optional: true })
  @Can.Anyone()
  @HttpCode(200)
  async initiatePayment(
    @Param('reference') reference: string,
    @Body({ schema: paymentInitiationSchema }) body: PaymentInitiationDto,
    @Headers('x-order-access-token') token?: string | string[],
    @CurrentUser() user?: AuthUserPayload | null,
  ): Promise<OrderResponseDto> {
    const accessToken = Array.isArray(token) ? token[0] : token;
    const order = await this.getOrder.assertOwnershipAndGetEntity(
      reference,
      accessToken,
      user,
    );
    if (order.totalAmount === 0) {
      await this.payments.completeZeroAmountOrder({
        orderId: order.id,
        method: body.method,
      });
      const view = await this.getOrder.getViewById(order.id);
      return OrderPresenter.toHttp(view);
    }
    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new OrderNotPayableException(
        `La commande n'est pas en attente de paiement (statut: ${order.status}).`,
      );
    }
    if (order.isExpired()) {
      throw new OrderExpiredException();
    }

    await this.payments.initiatePayment({
      orderId: order.id,
      method: body.method,
    });
    const view = await this.getOrder.getViewById(order.id);
    return OrderPresenter.toHttp(view);
  }

  @Get(':reference/tickets/:publicCode/pdf')
  @Authenticate({ optional: true })
  @Can.Anyone()
  async ticketPdf(
    @Param('reference') reference: string,
    @Param('publicCode') publicCode: string,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-order-access-token') token?: string | string[],
    @CurrentUser() user?: AuthUserPayload | null,
  ): Promise<StreamableFile> {
    const accessToken = Array.isArray(token) ? token[0] : token;
    const order = await this.getOrder.assertOwnershipAndGetEntity(
      reference,
      accessToken,
      user,
    );
    const pdf = await this.tickets.getOrderTicketPdf(order.id, publicCode);
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${publicCode}.pdf"`,
    });
  }

  @Post(':reference/cancel')
  @Authenticate({ optional: true })
  @Can.Anyone()
  @HttpCode(200)
  async cancel(
    @Param('reference') reference: string,
    @Headers('x-order-access-token') token?: string | string[],
    @CurrentUser() user?: AuthUserPayload | null,
  ): Promise<OrderResponseDto> {
    const accessToken = Array.isArray(token) ? token[0] : token;
    const cancelled = await this.cancelOrder.execute(reference, accessToken, user);
    const view = await this.getOrder.getViewById(cancelled.id);
    return OrderPresenter.toHttp(view);
  }

  private validateIdempotencyKey(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > 180) {
      throw new BadRequestException({
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: "L'en-tête Idempotency-Key doit contenir entre 1 et 180 caractères.",
      });
    }
    return trimmed;
  }
}
