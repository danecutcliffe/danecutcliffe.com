import { describe, expect, it } from 'vitest';
import { buildLabourCostBreakdown, buildLabourCostBreakdownAcrossPayPeriods } from '../labour';
import { computeEntryHours, computeTimeSummary } from '../timecardHours';
import {
  breakEntry,
  employeeProfile,
  jobCodes,
  jobSites,
  payPeriodSettings,
  paidBreakProfile,
  resetEntrySequence,
  overtimeSettings,
  workEntry,
} from '../../test/fixtures/timeMathFixtures';

function profilesById(profiles = [employeeProfile]) {
  return new Map(profiles.map((profile) => [profile.id, profile]));
}

describe('computeEntryHours', () => {
  it('charges a break at a job switch to the preceding same-day work entry', () => {
    resetEntrySequence();
    const firstJob = workEntry({ id: 'work-a', jobCodeId: 'job-qa0358', clockIn: '2026-06-02T11:00:00.000Z', hours: 4 });
    const breakAtSwitch = breakEntry({ id: 'break-at-switch', clockIn: '2026-06-02T15:00:00.000Z', hours: 0.5 });
    const secondJob = workEntry({ id: 'work-b', jobCodeId: 'job-other', clockIn: '2026-06-02T15:30:00.000Z', hours: 4.5 });

    const result = computeEntryHours([firstJob, breakAtSwitch, secondJob], profilesById(), overtimeSettings(48), new Date('2026-06-03T12:00:00.000Z'));

    expect(result.byEntryId.get(firstJob.id)?.unpaidBreakHours).toBeCloseTo(0.5, 5);
    expect(result.byEntryId.get(firstJob.id)?.paidHours).toBeCloseTo(3.5, 5);
    expect(result.byEntryId.get(secondJob.id)?.paidHours).toBeCloseTo(4.5, 5);
  });

  it('lets orphan breaks consume paid allowance before later attributed breaks', () => {
    resetEntrySequence();
    const orphanPaidBreak = breakEntry({ id: 'orphan-paid', userId: paidBreakProfile.id, clockIn: '2026-06-02T11:00:00.000Z', hours: 20 / 60 });
    const work = workEntry({ id: 'paid-work', userId: paidBreakProfile.id, clockIn: '2026-06-02T12:00:00.000Z', hours: 2 });
    const attributedBreak = breakEntry({ id: 'paid-break', userId: paidBreakProfile.id, clockIn: '2026-06-02T13:00:00.000Z', hours: 0.5 });

    const result = computeEntryHours([orphanPaidBreak, work, attributedBreak], profilesById([paidBreakProfile]), overtimeSettings(48), new Date('2026-06-03T12:00:00.000Z'));

    expect(result.unattributedBreakHours).toBeCloseTo(0, 5);
    expect(result.byEntryId.get(work.id)?.paidBreakHours).toBeCloseTo(10 / 60, 5);
    expect(result.byEntryId.get(work.id)?.unpaidBreakHours).toBeCloseTo(20 / 60, 5);
    expect(result.byEntryId.get(work.id)?.paidHours).toBeCloseTo(5 / 3, 5);
  });

  it('surfaces unpaid orphan break time instead of silently absorbing it', () => {
    resetEntrySequence();
    const orphanBreak = breakEntry({ id: 'orphan-unpaid', clockIn: '2026-06-02T13:00:00.000Z', hours: 0.5 });

    const result = computeEntryHours([orphanBreak], profilesById(), overtimeSettings(48), new Date('2026-06-03T12:00:00.000Z'));

    expect(result.unattributedBreakHours).toBeCloseTo(0.5, 5);
  });

  it('attributes weekly overtime chronologically across entries', () => {
    resetEntrySequence();
    const first = workEntry({ id: 'first-eight', clockIn: '2026-06-01T12:00:00.000Z', hours: 8 });
    const second = workEntry({ id: 'second-four', jobCodeId: 'job-other', clockIn: '2026-06-02T12:00:00.000Z', hours: 4 });

    const result = computeEntryHours([first, second], profilesById(), overtimeSettings(8), new Date('2026-06-03T12:00:00.000Z'));

    expect(result.byEntryId.get(first.id)?.regularHours).toBeCloseTo(8, 5);
    expect(result.byEntryId.get(first.id)?.otHours).toBeCloseTo(0, 5);
    expect(result.byEntryId.get(second.id)?.regularHours).toBeCloseTo(0, 5);
    expect(result.byEntryId.get(second.id)?.otHours).toBeCloseTo(4, 5);
  });
});

