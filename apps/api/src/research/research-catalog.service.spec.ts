import { ResearchCatalogService } from './research-catalog.service';
import { SYSTEM_DICT_CODES } from '../modules/dictionary/dictionary-type.constants';
import { CommonStatus, LocationKind } from '@prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';

it('localizes legacy records and groups Chinese territories without changing query values', async () => {
  const items = [
    ['CN', '中国', LocationKind.country],
    ['HK', '香港', LocationKind.country],
    ['MO', '澳门', LocationKind.country],
    ['TW', '台灣', LocationKind.country],
    ['MC', '摩纳哥', LocationKind.country],
    ['MC-MC', 'Monte-Carlo', LocationKind.region],
  ].map(([code, name, locationKind]) => ({
    code,
    name,
    locationKind,
    aliases: [],
    type: SYSTEM_DICT_CODES.country_region,
    status: CommonStatus.active,
  }));
  const prisma = {
    dictionaryItem: { findMany: jest.fn().mockResolvedValue(items) },
    indicator: { findMany: jest.fn().mockResolvedValue([]) },
    dataset: { findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaService;
  const { filters, entries } = await new ResearchCatalogService(prisma).load();
  expect(filters.countries.filter((x) => x.group === '中国')).toEqual([
    { value: '香港', label: '中国香港', group: '中国' },
    { value: '澳门', label: '中国澳门', group: '中国' },
    { value: '台灣', label: '中国台湾', group: '中国' },
  ]);
  expect(filters.regions).toEqual([
    { value: 'Monte-Carlo', label: '蒙特卡洛', group: '摩纳哥' },
  ]);
  expect(entries.countries.find((x) => x.value === '台灣')?.aliases).toContain(
    '中国台湾',
  );
});
