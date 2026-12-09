import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PostLockWaitingCard } from "@/components/post-lock-waiting";
import { addDays, formatWeekRange } from "./dates";
import { todayInTimeZone } from "./meal-history";
import {
  defaultViewedWeek,
  planningTargetStarts,
  shoppingListTitle,
  splitOpenWeeks,
  waitingWeekCue,
  weekHomeTitle,
  weekIsFinished,
  weekStartOn,
} from "./open-weeks";
import type { WeekStatus } from "./types";

function week(startsOn: string, status: WeekStatus = "voting") {
  return { id: startsOn, startsOn, status };
}

describe("open weeks", () => {
  const today = "2026-09-28";
  const cookingStart = "2026-09-27";

  it("starts the house week on the configured weekday", () => {
    expect(weekStartOn(today, 0)).toBe(cookingStart);
    expect(weekStartOn("2026-09-27", 0)).toBe(cookingStart);
    expect(weekStartOn("2026-10-03", 0)).toBe(cookingStart);
    expect(weekStartOn("2026-10-04", 0)).toBe("2026-10-04");
  });

  it("hides a switcher when only the cooking week exists", () => {
    const split = splitOpenWeeks([week(cookingStart, "locked")], today, 0);
    expect(split.cooking?.startsOn).toBe(cookingStart);
    expect(split.planning).toBeNull();
    expect(weekHomeTitle("cooking")).toBe("This week");
  });

  it("keeps cooking as home and planning as the single next week", () => {
    const split = splitOpenWeeks(
      [week(cookingStart, "locked"), week("2026-10-04", "voting")],
      today,
      0,
    );
    expect(split.cooking?.startsOn).toBe(cookingStart);
    expect(split.planning?.startsOn).toBe("2026-10-04");
    expect(weekHomeTitle("planning")).toBe("Next week");
    // NAV-TABS lock §4: title is always "Shopping list"; the week rides in the eyebrow + strip.
    expect(shoppingListTitle()).toBe("Shopping list");
    expect(waitingWeekCue("cooking", cookingStart)).toBeNull();
    expect(waitingWeekCue("cooking", cookingStart, { bothOpen: true })).toBe(
      `This week · ${formatWeekRange(cookingStart)}`,
    );
    expect(waitingWeekCue("planning", "2026-10-04")).toBe("Next week · Oct 4 – Oct 10");
  });

  it("does not surface a third open week", () => {
    const split = splitOpenWeeks(
      [week(cookingStart), week("2026-10-04"), week("2026-10-11")],
      today,
      0,
    );
    expect(split.cooking?.startsOn).toBe(cookingStart);
    expect(split.planning?.startsOn).toBe("2026-10-04");
    expect(split.planning?.startsOn).not.toBe("2026-10-11");
  });

  it("turns the former planning week into cooking after this week ends", () => {
    const nextToday = "2026-10-04";
    const split = splitOpenWeeks(
      [week(cookingStart, "locked"), week("2026-10-04", "voting")],
      nextToday,
      0,
    );
    expect(weekIsFinished({ startsOn: cookingStart, status: "locked" }, nextToday)).toBe(true);
    expect(split.cooking?.startsOn).toBe("2026-10-04");
    expect(split.planning).toBeNull();
  });

  it("keeps an unlocked planning week out of finished history", () => {
    expect(weekIsFinished({ startsOn: "2026-10-04", status: "voting" }, "2026-10-12")).toBe(false);
    expect(weekIsFinished({ startsOn: "2026-10-04", status: "locked" }, "2026-10-12")).toBe(true);
    expect(weekIsFinished({ startsOn: "2026-10-04", status: "locked" }, today)).toBe(false);
  });

  it("does not treat an older still-open ballot as this week", () => {
    const reportNow = new Date("2026-12-09T04:40:00.000Z");
    const todayIso = todayInTimeZone(reportNow, "America/Los_Angeles");
    expect(todayIso).toBe("2026-12-08");
    expect(weekStartOn(todayIso, 0)).toBe("2026-12-06");

    const split = splitOpenWeeks(
      [week("2026-11-16", "voting"), week("2026-11-23", "locked")],
      todayIso,
      0,
    );
    expect(split.cooking).toBeNull();
    expect(split.planning).toBeNull();
  });

  it("keeps the calendar week at a month and year boundary", () => {
    expect(weekStartOn("2026-12-01", 0)).toBe("2026-11-29");
    expect(
      splitOpenWeeks([week("2026-11-22", "voting")], "2026-12-01", 0).cooking,
    ).toBeNull();
    expect(splitOpenWeeks([week("2026-11-29", "voting")], "2026-12-01", 0).cooking?.startsOn).toBe(
      "2026-11-29",
    );

    expect(weekStartOn("2027-01-01", 0)).toBe("2026-12-27");
    expect(
      splitOpenWeeks([week("2026-12-20", "voting")], "2027-01-01", 0).cooking,
    ).toBeNull();
    expect(splitOpenWeeks([week("2026-12-27", "voting")], "2027-01-01", 0).cooking?.startsOn).toBe(
      "2026-12-27",
    );
  });

  it("uses house time, not UTC, on a Saturday evening week boundary", () => {
    const saturdayEveningPt = new Date("2026-12-06T03:40:00.000Z");
    expect(todayInTimeZone(saturdayEveningPt, "America/Los_Angeles")).toBe("2026-12-05");
    expect(todayInTimeZone(saturdayEveningPt, "UTC")).toBe("2026-12-06");
    expect(weekStartOn("2026-12-05", 0)).toBe("2026-11-29");
    expect(weekStartOn("2026-12-06", 0)).toBe("2026-12-06");
  });

  it("aims a saved request at the planning week, or the next start when that row is missing", () => {
    expect(
      planningTargetStarts({
        week: { startsOn: cookingStart } as never,
        planning: null,
      }),
    ).toBe(addDays(cookingStart, 7));
    expect(
      planningTargetStarts({
        week: { startsOn: cookingStart } as never,
        planning: { week: { startsOn: "2026-10-04" } } as never,
      }),
    ).toBe("2026-10-04");
  });

  it("names next week on the waiting card", () => {
    const html = renderToStaticMarkup(
      createElement(PostLockWaitingCard, {
        weekRole: "planning",
        startsOn: "2026-10-04",
        wakeConfigured: false,
      }),
    );
    expect(html).toContain("Waiting for your Bot");
    expect(html).toContain("Next week · Oct 4 – Oct 10");
    expect(html).toContain("shopping list for next week");
    expect(html).not.toContain("for this week");
  });
});

