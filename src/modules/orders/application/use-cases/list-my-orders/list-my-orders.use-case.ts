import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../../infrastructure/database/prisma.service';
import { OrderMapper } from '../../../infrastructure/persistence/order.mapper';
import type {
  MyOrdersListResponseDto,
  MyOrderSummaryDto,
} from '../../../presentation/http/dto/my-orders.dto';
import { MyOrderSummaryPresenter } from '../../../presentation/presenters/my-order-summary.presenter';

@Injectable()
export class ListMyOrdersUseCase {
  constructor(private readonly prisma: PrismaService) {}

  async execute(
    userId: string,
    page: number,
    limit: number,
  ): Promise<MyOrdersListResponseDto> {
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.order.count({ where: { userId } }),
      this.prisma.order.findMany({
        where: { userId },
        include: { items: true },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items: MyOrderSummaryDto[] = rows.map((row) =>
      MyOrderSummaryPresenter.toHttp(OrderMapper.toDomain(row)),
    );
    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }
}
