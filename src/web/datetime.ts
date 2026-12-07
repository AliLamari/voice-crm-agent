/**
 * A date and a time in one value, because that is how a visitor says it: "on
 * Tuesday at twelve" is one sentence but two controls on screen. Pure, so the
 * parsing is table-tested without a browser.
 */
export type DateTimeParts = { date: string; time: string };

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[ T,]+(\d{1,2}):(\d{2}))?$/;
const LOCAL = /^(\d{1,2})[./](\d{1,2})[./](\d{2,4})(?:[ T,]+(\d{1,2}):(\d{2}))?$/;

/**
 * "08.12.2026 12:00", "8.12.26, 9:05" and "2026-12-08T12:00" all become the CRM's
 * own `DD.MM.YYYY` shape. Null when the value is not a date at all: a bare time
 * ("12:00") is a time field's own value, not a pair.
 */
export function splitDateTime(value: string): DateTimeParts | null {
  const text = value.trim();
  const iso = ISO.exec(text);
  if (iso) {
    const [, year, month, day, hour, minute] = iso;
    return {
      date: `${day}.${month}.${year}`,
      time: hour ? `${hour.padStart(2, "0")}:${minute}` : "",
    };
  }
  const local = LOCAL.exec(text);
  if (local) {
    const [, day, month, yearRaw, hour, minute] = local;
    const year = yearRaw!.length === 2 ? `20${yearRaw}` : yearRaw!;
    return {
      date: `${day!.padStart(2, "0")}.${month!.padStart(2, "0")}.${year}`,
      time: hour ? `${hour.padStart(2, "0")}:${minute}` : "",
    };
  }
  return null;
}

/** The two controls of one date-time cell: `dateStart` and `dateStart-time`. */
export const timeNameOf = (dateName: string): string => `${dateName}-time`;