describe("defaultViewedWeek", () => {
  const night = (nightDate: string, title = "Tacos") =>
    ({ id: `m-${nightDate}`, nightDate, dayIndex: Number(nightDate.slice(-2)), title }) as never;
  const full = [night("2026-10-04"), night("2026-10-05"), night("2026-10-06"), night("2026-10-07"), night("2026-10-08"), night("2026-10-09"), night("2026-10-10")];
  const pick = (meals: unknown[], today: string, hasPlanning = true, votes: unknown[] = []) =>
    defaultViewedWeek({ meals: meals as never, votes: votes as never, hasPlanning, today });

  it("stays on cooking while the last night is today or later (Saturday 11 PM)", () => {
    expect(pick(full, "2026-10-10")).toBe("cooking");
    expect(pick(full, "2026-10-05")).toBe("cooking");
  });
  it("opens on planning once every night is past", () => {
    expect(pick(full, "2026-10-11")).toBe("planning");
  });
  it("opens early on planning when a short plan's last night has passed", () => {
    const short = full.slice(0, 4);
    expect(pick(short, "2026-10-07")).toBe("cooking");
    expect(pick(short, "2026-10-08")).toBe("planning");
  });
  it("stays on cooking with no planning week", () => {
    expect(pick(full, "2026-10-11", false)).toBe("cooking");
  });
  it("stays on cooking when there is no plan", () => {
    expect(pick([], "2026-10-11")).toBe("cooking");
    expect(pick([night("2026-10-04", " ")], "2026-10-11")).toBe("cooking");
  });
  it("ignores removed nights", () => {
    const votes = [{ id: "v1", householdId: "h", mealId: "m-2026-10-10", membershipId: "a", choice: "remove", note: "", updatedAt: "2026-10-05T00:00:00Z" }];
    expect(pick(full, "2026-10-10", true, [])).toBe("cooking");
    expect(pick(full, "2026-10-10", true, votes)).toBe("planning");
  });
});

describe("calendar cooking week wiring", () => {
  const root = path.resolve(import.meta.dirname, "../..");

  it("loads the calendar week on snapshot and never falls back to an older ballot", () => {
    const openWeeks = readFileSync(path.join(root, "src/lib/open-weeks.ts"), "utf8");
    const repo = readFileSync(path.join(root, "src/lib/supabase/repo.ts"), "utf8");
    const migration = readFileSync(
      path.join(root, "supabase/migrations/20261209050000_calendar_cooking_week.sql"),
      "utf8",
    );
    expect(openWeeks).not.toContain("datedBefore");
    expect(openWeeks).toContain("week.startsOn === cookingStart");
    expect(repo).toContain("ensure_cooking_week");
    expect(migration).toContain("function private.open_cooking_week");
    expect(migration).toContain("function private.ensure_cooking_week");
    expect(migration).toContain("function public.ensure_cooking_week");
    expect(migration).toContain("private.ensure_cooking_week(hid)");
    expect(migration).not.toContain("order by starts_on desc");
  });
});
