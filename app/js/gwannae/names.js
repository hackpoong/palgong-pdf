export const NAME_RULES = {
  pdf: '관내여비 지급명세서({소속}{YYYY}.{MM}).pdf',
  xlsx: '관내여비 지급명세서({소속}{YYYY}.{MM}).xlsx',
  cust: 'CustForm({M}월관내여비_{소속}).xlsx'
};

const kindKey = { full: 'pdf', sheet: 'pdf', xlsx: 'xlsx', cust: 'cust' };

export function nameRuleFor(settings, kind) {
  const previous = kindKey[kind];
  return settings.nameRules?.[kind] ?? settings.names?.[previous] ?? NAME_RULES[previous];
}

export function formatNameRule(rule, { year, month, teamName, dept }) {
  const team = teamName ?? dept ?? '';
  const values = { 소속: team, 팀: team, YYYY: year, MM: String(month).padStart(2, '0'), M: month };
  return rule.replace(/\{(소속|팀|YYYY|MM|M)\}/g, (_, field) => values[field]).replace(/[\\/:*?"<>|]/g, '_');
}

export function learnNameRule(name, { year, month, teamName }, previous = '') {
  const team = (teamName || '').replace(/[\\/:*?"<>|]/g, '_');
  const escapedTeam = team.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const monthText = String(month), padded = monthText.padStart(2, '0');
  const dateParts = [String(year) + padded, String(year) + monthText, String(year), padded, monthText];
  const date = '(?<![0-9])(?:' + [...new Set(dateParts)].join('|') + ')(?![0-9])';
  const tokens = new RegExp(escapedTeam ? escapedTeam + '|' + date : date, 'g');
  return name.replace(tokens, (token, offset) => {
    if (token === team) return '{팀}';
    if (token === String(year)) return '{YYYY}';
    const hasYear = token.length > 4;
    const monthPart = hasYear ? token.slice(4) : token;
    const unpadded = monthText !== padded ? monthPart === monthText
      : /^\s*월/.test(name.slice(offset + token.length)) || (!previous.includes('{MM}') && previous.includes('{M}'));
    return (hasYear ? '{YYYY}' : '') + (unpadded ? '{M}' : '{MM}');
  });
}

export function rememberNameRule(settings, kind, chosenName, values) {
  const previous = nameRuleFor(settings, kind);
  if (formatNameRule(previous, values) === chosenName) return settings;
  return { ...settings, nameRules: { ...settings.nameRules, [kind]: learnNameRule(chosenName, values, previous) } };
}
