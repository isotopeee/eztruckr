import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { Page, RemovalResult, Yard } from '@eztruckr/types';
import { Roles } from '../auth/auth.decorators';
import { CAN_READ_MASTER_DATA, CAN_WRITE_YARDS } from '../auth/role-policy';
import { CreateYardDto, UpdateYardDto, YardListQueryDto } from './master-data.dto';
import { YardsService } from './yards.service';

@Controller('yards')
export class YardsController {
  constructor(private readonly yards: YardsService) {}

  @Get()
  @Roles(...CAN_READ_MASTER_DATA)
  list(@Query() query: YardListQueryDto): Promise<Page<Yard>> {
    return this.yards.list(query);
  }

  @Get(':id')
  @Roles(...CAN_READ_MASTER_DATA)
  get(@Param('id') id: string): Promise<Yard> {
    return this.yards.get(id);
  }

  @Post()
  @Roles(...CAN_WRITE_YARDS)
  create(@Body() dto: CreateYardDto): Promise<Yard> {
    return this.yards.create(dto);
  }

  @Patch(':id')
  @Roles(...CAN_WRITE_YARDS)
  update(@Param('id') id: string, @Body() dto: UpdateYardDto): Promise<Yard> {
    return this.yards.update(id, dto);
  }

  @Delete(':id')
  @Roles(...CAN_WRITE_YARDS)
  remove(@Param('id') id: string): Promise<RemovalResult> {
    return this.yards.remove(id);
  }
}
