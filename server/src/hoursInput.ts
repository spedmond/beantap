// Opening hours a user sends, with a review (POST /api/stations/:id/reviews) or a suggestion
// (POST /api/submissions, POST /api/places/:id/suggestions): the request's shape, and the row
// values it's stored as. A day marked closed is stored as 00:00–00:00 (open no time at all), so a
// closed day and a day nobody knows stay different: the second simply has no row.
import { z } from "zod";

const day = z.number({ error: "Pick a day." }).int().min(1).max(7); // 1 = Sunday … 7 = Saturday, as DAYOFWEEK()
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { error: "Times look like 07:30 or 21:00." });

export const DayHoursInput = z.discriminatedUnion("kind", [
  z.object({ day, kind: z.literal("open"), open: time, close: time }),
  z.object({ day, kind: z.literal("24h") }),
  z.object({ day, kind: z.literal("closed") }),
]);
export type DayHoursInput = z.infer<typeof DayHoursInput>;

/** Up to a week of days, each at most once. */
export const HoursInput = z
  .array(DayHoursInput)
  .max(7)
  .refine((days) => new Set(days.map((d) => d.day)).size === days.length, { error: "Each day once." });

/** TIME comes back as "07:00:00"; the API speaks "07:00". */
export const hhmm = (value: string | null) => (value === null ? null : String(value).slice(0, 5));

/** A day's opens, closes (both null when open all day) and open-all-day flag, as the hours tables store them. */
export function hoursValues(hours: DayHoursInput): [string | null, string | null, 0 | 1] {
  if (hours.kind === "open") return [hours.open, hours.close, 0];
  return hours.kind === "closed" ? ["00:00", "00:00", 0] : [null, null, 1];
}
