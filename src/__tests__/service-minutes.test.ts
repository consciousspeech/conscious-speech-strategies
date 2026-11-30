import { describe, it, expect } from "vitest";
import { getWeeklyRequirement, getSessionMinutes, getDeliveredMinutes, isConsultSession, getMonthlyRequirement, requiresConsult, isMonthlyOnly } from "@/lib/service-minutes";

// Every string below is a real `service_minutes` value from the production
// students table, so this suite doubles as a record of what the field
// actually contains.

describe("getWeeklyRequirement — plain weekly entries", () => {
  it("reads the common MPW forms", () => {
    expect(getWeeklyRequirement({ studentText: "60 MPW" }).minutes).toBe(60);
    expect(getWeeklyRequirement({ studentText: "30 MPW" }).minutes).toBe(30);
    expect(getWeeklyRequirement({ studentText: "45 MPW" }).minutes).toBe(45);
  });

  it("is case and spacing tolerant", () => {
    expect(getWeeklyRequirement({ studentText: "60mpw" }).minutes).toBe(60);
    expect(getWeeklyRequirement({ studentText: "  60   MPW  " }).minutes).toBe(60);
  });

  it("reads prose forms", () => {
    expect(getWeeklyRequirement({ studentText: "30 mins weekly" }).minutes).toBe(30);
    expect(getWeeklyRequirement({ studentText: "60 mins weekly" }).minutes).toBe(60);
  });

  it("reads a service-type prefix or suffix", () => {
    expect(getWeeklyRequirement({ studentText: "SI 30 MPW" }).minutes).toBe(30);
    expect(getWeeklyRequirement({ studentText: "30 MPW LI" }).minutes).toBe(30);
  });

  it("marks parsed values as parsed", () => {
    expect(getWeeklyRequirement({ studentText: "60 MPW" }).source).toBe("student");
  });
});

describe("getWeeklyRequirement — split services sum to a weekly total", () => {
  it("sums two weekly services", () => {
    expect(getWeeklyRequirement({ studentText: "SI- 30 MPW, LI- 30 MPW" }).minutes).toBe(60);
    expect(getWeeklyRequirement({ studentText: "ST: 30 MPW, LT: 30 MPW" }).minutes).toBe(60);
    expect(getWeeklyRequirement({ studentText: "30 MPW SI, LI 30 MPW" }).minutes).toBe(60);
  });

  it("counts only the weekly half of a mixed weekly/monthly entry", () => {
    expect(getWeeklyRequirement({ studentText: "45 MPW/180 MPM" }).minutes).toBe(45);
    expect(getWeeklyRequirement({ studentText: "45 MPW/ 180 MPM" }).minutes).toBe(45);
  });

  it("ignores a consult paired with a weekly service", () => {
    expect(getWeeklyRequirement({ studentText: "LI: 30 MPW SI: Consult" }).minutes).toBe(30);
  });

  it("does not double-count a single figure", () => {
    // "30 mins weekly" could match both patterns; it must still be 30.
    expect(getWeeklyRequirement({ studentText: "30 mins weekly" }).minutes).toBe(30);
  });
});

describe("getWeeklyRequirement — entries we deliberately do not track", () => {
  it("returns null for monthly-only entries", () => {
    for (const v of ["60 MPM", "120 MPM", "90 MPM", "180 MPM", "80 MPM", "30 MPM", "240 MPM", "SI: 120 MPM", "LI- 120 MPM", "SI- 60 MPM", "60 MPM, 60 MPM"]) {
      const r = getWeeklyRequirement({ studentText: v });
      expect(r.minutes, `${v} should not be tracked weekly`).toBeNull();
      expect(r.reason, `${v} should be flagged monthly`).toBe("monthly");
    }
  });

  it("returns null for other monthly phrasings", () => {
    expect(getWeeklyRequirement({ studentText: "ST: 120 min/mo" }).minutes).toBeNull();
    expect(getWeeklyRequirement({ studentText: "SI: 120/mo" }).minutes).toBeNull();
  });

  it("returns null for consult-only entries", () => {
    for (const v of ["Consult", "consult", "CONSULT", "Consult LI", "LI Consult", "SI Consult", "ST: consult"]) {
      const r = getWeeklyRequirement({ studentText: v });
      expect(r.minutes, `${v} should not be tracked`).toBeNull();
      expect(r.reason, `${v} should be flagged consult`).toBe("consult");
    }
  });

  it("returns null for empty or missing values", () => {
    expect(getWeeklyRequirement({ studentText: null }).reason).toBe("empty");
    expect(getWeeklyRequirement({ studentText: "" }).reason).toBe("empty");
    expect(getWeeklyRequirement({ studentText: "   " }).reason).toBe("empty");
  });

  it("flags genuinely unreadable text rather than guessing", () => {
    const r = getWeeklyRequirement({ studentText: "450 per quarter. Approx 1-2xs/week" });
    expect(r.minutes).toBeNull();
  });

  it("will not assume a period that the text never states", () => {
    // "30 mins SI" gives an amount but no weekly/monthly marker. Reading it as
    // weekly would invent a requirement, so it needs a manual override instead.
    expect(getWeeklyRequirement({ studentText: "30 mins SI" }).minutes).toBeNull();
  });
});

