import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { PageQueryDto, PageResultDto } from '../common/dto/page.dto';
import { IsIn, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { Readable } from 'node:stream';

class StructuredDataPageQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ['sources', 'remote', 'extractions'] })
  @IsOptional()
  @IsIn(['sources', 'remote', 'extractions'])
  namespace?: string;
}

@ApiTags('管理端-结构化数据')
@ApiBearerAuth()
@Controller('admin/structured-data')
export class StructuredDataAdminController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @RequirePermissions('menu:data:structured-data|menu:data:dataset')
  @ApiOperation({ summary: '分页查询本地结构化数据记录' })
  async page(@Query() query: StructuredDataPageQueryDto) {
    const { skip, take } = query.toSkipTake();
    const where = {
      ...(query.namespace ? { namespace: query.namespace } : {}),
      ...(query.keyword?.trim()
        ? {
            fingerprint: {
              contains: query.keyword.trim(),
              mode: 'insensitive' as const,
            },
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.structuredDataRecord.findMany({
        where,
        select: {
          id: true,
          namespace: true,
          fingerprint: true,
          checksum: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { updatedAt: 'desc' },
        skip,
        take,
      }),
      this.prisma.structuredDataRecord.count({ where }),
    ]);
    return new PageResultDto(rows, total, query.page, query.pageSize);
  }

  @Get('observations')
  @RequirePermissions('menu:data:structured-data|menu:data:dataset')
  @ApiOperation({ summary: '分页查询结构化观测数据' })
  async observations(@Query() query: StructuredDataPageQueryDto) {
    const { skip, take } = query.toSkipTake();
    const keyword = query.keyword?.trim();
    const where = {
      ...(query.namespace ? { namespace: query.namespace } : {}),
      ...(keyword
        ? {
            OR: [
              {
                indicatorEnglish: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
              {
                indicatorChinese: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
              { region: { contains: keyword, mode: 'insensitive' as const } },
              {
                sourceOrganization: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
              {
                sourceProject: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.structuredDataObservation.findMany({
        where,
        select: {
          id: true,
          namespace: true,
          indicatorEnglish: true,
          indicatorChinese: true,
          sourceOrganization: true,
          sourceProject: true,
          region: true,
          regionType: true,
          parentRegion: true,
          startTime: true,
          endTime: true,
          timeIndicatorType: true,
          dataValue: true,
          unit: true,
          sourceUrl: true,
          publishedAt: true,
          indicatorExplanation: true,
          inputBy: true,
          inputAt: true,
          isPublic: true,
          dataOwner: true,
          lastModifiedBy: true,
          lastModifiedAt: true,
          annotations: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take,
      }),
      this.prisma.structuredDataObservation.count({ where }),
    ]);
    return new PageResultDto(rows, total, query.page, query.pageSize);
  }

  @Get('observations/export')
  @RequirePermissions('menu:data:structured-data|menu:data:dataset')
  @ApiOperation({ summary: '导出筛选后的结构化观测数据 CSV' })
  async exportObservations(
    @Query() query: StructuredDataPageQueryDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const keyword = query.keyword?.trim();
    const where = {
      ...(query.namespace ? { namespace: query.namespace } : {}),
      ...(keyword
        ? {
            OR: [
              {
                indicatorEnglish: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
              {
                indicatorChinese: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
              { region: { contains: keyword, mode: 'insensitive' as const } },
              {
                sourceOrganization: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
              {
                sourceProject: {
                  contains: keyword,
                  mode: 'insensitive' as const,
                },
              },
            ],
          }
        : {}),
    };
    response.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition':
        "attachment; filename*=UTF-8''structured-data-observations.csv",
    });
    return new StreamableFile(Readable.from(this.csvObservationRows(where)));
  }

  private async *csvObservationRows(
    where: Prisma.StructuredDataObservationWhereInput,
  ) {
    const headers = [
      '指标（英文）',
      '指标（中文）',
      '数据指标来源机构',
      '数据指标来源项目',
      '国别地区',
      '国别地区指标类型',
      '上级地区',
      '起始时间',
      '截至时间',
      '时间指标类型',
      '数据值',
      '单位',
      '数据来源网址',
      '数据发布时间',
      '数据指标解释',
      '数据输入者',
      '数据输入时间',
      '是否公共数据',
      '数据所有人',
      '数据最后修改人',
      '数据最后修改时间',
      '其它数据标注',
    ];
    const fields = [
      'indicatorEnglish',
      'indicatorChinese',
      'sourceOrganization',
      'sourceProject',
      'region',
      'regionType',
      'parentRegion',
      'startTime',
      'endTime',
      'timeIndicatorType',
      'dataValue',
      'unit',
      'sourceUrl',
      'publishedAt',
      'indicatorExplanation',
      'inputBy',
      'inputAt',
      'isPublic',
      'dataOwner',
      'lastModifiedBy',
      'lastModifiedAt',
      'annotations',
    ] as const;
    const cell = (value: unknown) => {
      if (value == null) return '';
      const text =
        value instanceof Date
          ? value.toISOString()
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value);
      const safe = /^[=+@\-\t\r]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    yield `\uFEFF${headers.map(cell).join(',')}\r\n`;

    let cursor: string | undefined;
    while (true) {
      const rows = await this.prisma.structuredDataObservation.findMany({
        where,
        select: Object.fromEntries(fields.map((field) => [field, true])),
        orderBy: { id: 'asc' },
        take: 1000,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!rows.length) break;
      for (const row of rows) {
        yield `${fields.map((field) => cell(row[field])).join(',')}\r\n`;
      }
      cursor = rows[rows.length - 1].id;
    }
  }

  @Get('observations/:id')
  @RequirePermissions('menu:data:structured-data|menu:data:dataset')
  @ApiOperation({ summary: '查询结构化观测数据详情' })
  async observationDetail(@Param('id') id: string) {
    const row = await this.prisma.structuredDataObservation.findUnique({
      where: { id },
    });
    if (!row) throw new NotFoundException('结构化观测数据不存在');
    return row;
  }

  @Get(':id')
  @RequirePermissions('menu:data:structured-data|menu:data:dataset')
  @ApiOperation({ summary: '查询结构化数据记录详情' })
  async detail(@Param('id') id: string) {
    const row = await this.prisma.structuredDataRecord.findUnique({
      where: { id },
    });
    if (!row) throw new NotFoundException('结构化数据记录不存在');
    return row;
  }
}