describe('computeTimeSummary', () => {
  it('summarizes payroll-facing UI totals from canonical entry hours', () => {
    resetEntrySequence();
    const qaWork = workEntry({ id: 'summary-qa-work', jobCodeId: 'job-qa0358', clockIn: '2026-06-02T12:00:00.000Z', hours: 8.08 });
    const qaBreak = breakEntry({ id: 'summary-qa-break', clockIn: '2026-06-02T16:00:00.000Z', hours: 0.6 });

    const summary = computeTimeSummary([qaWork, qaBreak], employeeProfile, overtimeSettings(48), new Date('2026-06-03T12:00:00.000Z'));

    expect(summary.grossWorkHours).toBe(8.08);
    expect(summary.breakHours).toBe(0.6);
    expect(summary.unpaidBreakHours).toBe(0.6);
    expect(summary.netWorkHours).toBe(7.48);
    expect(summary.regularHours).toBe(7.48);
    expect(summary.grossPay).toBe(134.64);
  });

  it('surfaces orphan unpaid break time without hiding it in net work hours', () => {
    resetEntrySequence();
    const orphanBreak = breakEntry({ id: 'summary-orphan-break', clockIn: '2026-06-02T16:00:00.000Z', hours: 0.5 });

    const summary = computeTimeSummary([orphanBreak], employeeProfile, overtimeSettings(48), new Date('2026-06-03T12:00:00.000Z'));

    expect(summary.netWorkHours).toBe(0);
    expect(summary.unpaidBreakHours).toBe(0.5);
    expect(summary.unattributedBreakHours).toBe(0.5);
  });

  it('summarizes paid-break allowance consumption through orphan and attributed breaks', () => {
    resetEntrySequence();
    const orphanPaidBreak = breakEntry({ id: 'summary-orphan-paid', userId: paidBreakProfile.id, clockIn: '2026-06-02T11:00:00.000Z', hours: 20 / 60 });
    const work = workEntry({ id: 'summary-paid-work', userId: paidBreakProfile.id, clockIn: '2026-06-02T12:00:00.000Z', hours: 2 });
    const attributedBreak = breakEntry({ id: 'summary-paid-break', userId: paidBreakProfile.id, clockIn: '2026-06-02T13:00:00.000Z', hours: 0.5 });

    const summary = computeTimeSummary([orphanPaidBreak, work, attributedBreak], paidBreakProfile, overtimeSettings(48), new Date('2026-06-03T12:00:00.000Z'));

    expect(summary.breakHours).toBe(0.83);
    expect(summary.paidBreakHours).toBe(0.5);
    expect(summary.unpaidBreakHours).toBe(0.33);
    expect(summary.netWorkHours).toBe(1.67);
  });
});

