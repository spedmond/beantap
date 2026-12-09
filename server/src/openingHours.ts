// Turns OpenStreetMap opening_hours text (location.opening_hours_raw) into the team's opening_hours
// rows: one per day, 1 = Sunday … 7 = Saturday like MySQL's DAYOFWEEK().
import type { Connection, RowDataPacket } from "mysql2/promise";
import * as sql from "./queries.ts";

/** Columns the hours sync reads and writes. The tables come from the team's DDL. */
export const HOURS_COLUMNS: Record<string, string[]> = {
  // review_id and submission_id mark hours users sent, which the sync leaves alone (npm run db:objects adds them).
  opening_hours: ["location_id", "day_of_week", "open_time", "close_time", "is_24h", "review_id", "submission_id"],
  location: ["location_id", "opening_hours_raw", "source"],
};

/** A day with no row is closed. close earlier than open means it closes after midnight. */
export type DayHours = { day: number; open: string | null; close: string | null; is24h: boolean };

const DAY_NAMES = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]; // index + 1 = DAYOFWEEK
const HOLIDAYS = new Set(["PH", "SH"]); // public and school holidays: the table has no place for them

const time = (hours: number, minutes: number) =>
  `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`;

/** "Mo-Fr,Su" → [2, 3, 4, 5, 6, 1]. Null if it holds anything but day names and holidays. */
function parseDays(selector: string): number[] | null {
  const days: number[] = [];
  for (const item of selector.split(",").map((part) => part.trim())) {
    if (HOLIDAYS.has(item)) continue;
    const [from, to = from, extra] = item.split("-").map((part) => part.trim());
    const start = DAY_NAMES.indexOf(from);
    const end = DAY_NAMES.indexOf(to);
    if (extra !== undefined || start < 0 || end < 0) return null;
    for (let day = start; ; day = (day + 1) % 7) {
      days.push(day + 1);
      if (day === end) break;
    }
  }
  return days;
}

/**
 * Reads the common forms: "24/7", "06:00-23:30", "Mo-Fr 07:00-19:00; Sa,Su 09:00-17:00", "Su off",
 * "Fr 18:00-02:00". Returns null for anything the table can't hold exactly (months or seasons,
 * sunrise and sunset, two spans in one day, comments), so opening_hours_raw alone keeps those hours.
 */
export function parseOpeningHours(raw: string): DayHours[] | null {
  const week = new Map<number, DayHours>();
  let applied = false;
  for (const rule of raw.split(";").map((part) => part.trim()).filter(Boolean)) {
    const match = /^(?:([A-Z][A-Za-z]?(?:\s*[-,]\s*[A-Z][A-Za-z]?)*)\s+)?(off|closed|24\/7|(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2}))$/.exec(rule);
    if (!match) return null;
    const [, selector, value, openH, openM, closeH, closeM] = match;
    const days = selector ? parseDays(selector) : [1, 2, 3, 4, 5, 6, 7];
    if (days === null) return null;
    if (days.length === 0) continue; // holidays only
    applied = true;

    let hours: Omit<DayHours, "day"> | null;
    if (value === "off" || value === "closed") hours = null;
    else if (value === "24/7") hours = { open: null, close: null, is24h: true };
    else {
      const [oh, om, ch, cm] = [openH, openM, closeH, closeM].map(Number);
      if (oh > 23 || om > 59 || cm > 59 || ch > 48 || (ch === 48 && cm > 0)) return null;
      if (oh === 0 && om === 0 && ch === 24 && cm === 0) hours = { open: null, close: null, is24h: true };
      // "18:00-26:00" is OSM for closing at 2 am; 24:00 itself stays, as MySQL's TIME allows it.
      else hours = { open: time(oh, om), close: time(ch > 24 ? ch - 24 : ch, cm), is24h: false };
    }
    // A later rule replaces earlier ones for the days it names, as in OSM.
    for (const day of days) {
      if (hours) week.set(day, { day, ...hours });
      else week.delete(day);
    }
  }
  return applied ? [...week.values()].sort((a, b) => a.day - b.day) : null;
}

export type HoursResult = { parsed: number; unparsed: number; changed: number };

const key = (rows: DayHours[]) => JSON.stringify(rows.map((r) => [r.day, r.open, r.close, r.is24h]));

/**
 * Makes the opening_hours rows of every OSM location match its opening_hours_raw: rows for text that
 * parses, none otherwise. Leaves user-submitted locations alone, and locations whose hours a user
 * sent with a review or an approved suggestion. Writes only locations that differ.
 */
export async function syncOpeningHours(db: Connection): Promise<HoursResult> {
  const result: HoursResult = { parsed: 0, unparsed: 0, changed: 0 };
  await db.beginTransaction();
  try {
    const [locations] = await db.query<RowDataPacket[]>(sql.OSM_HOURS_TEXT);
    const [rows] = await db.query<RowDataPacket[]>(sql.ALL_OPENING_HOURS);
    const existing = new Map<number, DayHours[]>();
    // A location with hours a user sent (in a review or a suggestion) keeps them: people on the ground beat the import.
    const fromUsers = new Set(rows.filter((row) => row.review_id !== null || row.submission_id !== null).map((row) => row.location_id as number));
    for (const row of rows) {
      const list = existing.get(row.location_id) ?? [];
      list.push({ day: row.day_of_week, open: row.open_time, close: row.close_time, is24h: Boolean(row.is_24h) });
      existing.set(row.location_id, list);
    }

    for (const { location_id, opening_hours_raw } of locations) {
      const parsed = opening_hours_raw ? parseOpeningHours(opening_hours_raw) : null;
      if (parsed) result.parsed++;
      else if (opening_hours_raw) result.unparsed++;
      const wanted = parsed ?? [];
      if (fromUsers.has(location_id) || key(wanted) === key(existing.get(location_id) ?? [])) continue;

      await db.execute(sql.DELETE_OPENING_HOURS, [location_id]);
      for (const { day, open, close, is24h } of wanted) {
        await db.execute(sql.INSERT_OPENING_HOURS, [location_id, day, open, close, is24h]);
      }
      result.changed++;
    }
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
