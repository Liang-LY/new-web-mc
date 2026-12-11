// One place for user-facing time formatting: 24-hour clock, Chinese locale, never "AM/PM".
const timeFmt = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const dateTimeFmt = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

/** "14:05:09" */
export function fmtTime(t: number): string { return timeFmt.format(t); }
/** "2026/09/25 14:05:09" */
export function fmtDateTime(t: number): string { return dateTimeFmt.format(t); }

/** 1–2 character label: CJK -> first chars, "Iron Ingot" -> "II", "Cobblestone" -> "Co", unknown mod item -> "?" */
export function itemAbbr(name: string | undefined, id: number): string {
  if (!name) return String(id);
  if (name.startsWith('未知物品')) return '?';
  if (/[\u3400-\u9fff]/.test(name)) return name.replace(/\s+/g, '').slice(0, 2);
  const words = name.split(/[\s_:]+/).filter(Boolean);
  if (words.length >= 2) return (words[0]![0]! + words[words.length - 1]![0]!).toUpperCase();
  const w = words[0] ?? String(id);
  return w[0]!.toUpperCase() + (w[1] ?? '');
}