describe('labour cost regression fixtures', () => {
  it('costs Emmanuel QA0358 from QA0358 net hours, not a gross-hour share of all jobs', () => {
    resetEntrySequence();
    const qaWork = workEntry({ id: 'emmanuel-qa', jobCodeId: 'job-qa0358', clockIn: '2026-06-02T12:00:00.000Z', hours: 8.08 });
    const qaBreak = breakEntry({ id: 'emmanuel-qa-break', clockIn: '2026-06-02T16:00:00.000Z', hours: 0.6 });
    const otherWorkA = workEntry({ id: 'emmanuel-other-a', jobCodeId: 'job-qs0358', clockIn: '2026-05-28T12:00:00.000Z', hours: 8 });
    const otherBreakA = breakEntry({ id: 'emmanuel-other-break-a', clockIn: '2026-05-28T16:00:00.000Z', hours: 0.5 });
    const otherWorkB = workEntry({ id: 'emmanuel-other-b', jobCodeId: 'job-other', clockIn: '2026-06-01T12:00:00.000Z', hours: 8 });
    const otherBreakB = breakEntry({ id: 'emmanuel-other-break-b', clockIn: '2026-06-01T16:00:00.000Z', hours: 0.5 });

    const breakdown = buildLabourCostBreakdown({
      entries: [otherWorkA, otherBreakA, otherWorkB, otherBreakB, qaWork, qaBreak],
      profiles: [employeeProfile],
      jobSites,
      jobCodes,
      grossUpSchedule: [{ effectiveDate: '2026-01-01', multiplier: 1.25 }],
      overtimeSettings: overtimeSettings(48),
      now: new Date('2026-06-03T12:00:00.000Z'),
    });
    const qaJob = breakdown.properties.flatMap((property) => property.jobs).find((job) => job.jobCodeLabel.includes('QA0358'));

    expect(qaJob?.payableHours).toBeCloseTo(7.48, 5);
    expect(qaJob?.grossPay).toBeCloseTo(134.64, 2);
    expect(qaJob?.loadedCost).toBeCloseTo(168.30, 2);
  });

  it('costs labour from displayed two-decimal payable hours, not hidden precision', () => {
    resetEntrySequence();
    const firstWork = workEntry({ id: 'precision-labour-a', jobCodeId: 'job-qa0358', clockIn: '2026-06-02T12:00:00.000Z', hours: 7.484 });
    const secondWork = workEntry({ id: 'precision-labour-b', jobCodeId: 'job-qa0358', clockIn: '2026-06-03T12:00:00.000Z', hours: 0.335 });

    const breakdown = buildLabourCostBreakdown({
      entries: [firstWork, secondWork],
      profiles: [employeeProfile],
      jobSites,
      jobCodes,
      grossUpSchedule: [{ effectiveDate: '2026-01-01', multiplier: 1.25 }],
      overtimeSettings: overtimeSettings(48),
      now: new Date('2026-06-03T12:00:00.000Z'),
    });
    const qaJob = breakdown.properties.flatMap((property) => property.jobs).find((job) => job.jobCodeLabel.includes('QA0358'));

    expect(qaJob?.payableHours).toBe(7.82);
    expect(qaJob?.grossPay).toBe(140.76);
    expect(qaJob?.loadedCost).toBe(175.95);
  });

  it('sorts employee job breakdowns by displayed loaded cost, not gross pay', () => {
    resetEntrySequence();
    const loadedEmployee = {
      ...employeeProfile,
      id: 'loaded-employee',
      email: 'loaded-employee@example.com',
      firstName: 'Loaded',
      lastName: 'Employee',
      workerType: 'employee' as const,
      contractorHstApplicable: false,
      hourlyRate: 20,
    };
    const lowerLoadedContractor = {
      ...employeeProfile,
      id: 'lower-loaded-contractor',
      email: 'lower-loaded-contractor@example.com',
      firstName: 'Lower Loaded',
      lastName: 'Contractor',
      workerType: 'contractor' as const,
      contractorHstApplicable: false,
      hourlyRate: 30,
    };
    const employeeWork = workEntry({ id: 'loaded-employee-work', userId: loadedEmployee.id, jobCodeId: 'job-qa0358', clockIn: '2026-06-02T12:00:00.000Z', hours: 10 });
    const contractorWork = workEntry({ id: 'lower-loaded-contractor-work', userId: lowerLoadedContractor.id, jobCodeId: 'job-qa0358', clockIn: '2026-06-02T12:00:00.000Z', hours: 8 });

    const breakdown = buildLabourCostBreakdown({
      entries: [employeeWork, contractorWork],
      profiles: [loadedEmployee, lowerLoadedContractor],
      jobSites,
      jobCodes,
      grossUpSchedule: [{ effectiveDate: '2026-01-01', multiplier: 1.25 }],
      overtimeSettings: overtimeSettings(48),
      now: new Date('2026-06-03T12:00:00.000Z'),
    });
    const qaJob = breakdown.properties.flatMap((property) => property.jobs).find((job) => job.jobCodeLabel.includes('QA0358'));
    const mergedBreakdown = buildLabourCostBreakdownAcrossPayPeriods({
      entries: [employeeWork, contractorWork],
      profiles: [loadedEmployee, lowerLoadedContractor],
      jobSites,
      jobCodes,
      grossUpSchedule: [{ effectiveDate: '2026-01-01', multiplier: 1.25 }],
      payPeriodSettings,
      now: new Date('2026-06-03T12:00:00.000Z'),
    });
    const mergedQaJob = mergedBreakdown.properties.flatMap((property) => property.jobs).find((job) => job.jobCodeLabel.includes('QA0358'));

    expect(qaJob?.employees.map((employee) => employee.employeeName)).toEqual(['Loaded Employee', 'Lower Loaded Contractor']);
    expect(qaJob?.employees.map((employee) => employee.grossPay)).toEqual([200, 240]);
    expect(qaJob?.employees.map((employee) => employee.loadedCost)).toEqual([250, 240]);
    expect(mergedQaJob?.employees.map((employee) => employee.employeeName)).toEqual(['Loaded Employee', 'Lower Loaded Contractor']);
  });
});

