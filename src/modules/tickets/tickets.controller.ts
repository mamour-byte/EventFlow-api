import {
  Controller,
  Get,
  Param,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import type { Response } from 'express';
import { TicketsService } from './tickets.service';

@Controller('tickets')
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  @Get(':publicCode')
  @Public()
  info(@Param('publicCode') publicCode: string): Promise<Record<string, unknown>> {
    return this.tickets.getPublicTicketInfo(publicCode);
  }

  @Get(':publicCode/pdf')
  @Public()
  async pdf(
    @Param('publicCode') publicCode: string,
    @Res({ passthrough: true }) res: Response,
    @Query('token') token?: string,
  ): Promise<StreamableFile> {
    const pdf = await this.tickets.getTicketPdf(publicCode, token);
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${publicCode}.pdf"`,
    });
  }
}