describe("getWeeklyRequirement — manual override", () => {
  it("wins over the parsed text", () => {
    const r = getWeeklyRequirement({ studentText: "60 MPW", override: 90 });
    expect(r.minutes).toBe(90);
    expect(r.source).toBe("override");
  });

  it("rescues an entry the parser cannot read", () => {
    const r = getWeeklyRequirement({ studentText: "450 per quarter. Approx 1-2xs/week", override: 35 });
    expect(r.minutes).toBe(35);
    expect(r.source).toBe("override");
  });

  it("is ignored when zero, negative or absent", () => {
    expect(getWeeklyRequirement({ studentText: "60 MPW", override: 0 }).source).toBe("student");
    expect(getWeeklyRequirement({ studentText: "60 MPW", override: -5 }).source).toBe("student");
    expect(getWeeklyRequirement({ studentText: "60 MPW" }).source).toBe("student");
  });
});

describe("getWeeklyRequirement — which record wins", () => {
  // These pairs are real conflicts between students.service_minutes and the
  // student's current IEP record. The IEP is the one kept current as IEPs are
  // revised, so it must win — reading the student record instead produced
  // wrong answers for live students.

  it("prefers the current IEP over a stale student record", () => {
    // Student record said monthly; the April IEP says 30 min weekly.
    const r = getWeeklyRequirement({ iepText: "30 MPW", studentText: "180 MPM" });
    expect(r.minutes).toBe(30);
    expect(r.source).toBe("iep");
  });

  it("does not over-report when the IEP reduced the minutes", () => {
    // Student record said 60; the May IEP says 30. Reading 60 would flag this
    // student as short every week despite being fully served.
    expect(getWeeklyRequirement({ iepText: "30 MPW", studentText: "60 MPW" }).minutes).toBe(30);
  });

  it("treats a consult-only IEP as an answer, not a blank", () => {
    // The critical case: falling back to the stale "30 MPW" here would flag a
    // consult-only student as owing 30 minutes a week, forever.
    const r = getWeeklyRequirement({ iepText: "Consult", studentText: "30 MPW" });
    expect(r.minutes).toBeNull();
    expect(r.reason).toBe("consult");
    expect(r.source).toBe("iep");
  });

  it("falls back to the student record when the IEP has no minutes recorded", () => {
    const r = getWeeklyRequirement({ iepText: "", studentText: "30 MPW SI, LI 30 MPW" });
    expect(r.minutes).toBe(60);
    expect(r.source).toBe("student");
  });

  it("falls back when the student has no IEP record at all", () => {
    const r = getWeeklyRequirement({ iepText: null, studentText: "60 MPW" });
    expect(r.minutes).toBe(60);
    expect(r.source).toBe("student");
  });

  it("lets a manual override beat both", () => {
    const r = getWeeklyRequirement({ iepText: "Consult", studentText: "30 MPW", override: 45 });
    expect(r.minutes).toBe(45);
    expect(r.source).toBe("override");
  });

  it("reports nothing when neither record has anything", () => {
    const r = getWeeklyRequirement({ iepText: null, studentText: null });
    expect(r.minutes).toBeNull();
    expect(r.source).toBe("none");
    expect(r.reason).toBe("empty");
  });

  it("returns the text it read, for display", () => {
    expect(getWeeklyRequirement({ iepText: "60 mpw", studentText: "60 MPW" }).text).toBe("60 mpw");
    expect(getWeeklyRequirement({ iepText: null, studentText: "60 MPW" }).text).toBe("60 MPW");
  });
});