describe('paid lunch minimum hours', () => {
  const now = new Date('2026-10-02T12:00:00.000Z');
  const day = (dateKey: string, workHours: number, breakStartUtc: string) => {
    resetEntrySequence();
    return [
      workEntry({ id: `work-${dateKey}`, userId: paidBreakProfile.id, clockIn: `${dateKey}T11:00:00.000Z`, hours: workHours }),
      breakEntry({ id: `break-${dateKey}`, userId: paidBreakProfile.id, clockIn: `${dateKey}T${breakStartUtc}:00.000Z`, hours: 0.5 }),
    ];
  };

  it('pays lunch when productive time reaches exactly 7.5 hours', () => {
    const summary = computeTimeSummary(day('2026-09-29', 8, '15:00'), paidBreakProfile, overtimeSettings(), now);
    expect(summary.paidBreakHours).toBeCloseTo(0.5, 2);
    expect(summary.unpaidBreakHours).toBeCloseTo(0, 2);
    expect(summary.netWorkHours).toBeCloseTo(8, 2);
  });

  it('does not pay lunch when productive time is under 7.5 hours', () => {
    const summary = computeTimeSummary(day('2026-09-29', 7.5, '15:00'), paidBreakProfile, overtimeSettings(), now);
    expect(summary.paidBreakHours).toBeCloseTo(0, 2);
    expect(summary.unpaidBreakHours).toBeCloseTo(0.5, 2);
    expect(summary.netWorkHours).toBeCloseTo(7, 2);
  });

  it('applies from the effective date itself', () => {
    const summary = computeTimeSummary(day('2026-09-28', 6, '14:00'), paidBreakProfile, overtimeSettings(), now);
    expect(summary.unpaidBreakHours).toBeCloseTo(0.5, 2);
    expect(summary.netWorkHours).toBeCloseTo(5.5, 2);
  });

  it('leaves days before the effective date on the old rule', () => {
    const summary = computeTimeSummary(day('2026-09-25', 7.5, '15:00'), paidBreakProfile, overtimeSettings(), now);
    expect(summary.paidBreakHours).toBeCloseTo(0.5, 2);
    expect(summary.netWorkHours).toBeCloseTo(7.5, 2);
  });
});

