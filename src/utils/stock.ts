const roleIds = (text: string) => [...text.matchAll(/<@&(\d+)>/g)].map(m => m[1]);

export function memoRules(body: string, roles: string[]) {
  const hours = Number(body.match(/раза?\s+в\s+(\d+)\s*час/iu)?.[1] ?? 0);
  const blocks = body.split(/▬{3,}|(?=^[ \t]*Норма\s+<@&)/gimu);
  const matches = blocks.filter(b => roleIds(b.split(/^\s*\d+/m)[0]).some(id => roles.includes(id))
    && /^\s*\d+\s+/m.test(b));
  const special = matches.filter(b => !/^Норма\s/iu.test(b.trim()));
  const selected = special.length ? special : matches;
  const norms = selected.length === 1 ? selected[0].split(/Нато пулем[её]ты|Натики получаются/iu)[0].trim() : "";
  const natoDays = Number(matches.map(b => b.match(/Натики получаются сотрудниками ССО раз в (\d+) сут/iu)?.[1]).find(Boolean) ?? 0);
  const restricted = body.match(/Нато пулем[её]ты[^\n]*Ревики[^\n]*РПК 16[^\n]*только с разрешения\s*((?:<@&\d+>\s*)+)/iu);
  return { hours, norms, natoDays, approvers: roleIds(restricted?.[1] ?? "") };
}

const categories: [string, RegExp][] = [
  ["оружие", /^ед[ие]ниц(?:а|ы|у)?(?: оружия)?$/u],
  ["материалы", /^материал(?:ы|а|ов)?$/u],
  ["бронежилеты", /^стак(?:а|ов)? (?:100% )?брон[еи]ж[ие]лет(?:ов|ы)?$/u],
  ["аптечки", /^стак(?:а|ов)? (?:100% )?апте(?:к|чек|чки)$/u],
  ["обезбол в стаках", /^стак(?:а|ов)? обезбол(?:а|ов)?$/u],
  ["обезбол", /^обезбол(?:а|ов)?$/u],
  ["дефибрилляторы", /^дефибриллятор(?:а|ы|ов)?$/u],
];
const normalize = (s: string) => s.trim().toLowerCase().replaceAll("ё","е").replace(/\s+/g," ");
const category = (s: string) => categories.find(([, pattern]) => pattern.test(s))?.[0];

export const restrictedItems = (items: string) => /(?:нато пулем[её]т|ревик|рпк[ -]?16)/iu.test(items);

export function stockError(rules: ReturnType<typeof memoRules>, items: string, lastNato: number,
  issuer?: string[], now = Date.now()): string | null {
  if (!rules.hours || !rules.norms) return "В памятке нет однозначной нормы для ваших ролей. Обратитесь к штабу.";
  const limits = new Map<string, number>();
  for (const raw of rules.norms.split("\n")) {
    const m = normalize(raw).match(/^(\d+) (.+)$/u);
    if (!m) continue;
    const key = category(m[2]);
    if (key && !limits.has(key)) limits.set(key, Number(m[1]));
  }
  if (!limits.size) return "Не удалось прочитать нормы склада. Обратитесь к штабу.";
  const totals = new Map<string, number>();
  for (const [index, raw] of items.split("\n").entries()) {
    const row = normalize(raw).replace(/^\d+\.\d+\s*[-–—]\s*/u, "");
    const match = row.match(/^([1-9]\d{0,7}) (.+)$/u);
    const line = "Строка " + (index + 1) + ". ";
    if (!match) return line + "Укажите количество и название, например «1 стак 100% аптек».";
    const name = match[2];
    let key = category(name);
    if (/^натик(?:а|и|ов)?$/u.test(name)) {
      if (!rules.natoDays) return line + "Натики доступны только ССО по памятке.";
      const next = lastNato + rules.natoDays * 86400000;
      if (lastNato && next > now) return line + "Следующая выдача натиков <t:" + Math.ceil(next / 1000) + ":R>.";
      key = "оружие";
    } else if (/^(?:нато пулемет(?:а|ы|ов)?|ревик(?:а|и|ов)?|рпк[ -]?16)$/u.test(name)) {
      if (!rules.approvers.length || (issuer && !rules.approvers.some(id => issuer.includes(id))))
        return line + "Для выдачи требуется разрешение командования из памятки.";
      key = "оружие";
    } else if (/^(?:ауг|aug)(?:а|ов|и)?$/u.test(name)) key = "оружие";
    else if (key === "оружие") return line + "Укажите конкретное название оружия.";
    if (!key || !limits.has(key)) return line + "Предмет или единица измерения не предусмотрены вашей нормой.";
    const total = (totals.get(key) ?? 0) + Number(match[1]);
    if (total > limits.get(key)!) return line + "Превышена норма («" + key + "»). Максимум — " + limits.get(key) + ".";
    totals.set(key, total);
  }
  return null;
}
