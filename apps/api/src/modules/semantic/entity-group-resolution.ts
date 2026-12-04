import {
  countryChineseName,
  countryCode,
  inferQueryCountries,
} from '../../common/utils/query-countries';
import type { ResolvedEntityGroup, SemanticResolution } from './semantic.types';

const permanentMembers =
  /(?:联合国(?:安全理事会|安理会)?|安全理事会|安理会)\s*(?:的\s*)?(?:五[个名]?|5[个名]?)?常任理事国|(?:五|5)[大个]?常任理事国|安理会五常|\b(?:UN(?:SC| Security Council)?|United Nations Security Council)(?:'s)?\s+(?:five\s+)?permanent members\b|\bpermanent members of (?:the )?(?:UN(?:SC| Security Council)|United Nations Security Council)\b/i;
const majorUnCountries =
  /联合国(?:的)?主要(?:成员国|国家)|(?:major|leading) (?:UN|United Nations) member (?:states|countries)/i;
const g7 = /七国集团|\bg7\b/i;

const groups: Array<[RegExp, string]> = [
  [permanentMembers, '联合国安理会常任理事国'],
  [majorUnCountries, '联合国主要国家'],
  [/联合国(?:的)?成员国|\b(?:UN|United Nations) member states\b/i, '联合国成员国'],
  [/主要经济体|major economies/i, '主要经济体'],
  [/主要国家|主要成员国|major countries/i, '主要国家'],
  [/发达经济体|advanced economies/i, '发达经济体'],
  [/新兴经济体|emerging economies/i, '新兴经济体'],
  [g7, '七国集团'],
  [/二十国集团|\bg20\b/i, '二十国集团'],
  [/金砖国家|\bbrics\b/i, '金砖国家'],
];

export function entityGroupName(query: string): string | undefined {
  return groups.find(([pattern]) => pattern.test(query.normalize('NFKC')))?.[1];
}

/** A documented member list for a fixed cross-country comparison. */
export function officialCountryGroup(query: string) {
  const text = query.normalize('NFKC');
  const name = entityGroupName(text);
  const isDefault = name === '联合国主要国家';
  const isUn = isDefault || name === '联合国安理会常任理事国';
  if (!isUn && name !== '七国集团') return;
  const pattern = isUn ? (isDefault ? majorUnCountries : permanentMembers) : g7;
  const matched = text.match(pattern)!;
  const remaining = text.replace(pattern, ' ');
  const countryCodes = isUn
    ? ['CHN', 'FRA', 'RUS', 'GBR', 'USA']
    : ['CAN', 'FRA', 'DEU', 'ITA', 'JPN', 'GBR', 'USA'];
  if (
    entityGroupName(remaining) ||
    /除外|除去|排除|不含|不包括|剔除|之外|仅选|仅看|其中|中的|合计|总和|整体|平均|排名|排行|排序|前\s*[\d一二三四五六七八九十]+|最大|最多|当时|历年成员|历届成员|加入时间|成员变动|非成员|观察员|创始成员|主席国|\b(?:except|excluding|aggregate|combined|average|ranking|ranked|top|as of|at the time|non-members|observer|founding|presidency)\b/i.test(remaining) ||
    inferQueryCountries(remaining).length
  )
    return;
  // A request to use UN data can mention the same words as a group label.
  if (
    isDefault &&
    /(?:来源\s*[:：]?|来自|取自|据|使用|采用|根据|依据|从|用)\s*$/.test(text.slice(0, matched.index))
  )
    return;
  const group: ResolvedEntityGroup = {
    name: isUn ? '联合国安理会常任理事国' : '七国集团',
    basis: isDefault
      ? '“联合国主要国家”默认按现行安理会五个常任理事国取各国数据'
      : isUn
        ? '按现行安理会五个常任理事国取各国数据'
        : '按现行七国集团的七个国家取各国数据',
    members: countryCodes.map(countryChineseName),
    sourceUrl: isUn
      ? 'https://main.un.org/securitycouncil/en/content/current-members'
      : 'https://www.consilium.europa.eu/en/policies/g7/',
  };
  return { group, countryCodes, remaining };
}

export function entityGroupMembers(resolution: SemanticResolution): string[] {
  const labels = new Set(
    (resolution.entityGroups ?? []).map((group) => group.name),
  );
  return [
    ...new Set(
      [
        ...resolution.entities.map((entity) => entity.name),
        ...(resolution.discovery?.entities ?? []),
      ].filter((name) => !labels.has(name) && !entityGroupName(name)),
    ),
  ];
}

export function withEntityGroupScope(
  query: string,
  resolution: SemanticResolution,
): SemanticResolution {
  const name = entityGroupName(query);
  if (!name && !resolution.entityGroups?.length) return resolution;
  const official = officialCountryGroup(query);
  if (official) {
    const entities = resolution.entities.filter((entity) =>
      official.countryCodes.some((code) =>
        [entity.code, entity.name, ...(entity.aliases ?? [])].some(
          (name) => countryCode(name) === code,
        ),
      ),
    );
    const groundedCodes = new Set(
      entities.flatMap((entity) =>
        [entity.code, entity.name, ...(entity.aliases ?? [])].map(countryCode),
      ),
    );
    return {
      ...resolution,
      entityGroups: [official.group],
      entities,
      discovery: {
        metrics: resolution.discovery?.metrics ?? [],
        entities: official.countryCodes
          .filter((code) => !groundedCodes.has(code))
          .map(countryChineseName),
        dimensions: resolution.discovery?.dimensions ?? [],
        dataNeeds: resolution.discovery?.dataNeeds ?? [],
        websites: resolution.discovery?.websites ?? [],
      },
    };
  }
  const initialGroups = resolution.entityGroups?.length
    ? resolution.entityGroups
    : [
        {
          name: name!,
          basis: '候选范围，成员及排名需由检索证据核实',
          members: entityGroupMembers(resolution),
        },
      ];
  const groups = initialGroups.map((group) => ({
    ...group,
    members:
      group.members.length || initialGroups.length > 1
        ? group.members
        : entityGroupMembers(resolution),
  }));
  const labels = new Set(groups.map((group) => group.name));
  const discovery = resolution.discovery;
  return {
    ...resolution,
    entityGroups: groups,
    // A collective label is not a row entity and must not become a literal filter.
    entities: resolution.entities.filter(
      (entity) => !labels.has(entity.name) && !entityGroupName(entity.name),
    ),
    discovery: {
      metrics: discovery?.metrics ?? [],
      entities: (discovery?.entities ?? []).filter(
        (entity) => !labels.has(entity) && !entityGroupName(entity),
      ),
      dimensions: discovery?.dimensions ?? [],
      dataNeeds: [
        ...new Set([
          ...(discovery?.dataNeeds ?? []),
          ...groups.map(
            (group) =>
              `核实${group.name}的成员范围和选择口径，候选成员不代表已验证的排名`,
          ),
        ]),
      ],
      websites: discovery?.websites ?? [],
    },
  };
}
