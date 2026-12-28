import { Controller, Get, Param, Query, StreamableFile } from '@nestjs/common';
import { TicketsService } from './tickets.service';

@Controller('tickets')
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  @Get(':publicCode')
  info(@Param('publicCode') publicCode: string): Promise<Record<string, unknown>> {
    return this.tickets.getPublicTicketInfo(publicCode);
  }

  @Get(':publicCode/pdf')
  async pdf(
    @Param('publicCode') publicCode: string,
    @Query('token') token: string | undefined,
  ): Promise<StreamableFile> {
    const pdf = await this.tickets.getTicketPdf(publicCode, token);
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${publicCode}.pdf"`,
    });
  }
}
