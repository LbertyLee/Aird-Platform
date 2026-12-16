import { displayEntityName, mapCountryCode, mapCountryDisplayName } from './utils/analysis-visualization';
import { expect, it } from 'vitest';
import { groupLocationOptions } from './location-options';

it('places territories in the China group while preserving query values', () => {
  expect(
    groupLocationOptions([
      { value: '中国', label: '中国', group: '国家及其他经济体' },
      { value: '台灣', label: '中国台湾', group: '中国' },
      { value: '香港', label: '中国香港', group: '中国' },
      { value: '台湾省', label: '中国台湾', group: '中国' },
    ]),
  ).toEqual([
    {
      label: '国家及其他经济体',
      options: [{ value: '中国', label: '中国', group: '国家及其他经济体' }],
    },
    {
      label: '中国',
      options: [
        { value: '台灣', label: '中国台湾', group: '中国' },
        { value: '香港', label: '中国香港', group: '中国' },
      ],
    },
  ]);
});

it('keeps an already selected legacy duplicate available', () => {
  const options = groupLocationOptions(
    [
      { value: '香港', label: '中国香港', group: '中国' },
      { value: '香港特别行政区', label: '中国香港', group: '中国' },
    ],
    ['香港特别行政区'],
  );
  expect(options[0].options.map((x) => x.value)).toEqual(['香港特别行政区']);
});

it('uses the same Chinese territory label for map output and recognizes the new name', () => {
  expect(mapCountryDisplayName('TWN')).toBe('中国台湾');
  expect(mapCountryCode('中国台湾')).toBe('TWN');
  expect(mapCountryDisplayName('HKG')).toBe('中国香港');
  expect(mapCountryDisplayName('MAC')).toBe('中国澳门');
  expect(displayEntityName('Russian Federation')).toBe('俄罗斯');
  expect(displayEntityName('United States')).toBe('美国');
  expect(displayEntityName('not a country')).toBe('not a country');
});
