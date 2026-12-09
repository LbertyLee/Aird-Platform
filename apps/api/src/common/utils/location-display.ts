import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

// Resolve both ts-node and Nest build layouts. Data is loaded once per process.
const dictionaryDir = [
  path.resolve(__dirname, '../../../resources/dictionaries'),
  path.resolve(__dirname, '../../../../resources/dictionaries'),
].find((dir) => existsSync(path.join(dir, 'world-region-names.zh-CN.json')));
if (!dictionaryDir) throw new Error('Missing location display dictionaries');
const names: Record<string, string> = JSON.parse(
  readFileSync(
    path.join(dictionaryDir, 'world-region-names.zh-CN.json'),
    'utf8',
  ),
);
const chinaNames: Record<string, string> = {
  HK: '中国香港',
  HKG: '中国香港',
  MO: '中国澳门',
  MAC: '中国澳门',
  TW: '中国台湾',
  TWN: '中国台湾',
  'CN-HK': '中国香港',
  'CN-MO': '中国澳门',
  'CN-TW': '中国台湾',
};

/** Labels and grouping never change the value used by existing query contracts. */
export function locationDisplay(
  code: string,
  original: string,
  countries = new Map<string, string>(),
): { label: string; group: string } {
  if (chinaNames[code]) return { label: chinaNames[code], group: '中国' };
  const label = names[code] || original;
  if (!code.includes('-')) return { label, group: '国家及其他经济体' };
  const parent = code.split('-')[0];
  const country = chinaNames[parent] || countries.get(parent) || parent;
  return {
    label,
    group: /[\u3400-\u9fff]/.test(label)
      ? country
      : `${country}（地区名称待译）`,
  };
}