describe("getSessionMinutes", () => {
  it("measures explicit time ranges", () => {
    expect(getSessionMinutes("9:00-9:30")).toBe(30);
    expect(getSessionMinutes("9:00 AM - 9:45 AM")).toBe(45);
    expect(getSessionMinutes("9:00–10:00 AM")).toBe(60);
    expect(getSessionMinutes("10:15-10:45 am")).toBe(30);
  });

  it("reads bare durations", () => {
    expect(getSessionMinutes("30 min")).toBe(30);
    expect(getSessionMinutes("45m")).toBe(45);
    expect(getSessionMinutes("60")).toBe(60);
  });

  it("treats an early bare hour as afternoon, matching the schedule grid", () => {
    // 1:00–1:30 PM, not 1:00–1:30 AM
    expect(getSessionMinutes("1:00-1:30")).toBe(30);
    expect(getSessionMinutes("2-2:30")).toBe(30);
  });

  it("falls back to a standard 30 when there is no readable time", () => {
    expect(getSessionMinutes(null)).toBe(30);
    expect(getSessionMinutes("")).toBe(30);
    expect(getSessionMinutes("morning")).toBe(30);
  });
});

describe("getSessionMinutes — the rule absences follow too", () => {
  it("reads the time actually entered, even when under 30", () => {
    // A real absence row: the slot held was only 15 minutes.
    expect(getSessionMinutes("8:30-8:45")).toBe(15);
  });

  it("falls back to a standard session when the time is blank", () => {
    // Blank absence rows exist; counting them as 0 is what made an absence
    // look like it wasn't counting at all.
    expect(getSessionMinutes("")).toBe(30);
    expect(getSessionMinutes(null)).toBe(30);
  });

  it("falls back rather than mis-reading a mistyped slot", () => {
    // Real values from absence rows — a typo must not silently change totals.
    expect(getSessionMinutes("12:15012:45")).toBe(30);
  });

  it("still reads a usable time out of a slot with trailing notes", () => {
    expect(getSessionMinutes("2:15-2:45- withdrawled")).toBe(30);
  });
});

describe("consult sessions", () => {
  it("recognises a consult and nothing else", () => {
    expect(isConsultSession("consult")).toBe(true);
    expect(isConsultSession("pull_out")).toBe(false);
    expect(isConsultSession("push_in")).toBe(false);
    expect(isConsultSession(null)).toBe(false);
    expect(isConsultSession(undefined)).toBe(false);
  });

  it("gives a consult no direct-service minutes, however long it ran", () => {
    for (const time of ["9:00-9:30", "45 min", "", null]) {
      expect(
        getDeliveredMinutes({ service_type: "consult", service_time: time })
      ).toBe(0);
    }
  });

  it("still counts pull-out and push-in at their logged length", () => {
    expect(getDeliveredMinutes({ service_type: "pull_out", service_time: "9:00-9:30" })).toBe(30);
    expect(getDeliveredMinutes({ service_type: "push_in", service_time: "9:00-9:45" })).toBe(45);
  });

  it("falls back to a standard session when the type is missing", () => {
    // Sessions logged before the field existed must keep counting.
    expect(getDeliveredMinutes({ service_time: "9:00-9:30" })).toBe(30);
    expect(getDeliveredMinutes({ service_type: null, service_time: null })).toBe(30);
  });

  it("a week of nothing but consults delivers zero minutes", () => {
    const week = [
      { service_type: "consult", service_time: "9:00-9:15" },
      { service_type: "consult", service_time: "10:00-10:10" },
    ];
    const delivered = week.reduce((sum, s) => sum + getDeliveredMinutes(s), 0);
    expect(delivered).toBe(0);
  });
});

describe("monthly requirement", () => {
  // Every spelling below is a real value from Rachel's records.
  it("reads the plain MPM forms", () => {
    for (const [text, mins] of [
      ["60 MPM", 60], ["120 MPM", 120], ["90 MPM", 90], ["30 MPM", 30], ["80 MPM", 80],
      ["LI- 120 MPM", 120], ["LI- 90 MPM", 90], ["SI- 60 MPM", 60],
      ["SI: 120 MPM", 120], ["SI: 240 MPM", 240],
    ] as [string, number][]) {
      expect(getMonthlyRequirement({ studentText: text }).minutes, text).toBe(mins);
    }
  });

  it("sums a split monthly service", () => {
    expect(getMonthlyRequirement({ studentText: "SI: 180 MPM, LI: 60 MPM" }).minutes).toBe(240);
  });

  it("reads the monthly half of a mixed weekly/monthly entry", () => {
    expect(getMonthlyRequirement({ studentText: "45 MPW/ 180 MPM" }).minutes).toBe(180);
    // ...and the weekly reader still sees only the weekly half.
    expect(getWeeklyRequirement({ studentText: "45 MPW/ 180 MPM" }).minutes).toBe(45);
  });

  it("reads a monthly figure sitting beside a consult", () => {
    expect(getMonthlyRequirement({ studentText: "ST: consult, LI 60 MPM" }).minutes).toBe(60);
  });

  it("returns null when nothing monthly is named", () => {
    for (const text of ["30 MPW", "Consult", "", "SI- 30 MPW, LI- 30 MPW"]) {
      expect(getMonthlyRequirement({ studentText: text }).minutes, text).toBeNull();
    }
  });

  it("prefers the current IEP over the student record, and ignores the weekly override", () => {
    expect(
      getMonthlyRequirement({ iepText: "90 MPM", studentText: "120 MPM" }).minutes
    ).toBe(90);
  });
});