describe('PEI overtime (from 2026-06-30)', () => {
  const now = new Date('2026-10-02T12:00:00.000Z');
  const averagingProfile = { ...paidBreakProfile, otAveragingTwoWeek: true };
  const contractorProfile = { ...paidBreakProfile, workerType: 'contractor' as const };

  // One shift per day, Mon-Fri from 08:00 Atlantic, each with a 30-minute paid lunch
  // at noon. `workHours` is actual work time per day (lunch excluded).
  const week = (mondayKey: string, workHoursPerDay: number[], userId = paidBreakProfile.id) => workHoursPerDay.flatMap((workHours, index) => {
    const dateKey = new Date(Date.parse(`${mondayKey}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
    return [
      workEntry({ id: `work-${userId}-${dateKey}`, userId, clockIn: `${dateKey}T11:00:00.000Z`, hours: workHours + 0.5 }),
      breakEntry({ id: `break-${userId}-${dateKey}`, userId, clockIn: `${dateKey}T15:00:00.000Z`, hours: 0.5 }),
    ];
  });

  it('standard employee: paid lunches do not count toward the 44-hour week', () => {
    resetEntrySequence();
    const summary = computeTimeSummary(week('2026-07-13', [8.6, 8.6, 8.6, 8.6, 8.6]), paidBreakProfile, overtimeSettings(), now);
    expect(summary.paidBreakHours).toBeCloseTo(2.5, 2);
    expect(summary.netWorkHours).toBeCloseTo(45.5, 2);
    expect(summary.overtimeHours).toBeCloseTo(0, 2);
  });

  it('standard employee: 46 work hours + 2.5 paid lunch hours is 2 OT, not 4.5', () => {
    resetEntrySequence();
    const entries = week('2026-07-13', [9.2, 9.2, 9.2, 9.2, 9.2]);
    const summary = computeTimeSummary(entries, paidBreakProfile, overtimeSettings(), now);
    expect(summary.netWorkHours).toBeCloseTo(48.5, 2);
    expect(summary.overtimeHours).toBeCloseTo(2, 2);
    expect(summary.regularHours).toBeCloseTo(46.5, 2);
  });

  it('attributes OT only to the work entry that crosses the threshold, never to the lunch', () => {
    resetEntrySequence();
    const entries = week('2026-07-13', [9.2, 9.2, 9.2, 9.2, 9.2]);
    const { byEntryId } = computeEntryHours(entries, profilesById([paidBreakProfile]), overtimeSettings(), now);
    const friday = byEntryId.get(`work-${paidBreakProfile.id}-2026-07-17`);
    const thursday = byEntryId.get(`work-${paidBreakProfile.id}-2026-07-16`);
    expect(thursday?.otHours).toBeCloseTo(0, 5);
    expect(friday?.otHours).toBeCloseTo(2, 5);
    expect(friday?.paidBreakHours).toBeCloseTo(0.5, 5);
    expect(friday?.regularHours).toBeCloseTo(7.7, 5);
  });

  it('two-week averaging: 40 + 47 work hours is 0 OT', () => {
    resetEntrySequence();
    const entries = [...week('2026-07-13', [8, 8, 8, 8, 8]), ...week('2026-07-20', [9.4, 9.4, 9.4, 9.4, 9.4])];
    expect(computeTimeSummary(entries, averagingProfile, overtimeSettings(), now).overtimeHours).toBeCloseTo(0, 2);
    expect(computeTimeSummary(entries, paidBreakProfile, overtimeSettings(), now).overtimeHours).toBeCloseTo(3, 2);
  });

  it('two-week averaging: 50 + 40 work hours is 2 OT', () => {
    resetEntrySequence();
    const entries = [...week('2026-07-13', [10, 10, 10, 10, 10]), ...week('2026-07-20', [8, 8, 8, 8, 8])];
    expect(computeTimeSummary(entries, averagingProfile, overtimeSettings(), now).overtimeHours).toBeCloseTo(2, 2);
  });

  it('two-week averaging: a single week summary still uses the whole pay period', () => {
    resetEntrySequence();
    const firstWeek = week('2026-07-13', [10, 10, 10, 10, 10]);
    const secondWeek = week('2026-07-20', [8, 8, 8, 8, 8]);
    const summary = computeTimeSummary(secondWeek, averagingProfile, overtimeSettings(), now, [...firstWeek, ...secondWeek]);
    expect(summary.overtimeHours).toBeCloseTo(2, 2);
  });

  it('contractors never earn overtime', () => {
    resetEntrySequence();
    const summary = computeTimeSummary(week('2026-07-13', [10, 10, 10, 10, 10]), contractorProfile, overtimeSettings(), now);
    expect(summary.overtimeHours).toBe(0);
  });

  it('keeps the legacy weekly threshold before 2026-06-30', () => {
    resetEntrySequence();
    const summary = computeTimeSummary(week('2026-06-15', [9.2, 9.2, 9.2, 9.2, 9.2]), paidBreakProfile, overtimeSettings(48), now);
    expect(summary.overtimeHours).toBeCloseTo(0, 2);
  });
});

describe('paid lunch 7-minute grace', () => {
  const now = new Date('2026-11-10T12:00:00.000Z');
  // 08:00 Atlantic start (UTC-3 until Nov 1); break at noon.
  const day = (dateKey: string, productiveMinutes: number) => {
    resetEntrySequence();
    return [
      workEntry({ id: `work-${dateKey}`, userId: paidBreakProfile.id, clockIn: `${dateKey}T11:00:00.000Z`, hours: (productiveMinutes + 30) / 60 }),
      breakEntry({ id: `break-${dateKey}`, userId: paidBreakProfile.id, clockIn: `${dateKey}T15:00:00.000Z`, hours: 0.5 }),
    ];
  };

  it('pays lunch within 7 minutes of 7.5 hours from 2026-10-26', () => {
    expect(computeTimeSummary(day('2026-10-30', 443), paidBreakProfile, overtimeSettings(), now).paidBreakHours).toBeCloseTo(0.5, 2);
  });

  it('does not pay lunch more than 7 minutes short', () => {
    expect(computeTimeSummary(day('2026-10-30', 442), paidBreakProfile, overtimeSettings(), now).paidBreakHours).toBeCloseTo(0, 2);
  });

  it('keeps the strict 7.5-hour minimum before 2026-10-26', () => {
    expect(computeTimeSummary(day('2026-10-14', 443), paidBreakProfile, overtimeSettings(), now).paidBreakHours).toBeCloseTo(0, 2);
  });
});

describe('overtime reassignment', () => {
  const now = new Date('2026-06-10T12:00:00.000Z');
  // Legacy-era week (48h threshold): 4 x 10h on job-other, then 12h on job-qa0358 -> 4h OT on Friday.
  function week() {
    resetEntrySequence();
    const days = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'].map((day, index) => workEntry({ id: `other-${index}`, jobCodeId: 'job-other', clockIn: `${day}T11:00:00.000Z`, hours: 10 }));
    const friday = workEntry({ id: 'friday', jobCodeId: 'job-qa0358', clockIn: '2026-06-05T11:00:00.000Z', hours: 12 });
    return { entries: [...days, friday], friday, thursday: days[3] };
  }
  const reassignment = (hours: number, targetJobCodeId = 'job-other') => ({
    id: 'r1', userId: employeeProfile.id, sourceEntryId: 'friday', targetJobCodeId, hours, reason: 'Test', createdAt: '2026-06-06T12:00:00.000Z',
  });

  it('moves overtime to the latest shift on the target job without changing paid hours', () => {
    const { entries, friday, thursday } = week();
    const before = computeEntryHours(entries, profilesById(), overtimeSettings(48), now);
    expect(before.byEntryId.get(friday.id)?.otHours).toBeCloseTo(4, 5);

    const result = computeEntryHours(entries, profilesById(), overtimeSettings(48), now, [reassignment(3)]);
    const fri = result.byEntryId.get(friday.id)!;
    const thu = result.byEntryId.get(thursday.id)!;
    expect(fri.otHours).toBeCloseTo(1, 5);
    expect(fri.regularHours).toBeCloseTo(11, 5);
    expect(fri.otReassignedOutHours).toBeCloseTo(3, 5);
    expect(thu.otHours).toBeCloseTo(3, 5);
    expect(thu.regularHours).toBeCloseTo(7, 5);
    expect(thu.otReassignedInHours).toBeCloseTo(3, 5);
    expect(fri.paidHours).toBeCloseTo(12, 5);
    expect(thu.paidHours).toBeCloseTo(10, 5);
    expect(result.reassignments.get('r1')).toEqual({ requestedHours: 3, appliedHours: 3, needsReview: false });
  });

  it('never changes the employee totals or gross pay', () => {
    const { entries } = week();
    const plain = computeTimeSummary(entries, employeeProfile, overtimeSettings(48), now);
    const totalsWith = computeEntryHours(entries, profilesById(), overtimeSettings(48), now, [reassignment(3)]);
    const ot = [...totalsWith.byEntryId.values()].reduce((sum, hours) => sum + hours.otHours, 0);
    const regular = [...totalsWith.byEntryId.values()].reduce((sum, hours) => sum + hours.regularHours, 0);
    expect(ot).toBeCloseTo(plain.overtimeHours, 2);
    expect(regular).toBeCloseTo(plain.regularHours, 2);
  });

  it('caps at the overtime the shift carries and flags the shortfall', () => {
    const { entries, friday } = week();
    const result = computeEntryHours(entries, profilesById(), overtimeSettings(48), now, [reassignment(6)]);
    expect(result.byEntryId.get(friday.id)?.otHours).toBeCloseTo(0, 5);
    expect(result.reassignments.get('r1')).toMatchObject({ requestedHours: 6, appliedHours: 4, needsReview: true });
  });

  it('applies nothing when the target job was not worked in the same overtime pool', () => {
    const { entries, friday } = week();
    const result = computeEntryHours(entries, profilesById(), overtimeSettings(48), now, [reassignment(2, 'job-elsewhere')]);
    expect(result.byEntryId.get(friday.id)?.otHours).toBeCloseTo(4, 5);
    expect(result.reassignments.get('r1')).toMatchObject({ appliedHours: 0, needsReview: true });
  });

  it('moves labour cost between jobs while the total stays the same', () => {
    const { entries } = week();
    const base = { entries, profiles: [employeeProfile], jobSites, jobCodes, grossUpSchedule: [], overtimeSettings: overtimeSettings(48), now };
    const plain = buildLabourCostBreakdown(base);
    const moved = buildLabourCostBreakdown({ ...base, otReassignments: [reassignment(3)] });
    expect(moved.grossPay).toBeCloseTo(plain.grossPay, 2);
    expect(moved.overtimeHours).toBeCloseTo(plain.overtimeHours, 2);
    const otByJob = (breakdown: typeof plain) => new Map(breakdown.properties.flatMap((property) => property.jobs.map((job) => [job.jobCodeId, job.otHours] as const)));
    expect(otByJob(moved).get('job-other')).toBeCloseTo(3, 2);
    expect(otByJob(moved).get('job-qa0358')).toBeCloseTo(1, 2);
  });
});

describe('overtime reassignment chaining', () => {
  it('never moves overtime a shift only received from another reassignment', () => {
    resetEntrySequence();
    const days = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'].map((day, index) => workEntry({ id: `other-${index}`, jobCodeId: 'job-other', clockIn: `${day}T11:00:00.000Z`, hours: 10 }));
    const friday = workEntry({ id: 'friday', jobCodeId: 'job-qa0358', clockIn: '2026-06-05T11:00:00.000Z', hours: 12 });
    const first = { id: 'r1', userId: employeeProfile.id, sourceEntryId: 'friday', targetJobCodeId: 'job-other', hours: 3, reason: 'A', createdAt: '2026-06-06T12:00:00.000Z' };
    // Thursday (other-3) now holds 3h of received OT and no OT of its own.
    const chained = { id: 'r2', userId: employeeProfile.id, sourceEntryId: 'other-3', targetJobCodeId: 'job-qa0358', hours: 3, reason: 'B', createdAt: '2026-06-06T13:00:00.000Z' };
    const result = computeEntryHours([...days, friday], new Map([[employeeProfile.id, employeeProfile]]), overtimeSettings(48), new Date('2026-06-10T12:00:00.000Z'), [first, chained]);
    expect(result.reassignments.get('r2')).toMatchObject({ appliedHours: 0, needsReview: true });
    expect(result.byEntryId.get('friday')?.otHours).toBeCloseTo(1, 5);
    expect(result.byEntryId.get('other-3')?.otHours).toBeCloseTo(3, 5);
  });
});

describe('overtime reassignment after the source shift changes job', () => {
  it('flags it for review instead of silently netting to zero', () => {
    resetEntrySequence();
    const days = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'].map((day, index) => workEntry({ id: `d-${index}`, jobCodeId: 'job-other', clockIn: `${day}T11:00:00.000Z`, hours: 10 }));
    const friday = workEntry({ id: 'fri', jobCodeId: 'job-other', clockIn: '2026-06-05T11:00:00.000Z', hours: 12 });
    const reassignment = { id: 'r', userId: employeeProfile.id, sourceEntryId: 'fri', targetJobCodeId: 'job-other', hours: 2, reason: 'Made before the job edit', createdAt: '2026-06-06T12:00:00.000Z' };
    const result = computeEntryHours([...days, friday], new Map([[employeeProfile.id, employeeProfile]]), overtimeSettings(48), new Date('2026-06-10T12:00:00.000Z'), [reassignment]);
    expect(result.reassignments.get('r')).toMatchObject({ appliedHours: 0, needsReview: true });
    expect(result.byEntryId.get('fri')?.otHours).toBeCloseTo(4, 5);
  });
});

describe('overtime reassignment keeps rounded payroll totals exact', () => {
  // Deterministic pseudo-random generator so failures are reproducible.
  function rng(seed: number) {
    let state = seed;
    return () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
  }
  const round2 = (value: number) => Math.round(value * 100) / 100;
  const jobs = ['job-qa0358', 'job-other', 'job-elsewhere'];

  it('leaves the rounded regular, overtime and total hours unchanged across 500 random weeks', () => {
    const now = new Date('2026-06-20T12:00:00.000Z');
    for (let seed = 1; seed <= 500; seed += 1) {
      const random = rng(seed);
      resetEntrySequence();
      const entries = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06'].flatMap((day, dayIndex) => {
        const shifts = 1 + Math.floor(random() * 2);
        let start = new Date(`${day}T11:00:00.000Z`).getTime();
        return Array.from({ length: shifts }, (_, shiftIndex) => {
          const minutes = 120 + Math.floor(random() * 420);
          const entry = workEntry({ id: `s${seed}-${dayIndex}-${shiftIndex}`, jobCodeId: jobs[Math.floor(random() * jobs.length)], clockIn: new Date(start).toISOString(), hours: minutes / 60 });
          start += minutes * 60_000;
          return entry;
        });
      });
      const plain = computeEntryHours(entries, profilesById(), overtimeSettings(48), now);
      const sources = entries.filter((entry) => (plain.byEntryId.get(entry.id)?.otHours ?? 0) > 0.01);
      const reassignments = sources.slice(0, 2).map((source, index) => ({
        id: `r${seed}-${index}`,
        userId: employeeProfile.id,
        sourceEntryId: source.id,
        targetJobCodeId: jobs.find((job) => job !== source.jobCodeId)!,
        hours: round2(0.01 + random() * 6),
        reason: 'Fuzz',
        createdAt: `2026-06-10T12:00:0${index}.000Z`,
      }));
      const moved = computeEntryHours(entries, profilesById(), overtimeSettings(48), now, reassignments);

      // Mirrors the reports: round each shift to hundredths, then add.
      const totals = (result: typeof plain) => {
        let regular = 0;
        let ot = 0;
        entries.forEach((entry) => {
          const hours = result.byEntryId.get(entry.id)!;
          regular += round2(hours.regularHours);
          ot += round2(hours.otHours);
          expect(hours.regularHours).toBeGreaterThanOrEqual(-1e-9);
          expect(hours.otHours).toBeGreaterThanOrEqual(-1e-9);
        });
        return { regular: round2(regular), ot: round2(ot) };
      };
      expect(totals(moved), `seed ${seed}`).toEqual(totals(plain));
      entries.forEach((entry) => {
        expect(round2(moved.byEntryId.get(entry.id)!.paidHours)).toBe(round2(plain.byEntryId.get(entry.id)!.paidHours));
      });
      // Every applied move is a whole number of hundredths.
      moved.reassignments.forEach((result) => {
        expect(Math.abs(result.appliedHours * 100 - Math.round(result.appliedHours * 100))).toBeLessThan(1e-6);
      });
    }
  });
});

describe('overtime reassignment after the source shift changes employee', () => {
  it('applies nothing and flags it for review', () => {
    resetEntrySequence();
    const shift = { ...workEntry({ id: 'moved', clockIn: '2026-06-05T11:00:00.000Z', hours: 12 }), userId: 'someone-else' };
    const reassignment = { id: 'r', userId: employeeProfile.id, sourceEntryId: 'moved', targetJobCodeId: 'job-other', hours: 2, reason: 'Made before the employee edit', createdAt: '2026-06-06T12:00:00.000Z' };
    const result = computeEntryHours([shift], new Map([[employeeProfile.id, employeeProfile], ['someone-else', { ...employeeProfile, id: 'someone-else' }]]), overtimeSettings(8), new Date('2026-06-10T12:00:00.000Z'), [reassignment]);
    expect(result.reassignments.get('r')).toMatchObject({ appliedHours: 0, needsReview: true });
    expect(result.byEntryId.get('moved')?.otReassignedOutHours).toBe(0);
  });
});
