import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@eztruckr/db';
import {
  YARD_TYPE_LABELS,
  type CreateYardInput,
  type Page,
  type RemovalResult,
  type UpdateYardInput,
  type Yard,
  type YardListQuery,
  type YardType,
} from '@eztruckr/types';
import { PrismaService } from '../prisma/prisma.service';
import { removeRecord } from './removal';
import { auditFields } from './serialize';

type YardRow = Prisma.YardGetPayload<Record<string, never>>;

/**
 * The yard directory: every kind of yard in one table, told apart by
 * `yardType`. The pickers ask for one type; the screen lists them all.
 *
 * A yard any trip names is deactivated rather than deleted, and keeps its
 * type — see `update`.
 */
@Injectable()
export class YardsService {
  constructor(private readonly prisma: PrismaService) {}

  private get yards() {
    return this.prisma.client.yard;
  }

  async list(query: YardListQuery): Promise<Page<Yard>> {
    const where: Prisma.YardWhereInput = {
      ...(query.includeInactive ? {} : { isActive: true }),
      ...(query.yardType === undefined ? {} : { yardType: query.yardType }),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { address: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.yards.findMany({
        where,
        orderBy: [{ isActive: 'desc' }, { yardType: 'asc' }, { name: 'asc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.yards.count({ where }),
    ]);

    return { items: rows.map(toYard), total, page: query.page, pageSize: query.pageSize };
  }

  async get(id: string): Promise<Yard> {
    const row = await this.yards.findFirst({ where: { id } });

    if (!row) {
      throw new NotFoundException(`No yard with id ${id}`);
    }

    return toYard(row);
  }

  async create(input: CreateYardInput): Promise<Yard> {
    return toYard(await this.yards.create({ data: { ...input } }));
  }

  /**
   * Re-typing a yard is refused once a shipment names it: a trip filed with
   * its empty returned to that yard would then say it went back to a yard that
   * only parks boxes. Before that it is an ordinary correction.
   */
  async update(id: string, input: UpdateYardInput): Promise<Yard> {
    const current = await this.get(id);

    if (input.yardType !== undefined && input.yardType !== current.yardType) {
      const used = await this.shipmentsNaming(id);

      if (used > 0) {
        throw new ConflictException(
          `${current.name} is named on ${used} shipment(s) as a ${YARD_TYPE_LABELS[current.yardType].toLowerCase()}, so its type can no longer change. Add a separate yard of the other type instead.`,
        );
      }
    }

    return toYard(await this.yards.update({ where: { id }, data: input }));
  }

  async remove(id: string): Promise<RemovalResult> {
    await this.get(id);

    return removeRecord({
      probes: [{ entity: 'shipments', count: () => this.shipmentsNaming(id) }],
      deactivate: () => this.yards.update({ where: { id }, data: { isActive: false } }),
      softDelete: () => this.yards.softDelete({ id }),
    });
  }

  /** Either column: a yard is "in use" whichever step named it. */
  private shipmentsNaming(id: string): Promise<number> {
    return this.prisma.client.shipment.count({
      where: { OR: [{ emptyHoldingYardId: id }, { emptyReturnYardId: id }] },
    });
  }
}

function toYard(row: YardRow): Yard {
  return {
    id: row.id,
    yardType: row.yardType as YardType,
    name: row.name,
    address: row.address,
    remarks: row.remarks,
    isActive: row.isActive,
    ...auditFields(row),
  };
}