describe("requiresConsult", () => {
  it("is true for every consult spelling in the records", () => {
    for (const text of [
      "Consult", "consult", "CONSULT", "LI Consult",
      "LI 30 MPW SI Consult", "LI: 30 MPW SI: Consult",
      "LI: 60 MPW, SI: Consult", "ST: consult, LI 60 MPM",
    ]) {
      expect(requiresConsult({ studentText: text }), text).toBe(true);
    }
  });

  it("is false when no consult is named", () => {
    for (const text of ["30 MPW", "120 MPM", "", "SI- 30 MPW, LI- 30 MPW"]) {
      expect(requiresConsult({ studentText: text }), text).toBe(false);
    }
  });

  it("follows the same precedence as the minutes: current IEP wins", () => {
    // An IEP rewritten to drop the consult stops owing one, even if the older
    // imported record still says so.
    expect(requiresConsult({ iepText: "30 MPW", studentText: "Consult" })).toBe(false);
    expect(requiresConsult({ iepText: "Consult", studentText: "30 MPW" })).toBe(true);
  });
});

describe("isMonthlyOnly", () => {
  it("is true for a student whose whole service is a consult", () => {
    for (const text of ["Consult", "consult", "CONSULT", "LI Consult"]) {
      expect(isMonthlyOnly({ studentText: text }), text).toBe(true);
    }
  });

  it("is false when a consult sits alongside weekly minutes", () => {
    // These three still owe their weekly sessions, so they stay on the
    // weekly lists.
    for (const text of [
      "LI 30 MPW SI Consult",
      "LI: 30 MPW SI: Consult",
      "LI: 60 MPW, SI: Consult",
    ]) {
      expect(isMonthlyOnly({ studentText: text }), text).toBe(false);
    }
  });

  it("is true when a consult sits alongside MONTHLY minutes", () => {
    // Monthly minutes are not a weekly obligation, so a weekly list still
    // has nothing to say about this student.
    expect(isMonthlyOnly({ studentText: "ST: consult, LI 60 MPM" })).toBe(true);
  });

  it("is false once a weekly override is set by hand", () => {
    expect(isMonthlyOnly({ studentText: "Consult", override: 30 })).toBe(false);
  });

  it("is false for students with weekly minutes, or none recorded", () => {
    // "120 MPM" used to belong here, when this only covered consults. It is
    // now monthly-only too, and covered in the monthly-minutes group below.
    for (const text of ["30 MPW", "", "SI- 30 MPW, LI- 30 MPW"]) {
      expect(isMonthlyOnly({ studentText: text }), JSON.stringify(text)).toBe(false);
    }
  });

  it("follows the current IEP, not the older student record", () => {
    // An IEP rewritten from consult to real minutes puts them back on the
    // weekly list; the reverse takes them off it.
    expect(isMonthlyOnly({ iepText: "30 MPW", studentText: "Consult" })).toBe(false);
    expect(isMonthlyOnly({ iepText: "Consult", studentText: "30 MPW" })).toBe(true);
  });
});

describe("isMonthlyOnly, monthly-minutes students", () => {
  it("is true for students on monthly minutes alone", () => {
    for (const text of ["60 MPM", "120 MPM", "SI: 180 MPM, LI: 60 MPM", "LI- 90 MPM"]) {
      expect(isMonthlyOnly({ studentText: text }), text).toBe(true);
    }
  });

  it("is false when weekly minutes sit alongside the monthly ones", () => {
    // "45 MPW/ 180 MPM" owes 45 minutes every week, so the weekly list
    // still applies to them.
    expect(isMonthlyOnly({ studentText: "45 MPW/ 180 MPM" })).toBe(false);
  });

  it("stays false for blank or unreadable minutes, so a real gap is not hidden", () => {
    for (const text of ["", "   ", "see IEP", "450 per quarter"]) {
      expect(isMonthlyOnly({ studentText: text }), JSON.stringify(text)).toBe(false);
    }
  });

  it("is false once a weekly override is set by hand", () => {
    expect(isMonthlyOnly({ studentText: "120 MPM", override: 30 })).toBe(false);
  });
});
