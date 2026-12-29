type LegacyReportKind = "vvk" | "supply";

export const EXTRA_REPORTS = {
  event: { title: "Мероприятия", min: 2, max: 10, rule: "На одном кадре отчётливо виден строй, на других — ход того же мероприятия." },
  gmp: { title: "ГМП", min: 3, max: 10, rule: "На одном кадре отчётливо виден строй с представителями минимум трёх различимых организаций. На других кадрах виден ход того же мероприятия." },
  pmp: { title: "ПМП", min: 1, max: 1, rule: "Виден игровой значок поднятия или зелёная метка, что персонажа подняли. Пример значка поднятия — сердце с линией пульса и стрелкой вниз в нижней части экрана." },
  kraz: { title: "КРАЗ", min: 2, max: 2, rule: "Два разных кадра одного игрового события КРАЗ. На кадрах отчётливо виден грузовик события. Признак события — игровая плашка «Грузовик закрыт!» с таймером над машиной." },
  post: { title: "Посты", min: 2, max: 10, rule: "По игровому чату проверь доклады одного персонажа по одному посту, с различимым временем в минутах. Найди время принятия поста и время сдачи поста с подтверждением в чате. Проверь промежуточные доклады на согласованность. Верни start и end как точные строки HH:MM игрового времени. Укажи overnight=true только если по датам на кадрах подтверждён переход на следующий день. Если время или подтверждение не читается, отклони." },
  ft: { title: "Нападение на ФТ", min: 1, max: 1, rule: "По игровому кадру отчётливо видно, что персонаж находится у тюрьмы ФТ или внутри неё во время игрового события. Случайное здание не подходит." },
  raid: { title: "Налёт", min: 1, max: 1, rule: "На кадре отчётливо видна игровая линия налёта. Маршрут на мини-карте не подходит." },
  detention: { title: "Задержание", min: 1, max: 1, rule: "Виден сам момент игрового задержания персонажа, например надевание наручников или соответствующее действие в игровом чате. Кадр посадки в камеру или уже заключённого персонажа не подходит." },
  tour: { title: "Экскурсия ВЧ", min: 2, max: 10, rule: "На одном кадре видно, как военнослужащий проводит гражданского через КПП. На другом — этот гражданский уже на территории части." },
} as const;

export type ExtraReportKind = keyof typeof EXTRA_REPORTS;
export type ReportKind = LegacyReportKind | ExtraReportKind;

export const REPORT_KINDS: ReportKind[] = ["vvk", "supply", ...Object.keys(EXTRA_REPORTS) as ExtraReportKind[]];

export function postPoints(start: unknown, end: unknown, overnight = false): number {
  const pattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
  const from = typeof start === "string" ? pattern.exec(start) : null;
  const to = typeof end === "string" ? pattern.exec(end) : null;
  if (!from || !to) return 0;
  const minutes = (Number(to[1]) - Number(from[1])) * 60 + Number(to[2]) - Number(from[2]);
  const duration = minutes + (overnight ? 1440 : 0);
  return duration >= 30 && duration < 1440 ? Math.floor(duration / 30) : 0;
}

export interface Achievement {
  code: string;
  kind: ReportKind;
  need: number;
  reward: number;
  title: string;
}

export const ACHIEVEMENTS: readonly Achievement[] = [
  { code: "vvk-50", kind: "vvk", need: 50, reward: 150_000, title: "50 ВВК и присяг" },
  { code: "vvk-250", kind: "vvk", need: 250, reward: 400_000, title: "250 ВВК и присяг" },
  { code: "vvk-500", kind: "vvk", need: 500, reward: 750_000, title: "500 ВВК и присяг" },
  { code: "supply-100", kind: "supply", need: 100, reward: 100_000, title: "100 поставок" },
  { code: "supply-500", kind: "supply", need: 500, reward: 300_000, title: "500 поставок" },
  { code: "supply-1000", kind: "supply", need: 1000, reward: 500_000, title: "1000 поставок" },
];

const WEEK = {
  vvk: { step: 10, pay: 50_000 },
  supply: { step: 20, pay: 40_000 },
} as const;

export function weeklyBonus(kind: LegacyReportKind, count: number): { earned: number; nextIn: number; stepPay: number } {
  const rule = WEEK[kind];
  const safe = Math.max(0, Math.floor(count));
  const rest = safe % rule.step;
  return {
    earned: Math.floor(safe / rule.step) * rule.pay,
    nextIn: rest === 0 ? rule.step : rule.step - rest,
    stepPay: rule.pay,
  };
}

export function reachedAchievements(kind: ReportKind, total: number): Achievement[] {
  return ACHIEVEMENTS.filter((item) => item.kind === kind && total >= item.need);
}

export function money(value: number): string {
  return Math.max(0, Math.floor(value)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

export function kindTitle(kind: ReportKind): string {
  if (kind === "vvk") return "ВВК и присяга";
  if (kind === "supply") return "Поставки и ограбления";
  return EXTRA_REPORTS[kind].title;
}

export function claimedNumbers(text: string): number[] | null {
  const source = text.replace(/[–—]/g, "-");
  const range = source.match(/(\d+)\s*-\s*(\d+)/);
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (to < from || to - from > 24) return null;
    return Array.from({ length: to - from + 1 }, (_, index) => from + index);
  }
  const numbers = [...source.matchAll(/\d+/g)].map((item) => Number(item[0])).filter((item) => item > 0);
  return numbers.length ? numbers : null;
}

export function expectedNumbers(already: number, images: number): number[] {
  return Array.from({ length: Math.max(images, 0) }, (_, index) => already + 1 + index);
}

export function numberLabel(numbers: number[]): string {
  if (numbers.length <= 1) return String(numbers[0] ?? "");
  const contiguous = numbers.every((value, index) => value === numbers[0] + index);
  return contiguous ? `${numbers[0]}-${numbers[numbers.length - 1]}` : numbers.join(", ");
}
