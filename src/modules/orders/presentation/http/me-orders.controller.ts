import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { AuthUserPayload } from '../../../auth/auth.types';
import { ListMyOrdersUseCase } from '../../application/use-cases/list-my-orders/list-my-orders.use-case';
import {
  listMyOrdersQuerySchema,
  type ListMyOrdersQueryDto,
  type MyOrdersListResponseDto,
} from './dto/my-orders.dto';

@Controller('me')
export class MeOrdersController {
  constructor(private readonly listMyOrders: ListMyOrdersUseCase) {}

  @Get('orders')
  @Can.Anyone()
  findMine(
    @CurrentUser() user: AuthUserPayload,
    @Query({ schema: listMyOrdersQuerySchema })
    query: ListMyOrdersQueryDto,
  ): Promise<MyOrdersListResponseDto> {
    return this.listMyOrders.execute(user.id, query.page, query.limit);
  }
}
