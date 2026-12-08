import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { JobCode, JobSite, OvertimeReassignment, PayPeriodSettings, Profile, TimeEntry, TimesheetApproval } from '../domain/types';
import { getPayPeriodDays, getPayPeriodForDate } from '../hooks/usePayPeriodSettings';
import type { AdminTimeClockService } from '../services/TimeClockService';
import { getEntryGpsVerification, googleMapsCoordinatesUrl, gpsDistanceMeters, isSelectableJobCode, jobDisplayName, jobDisplayNameById, jobSiteById } from '../utils/jobs';
import { computeEntryHours, computeTimeSummary, getOvertimeBucket, ownOtHours, type EntryHours, type OvertimeReassignmentResult, type TimeSummary } from '../utils/timecardHours';
import { buildSplitPlan, buildSplitSavePlan, findBreaksCrossingSplits, type SplitDividerDraft, type SplitSegment } from '../utils/splitEntry';
import { addDaysToDateKey, formatAtlanticDate, formatAtlanticDateTime, formatAtlanticDateTimeInput, formatAtlanticTime, formatDurationCompact, getAtlanticDateKey, getEntryDurationHours, groupEntriesByAtlanticDate, parseAtlanticDateTimeInput } from '../utils/time';
import { buildTimesheetWeeks, getDisplayTimesheetWeeks, type TimesheetWeek } from '../utils/timesheetPeriods';

interface AdminTimesheetsProps {
  adminProfile: Profile;
  profiles: Profile[];
  jobSites: JobSite[];
  jobCodes: JobCode[];
  entries: TimeEntry[];
  approvals: TimesheetApproval[];
  otReassignments: OvertimeReassignment[];
  payPeriodSettings: PayPeriodSettings;
  service: AdminTimeClockService;
  initialEmployeeId?: string;
  onDataChange: () => Promise<void>;
}

type AdminTimesheetView = 'summary' | 'punch-log';

export function AdminTimesheets({ adminProfile, profiles, jobSites, jobCodes, entries, approvals, otReassignments, payPeriodSettings, service, initialEmployeeId, onDataChange }: AdminTimesheetsProps) {
  const employees = profiles.filter((profile) => profile.role === 'employee');
  const [selectedEmployeeId, setSelectedEmployeeId] = useState(() => {
    // Land on someone with hours in the current period instead of whoever sorts first overall.
    const period = getPayPeriodForDate(payPeriodSettings);
    const days = new Set(getPayPeriodDays(payPeriodSettings, period.start));
    const withTime = employees
      .filter((profile) => entries.some((entry) => entry.userId === profile.id && days.has(getAtlanticDateKey(entry.clockIn))))
      .sort((a, b) => name(a).localeCompare(name(b)));
    return (withTime[0] ?? employees[0])?.id ?? '';
  });
  const [appliedInitialEmployeeId, setAppliedInitialEmployeeId] = useState<string | undefined>();
  const currentPeriod = useMemo(() => getPayPeriodForDate(payPeriodSettings), [payPeriodSettings]);
  const [periodStart, setPeriodStart] = useState(currentPeriod.start);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [splittingEntryId, setSplittingEntryId] = useState<string | null>(null);
  const [reassigningEntryId, setReassigningEntryId] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [viewMode, setViewMode] = useState<AdminTimesheetView>('summary');
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [modalError, setModalError] = useState<{ source: ModalErrorSource; message: string } | null>(null);
  const employee = employees.find((profile) => profile.id === selectedEmployeeId) ?? employees[0];
  const periodDays = getPayPeriodDays(payPeriodSettings, periodStart);
  const periodDaySet = new Set(periodDays);
  const employeeIdsWithTime = new Set(entries.filter((entry) => periodDaySet.has(getAtlanticDateKey(entry.clockIn))).map((entry) => entry.userId));
  const byEmployeeName = (a: Profile, b: Profile) => name(a).localeCompare(name(b));
  const employeesWithTime = employees.filter((profile) => employeeIdsWithTime.has(profile.id)).sort(byEmployeeName);
  const employeesWithoutTime = employees.filter((profile) => !employeeIdsWithTime.has(profile.id)).sort(byEmployeeName);
  const profileEntries = entries.filter((entry) => entry.userId === employee?.id && periodDays.includes(getAtlanticDateKey(entry.clockIn)));
  const summary = employee
    ? computeTimeSummary(profileEntries, employee, payPeriodSettings)
    : emptyTimeSummary();
  const groupedEntries = groupEntriesByAtlanticDate(profileEntries);
  const timesheetWeeks = employee
    ? buildTimesheetWeeks({
        periodDays,
        entries: profileEntries,
        profile: employee,
        overtimeSettings: payPeriodSettings,
      })
    : [];
  const displayWeeks = getDisplayTimesheetWeeks(timesheetWeeks);
  const jobById = useMemo(() => new Map(jobCodes.map((job) => [job.id, job])), [jobCodes]);
  const selectableJobCodes = useMemo(() => jobCodes.filter(isSelectableJobCode), [jobCodes]);
  const siteById = useMemo(() => new Map(jobSites.map((site) => [site.id, site])), [jobSites]);
  const profileById = useMemo(() => new Map(profiles.map((profile) => [profile.id, profile])), [profiles]);
  const editingEntry = entries.find((entry) => entry.id === editingEntryId) ?? null;
  const splittingEntry = entries.find((entry) => entry.id === splittingEntryId) ?? null;
  const reassigningEntry = entries.find((entry) => entry.id === reassigningEntryId) ?? null;
  // Per-shift regular/overtime split for this pay period, with admin overtime
  // reassignments applied. Pay-period totals above are unaffected by reassignments.
  const employeeReassignments = useMemo(
    () => (employee ? otReassignments.filter((reassignment) => reassignment.userId === employee.id) : []),
    [employee, otReassignments],
  );
  const profileEntryKey = profileEntries.map((entry) => `${entry.id}:${entry.clockIn}:${entry.clockOut ?? ''}:${entry.jobCodeId ?? ''}`).join('|');
  const entryHoursResult = useMemo(
    () => (employee ? computeEntryHours(profileEntries, new Map([[employee.id, employee]]), payPeriodSettings, new Date(), employeeReassignments) : null),
    // profileEntryKey stands in for profileEntries, which is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [employee, employeeReassignments, payPeriodSettings, profileEntryKey],
  );
  const reassignmentsBySourceId = new Map<string, Array<{ reassignment: OvertimeReassignment; result?: OvertimeReassignmentResult }>>();
  employeeReassignments.forEach((reassignment) => {
    const list = reassignmentsBySourceId.get(reassignment.sourceEntryId) ?? [];
    list.push({ reassignment, result: entryHoursResult?.reassignments.get(reassignment.id) });
    reassignmentsBySourceId.set(reassignment.sourceEntryId, list);
  });
  const periodApproval = employee ? approvals.find((approval) => approval.userId === employee.id && approval.weekStart === periodStart) : null;
  const isPeriodApproved = periodApproval?.status === 'approved';

  useEffect(() => {
    if (!initialEmployeeId || initialEmployeeId === appliedInitialEmployeeId) return;
    if (!employees.some((profile) => profile.id === initialEmployeeId)) return;
    setSelectedEmployeeId(initialEmployeeId);
    setAppliedInitialEmployeeId(initialEmployeeId);
  }, [appliedInitialEmployeeId, employees, initialEmployeeId]);

  useEffect(() => {
    if (!employees.length) {
      if (selectedEmployeeId) setSelectedEmployeeId('');
      return;
    }
    if (!employees.some((profile) => profile.id === selectedEmployeeId)) {
      setSelectedEmployeeId((employeesWithTime[0] ?? employees[0]).id);
    }
  }, [employees, employeesWithTime, selectedEmployeeId]);

  useEffect(() => {
    setEditingEntryId(null);
    setSplittingEntryId(null);
    setReassigningEntryId(null);
    setManualOpen(false);
  }, [selectedEmployeeId, periodStart]);

  useEffect(() => {
    setPeriodStart(currentPeriod.start);
  }, [currentPeriod.start, payPeriodSettings.lengthDays]);

  // Errors from the Edit / Manual entry pop-ups are kept separately so they can be
  // shown inside the pop-up (the page banner is hidden behind it), tagged with the
  // action that failed, and never leak into a different pop-up opened later.
  const runModalAction = async (source: ModalErrorSource, action: () => Promise<void>) => {
    setIsBusy(true);
    setError(null);
    setModalError(null);
    try {
      await action();
      await onDataChange();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to save change.';
      setError(message);
      setModalError({ source, message });
    } finally {
      setIsBusy(false);
    }
  };

  useEffect(() => {
    setModalError(null);
  }, [editingEntryId, manualOpen, reassigningEntryId]);

  // Breaks whose start is not inside any work entry (possible after an admin
  // override). Flagged on the timesheet so they are not left that way by accident.
  const strandedBreakIds = new Set(
    profileEntries
      .filter((candidate) => candidate.eventType === 'break')
      .filter((breakEntry) => {
        const breakStart = new Date(breakEntry.clockIn).getTime();
        return !entries.some((work) => work.userId === breakEntry.userId && work.eventType === 'work'
          && new Date(work.clockIn).getTime() <= breakStart
          && (!work.clockOut || breakStart < new Date(work.clockOut).getTime()));
      })
      .map((breakEntry) => breakEntry.id),
  );

  const runAction = async (action: () => Promise<void>) => {
    setIsBusy(true);
    setError(null);
    try {
      await action();
      await onDataChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save change.');
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <section className="space-y-4">
      {error && <div className="rounded-md border border-error-border bg-error-bg p-3 text-sm font-semibold text-error-text">{error}</div>}

      {/* Employee selector + pay period nav */}
      <div id="ts-employee" className="scroll-mt-20 rounded-md border border-app-border bg-card p-4 shadow-soft">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="block text-sm font-semibold text-muted" htmlFor="employee-select">
            Employee
            <select id="employee-select" className="mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3 text-base text-ink" value={employee?.id ?? ''} onChange={(event) => setSelectedEmployeeId(event.target.value)}>
              {employeesWithTime.length > 0 && (
                <optgroup label="Time this period">
                  {employeesWithTime.map((profile) => <option key={profile.id} value={profile.id}>{name(profile)}</option>)}
                </optgroup>
              )}
              {employeesWithoutTime.length > 0 && (
                <optgroup label="No time this period">
                  {employeesWithoutTime.map((profile) => <option key={profile.id} value={profile.id} className="text-muted-light">{name(profile)}</option>)}
                </optgroup>
              )}
            </select>
          </label>
          <div className="flex flex-col justify-end">
            <p className="text-sm font-semibold text-muted">Pay period</p>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <button className="min-h-12 rounded-md border border-input-border px-3 font-bold" type="button" onClick={() => setPeriodStart(addDaysToDateKey(periodStart, -payPeriodSettings.lengthDays))}>Prev</button>
              <p className="text-center text-sm font-bold">{formatAtlanticDate(periodStart)} - {formatAtlanticDate(periodDays[periodDays.length - 1])}</p>
              <button className="min-h-12 rounded-md border border-input-border px-3 font-bold" type="button" onClick={() => setPeriodStart(addDaysToDateKey(periodStart, payPeriodSettings.lengthDays))}>Next</button>
            </div>
          </div>
        </div>
      </div>

      {/* Pay period summary */}
      <div id="ts-summary" className="scroll-mt-20 rounded-md border border-app-border bg-card p-4 shadow-soft">
        <h2 className="text-lg font-bold">Pay period summary</h2>
        <p className="mt-1 text-sm font-semibold text-muted">{employee?.paidBreaks ? `${employee.paidBreakMinutes} paid lunch minutes included on days with 7.5+ productive hours (7-minute grace)` : 'Lunches excluded for this employee'}</p>
        {employee && <p className="mt-1 text-sm font-semibold text-muted">{employee.workerType === 'contractor' ? 'Contractor: no overtime' : employee.otAveragingTwoWeek ? 'OT: 9x9 averaging, after 88 work hours per pay period' : 'OT: after 44 work hours per week'}</p>}
        <dl className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <Metric label="Net work hours" value={`${summary.netWorkHours.toFixed(2)}h`} />
          <Metric label="OT hours" value={`${summary.overtimeHours.toFixed(2)}h`} />
          <Metric label="Gross Pay" value={`$${summary.grossPay.toFixed(2)}`} />
        </dl>
      </div>

      {/* Timesheet entries */}
      <div id="ts-entries" className="scroll-mt-20 rounded-md border border-app-border bg-card p-4 shadow-soft">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold">Timesheet entries</h2>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <p className={`text-sm font-bold ${isPeriodApproved ? 'text-error-text' : 'text-muted'}`}>{isPeriodApproved ? 'Locked for approval' : 'Unlocked for review'}</p>
              {isPeriodApproved && periodApproval?.approvedAt && (
                <span className="rounded-full bg-badge-neutral px-3 py-1 text-xs font-bold text-muted">Approved {formatAtlanticDateTime(periodApproval.approvedAt)}</span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <ViewModeSwitch value={viewMode} onChange={setViewMode} />
            {isPeriodApproved && periodApproval ? (
              <button className="inline-flex min-h-10 items-center gap-2 rounded-md border border-input-border px-4 text-sm font-bold text-muted-strong disabled:opacity-60" type="button" disabled={isBusy} onClick={() => runAction(() => service.unapproveTimesheet({ approvalId: periodApproval.id }).then())}>Unlock Period</button>
            ) : (
              <button className="inline-flex min-h-10 items-center gap-2 rounded-md bg-accent px-4 text-sm font-bold text-white disabled:opacity-60" type="button" disabled={isBusy || !employee} onClick={() => employee && runAction(() => service.approveTimesheet({ userId: employee.id, weekStart: periodStart, weekEnd: periodDays[periodDays.length - 1], approvedBy: adminProfile.id }).then())}>Approve Period</button>
            )}
            <button className="inline-flex min-h-10 items-center gap-2 rounded-md bg-accent px-4 text-sm font-bold text-white disabled:bg-app-border disabled:text-muted" type="button" disabled={isPeriodApproved} title={isPeriodApproved ? 'Use Unlock Period before adding entries.' : 'Add manual entry'} onClick={() => setManualOpen(true)}>Add Manual Entry</button>
          </div>
        </div>
        {isPeriodApproved && (
          <p className="mt-3 rounded-md border border-error-border bg-error-bg p-3 text-sm font-semibold text-error-text">
            This pay period is approved and locked. Use Unlock Period above, make the correction, then approve the period again when the fix is done. The database will reject edits, deletes, and manual entries until it is unlocked.
          </p>
        )}
        <div className="mt-4">
          {displayWeeks.length === 0 && <p className="rounded-md bg-card-alt p-3 text-sm text-muted">No entries for this pay period.</p>}
          {viewMode === 'summary' && displayWeeks.map((week) => (
            <section key={week.weekStart} className="time-day-panel py-5 first:pt-0 last:pb-0">
              <WeekSectionHeader week={week} />
              {week.entries.length === 0 ? (
                <p className="mt-3 text-sm text-muted">No entries for this week.</p>
              ) : (
                <div className="mt-4 space-y-4">
                  {[...week.days].reverse().map((day) => {
                    const dayEntries = [...(groupedEntries[day] ?? [])].sort((a, b) => b.clockIn.localeCompare(a.clockIn));
                    if (dayEntries.length === 0) return null;
                    const daySummary = employee
                      ? computeTimeSummary(dayEntries, employee, payPeriodSettings, undefined, profileEntries)
                      : emptyTimeSummary();
                    const isOpen = dayEntries.some((entry) => !entry.clockOut);

                    return (
                      <section key={day} className="rounded-md border border-app-border-subtle bg-card p-3">
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                          <h4 className="font-bold">{formatAtlanticDate(day)}</h4>
                          <span className="rounded-full bg-badge-neutral px-3 py-1 text-xs font-bold text-muted">Net work hours {daySummary.netWorkHours.toFixed(2)}h</span>
                        </div>
                        <div className="space-y-3">
                          {dayEntries.map((entry) => (
                            <TimesheetEntryCard
                              key={entry.id}
                              entry={entry}
                              jobById={jobById}
                              siteById={siteById}
                              profileById={profileById}
                              isPeriodApproved={isPeriodApproved}
                              isStrandedBreak={strandedBreakIds.has(entry.id)}
                              hours={entryHoursResult?.byEntryId.get(entry.id) ?? null}
                              reassignments={reassignmentsBySourceId.get(entry.id) ?? []}
                              jobLabel={(jobCodeId) => jobDisplayNameById(jobCodeId, jobById, siteById)}
                              canReassignOt={employee?.workerType !== 'contractor'}
                              isBusy={isBusy}
                              onEdit={() => setEditingEntryId(entry.id)}
                              onSplit={() => setSplittingEntryId(entry.id)}
                              onReassignOt={() => setReassigningEntryId(entry.id)}
                              onUndoReassignment={(reassignmentId) => runAction(() => service.deleteOvertimeReassignment({ reassignmentId }))}
                            />
                          ))}
                        </div>
                        <DailyBreakdown summary={daySummary} isOpen={isOpen} showPaidLunchCredit={employee?.paidBreaks ?? false} />
                      </section>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
          {viewMode === 'punch-log' && (
            <PunchLogView
              weeks={displayWeeks}
              groupedEntries={groupedEntries}
              jobById={jobById}
              siteById={siteById}
              isPeriodApproved={isPeriodApproved}
              onEdit={(entry) => setEditingEntryId(entry.id)}
              onSplit={(entry) => setSplittingEntryId(entry.id)}
            />
          )}
        </div>
      </div>
      {editingEntry && !isPeriodApproved && <EntryEditor entry={editingEntry} jobSites={jobSites} jobCodes={jobCodes} isBusy={isBusy} saveError={modalError?.source === 'save' ? modalError.message : null} deleteError={modalError?.source === 'delete' ? modalError.message : null} onFieldsChange={() => setModalError(null)} onCancel={() => { setError(null); setEditingEntryId(null); }} onSave={(patch, options) => runModalAction('save', async () => { await service.updateTimeEntry({ entryId: editingEntry.id, patch, editedBy: adminProfile.id, allowStrandedBreaks: options?.allowStrandedBreaks }); setEditingEntryId(null); })} onDelete={() => runModalAction('delete', async () => { await service.deleteTimeEntry({ entryId: editingEntry.id }); setEditingEntryId(null); })} />}
      {splittingEntry && !isPeriodApproved && (
        <SplitEntryModal
          entry={splittingEntry}
          jobSites={jobSites}
          jobCodes={selectableJobCodes}
          breakEntries={profileEntries.filter((candidate) => candidate.eventType === 'break')}
          isBusy={isBusy}
          onCancel={() => setSplittingEntryId(null)}
          onSave={(segments) => runAction(async () => {
            // buildSplitSavePlan orders the writes so every intermediate state
            // satisfies the database rules (no overlapping closed work entries,
            // no orphaned punched breaks, at most one open work entry per user):
            // the original entry is shrunk onto the segment holding the breaks,
            // then the vacated ranges are filled with new closed entries.
            const savePlan = buildSplitSavePlan(segments, profileEntries.filter((candidate) => candidate.eventType === 'break'));
            if (!savePlan.ok) throw new Error(savePlan.error);
            let stage = 'updating the original entry';
            try {
              for (const patch of savePlan.updates) {
                await service.updateTimeEntry({ entryId: splittingEntry.id, patch, editedBy: adminProfile.id });
              }
              stage = 'creating the new segments';
              for (const segment of savePlan.creates) {
                await service.createManualEntry({ userId: splittingEntry.userId, jobCodeId: segment.jobCodeId, eventType: 'work', clockIn: segment.clockIn, clockOut: segment.clockOut, notes: splittingEntry.notes ?? '', createdBy: adminProfile.id });
              }
            } catch (err) {
              await onDataChange().catch(() => undefined);
              const message = err instanceof Error ? err.message : 'Unable to split entry.';
              throw new Error(`Split did not finish while ${stage}. The day may show the original entry shrunk with some segments missing - fill the gaps with Add Manual Entry or fix with Edit. (${message})`);
            } finally {
              setSplittingEntryId(null);
            }
          })}
        />
      )}
      {reassigningEntry && employee && !isPeriodApproved && entryHoursResult && (
        <ReassignOtModal
          key={reassigningEntry.id}
          entry={reassigningEntry}
          availableOtHours={ownOtHours(entryHoursResult.byEntryId.get(reassigningEntry.id))}
          targetJobs={reassignTargetJobs(reassigningEntry, profileEntries, employee, payPeriodSettings, jobById, entryHoursResult.byEntryId)}
          jobLabel={(jobCodeId) => jobDisplayNameById(jobCodeId, jobById, siteById)}
          isBusy={isBusy}
          error={modalError?.source === 'reassign' ? modalError.message : null}
          onFieldsChange={() => setModalError(null)}
          onCancel={() => { setError(null); setReassigningEntryId(null); }}
          onSave={(values) => runModalAction('reassign', async () => {
            await service.createOvertimeReassignment({ userId: reassigningEntry.userId, sourceEntryId: reassigningEntry.id, ...values });
            setReassigningEntryId(null);
          })}
        />
      )}
      {manualOpen && employee && !isPeriodApproved && <ManualEntryForm employee={employee} jobSites={jobSites} jobCodes={selectableJobCodes} isBusy={isBusy} error={modalError?.source === 'save' ? modalError.message : null} onCancel={() => { setError(null); setManualOpen(false); }} onSave={(values) => runModalAction('save', async () => { await service.createManualEntry({ ...values, userId: employee.id, createdBy: adminProfile.id }); setManualOpen(false); })} />}
    </section>
  );
}

function ViewModeSwitch({ value, onChange }: { value: AdminTimesheetView; onChange: (value: AdminTimesheetView) => void }) {
  const options: Array<{ value: AdminTimesheetView; label: string }> = [
    { value: 'summary', label: 'Summary' },
    { value: 'punch-log', label: 'Punch log' },
  ];

  return (
    <div className="view-mode-switch" aria-label="Timesheet view">
      <div className="view-mode-options">
        {options.map((option) => {
          const isActive = value === option.value;
          return (
            <button
              key={option.value}
              className={`view-mode-option ${isActive ? 'is-active' : ''}`}
              type="button"
              aria-pressed={isActive}
              onClick={() => onChange(option.value)}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function TimesheetEntryCard({
  entry,
  jobById,
  siteById,
  profileById,
  isPeriodApproved,
  isStrandedBreak,
  hours,
  reassignments,
  jobLabel,
  canReassignOt,
  isBusy,
  onEdit,
  onSplit,
  onReassignOt,
  onUndoReassignment,
}: {
  isStrandedBreak: boolean;
  hours: EntryHours | null;
  reassignments: Array<{ reassignment: OvertimeReassignment; result?: OvertimeReassignmentResult }>;
  jobLabel: (jobCodeId: string) => string;
  canReassignOt: boolean;
  isBusy: boolean;
  onReassignOt: () => void;
  onUndoReassignment: (reassignmentId: string) => void;
  entry: TimeEntry;
  jobById: Map<string, JobCode>;
  siteById: Map<string, JobSite>;
  profileById: Map<string, Profile>;
  isPeriodApproved: boolean;
  onEdit: () => void;
  onSplit: () => void;
}) {
  const canSplit = entry.eventType === 'work' && Boolean(entry.clockOut);
  const otHours = hours?.otHours ?? 0;
  // Only a shift's own overtime can be reassigned; overtime it received from
  // another shift is undone from that shift instead, so moves never chain.
  const inHours = hours?.otReassignedInHours ?? 0;
  const canReassign = canReassignOt && canSplit && ownOtHours(hours) > OT_DISPLAY_THRESHOLD_HOURS;
  return (
    <div className="grid grid-cols-1 gap-3 rounded-md bg-card-alt p-3 sm:grid-cols-[minmax(0,1fr)_auto]" data-entry-id={entry.id}>
      <div className="min-w-0">
        <span className="mb-2 inline-flex rounded-full bg-accent px-3 py-1 text-xs font-bold text-white">{formatDurationCompact(getEntryDurationHours(entry))}</span>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-bold">{entry.eventType === 'break' ? 'Break' : jobDisplayNameById(entry.jobCodeId, jobById, siteById)}</p>
            <p className="text-sm text-muted">{formatAtlanticDateTime(entry.clockIn)} - {entry.clockOut ? formatAtlanticDateTime(entry.clockOut) : 'In progress'}</p>
          </div>
          <span className="text-sm font-bold">{getEntryDurationHours(entry).toFixed(2)}h</span>
        </div>
        {entry.notes && <p className="mt-2 text-sm text-muted">{entry.notes}</p>}
        {isStrandedBreak && <p className="mt-2 rounded-md bg-warn-bg px-2 py-1 text-xs font-bold text-warning">This break is outside every work entry. Move a work entry to cover it, or edit or delete the break.</p>}
        {entry.eventType === 'work' && (otHours > OT_DISPLAY_THRESHOLD_HOURS || inHours > OT_DISPLAY_THRESHOLD_HOURS) && (
          <div className="mt-2 flex flex-wrap gap-2">
            {otHours > OT_DISPLAY_THRESHOLD_HOURS && <span className="rounded-full bg-warn-bg px-2 py-1 text-xs font-bold text-warning">OT {otHours.toFixed(2)}h</span>}
            {inHours > OT_DISPLAY_THRESHOLD_HOURS && <span className="rounded-full bg-badge-neutral px-2 py-1 text-xs font-bold text-muted">Includes {inHours.toFixed(2)}h OT reassigned from another job</span>}
          </div>
        )}
        {reassignments.map(({ reassignment, result }) => (
          <div key={reassignment.id} className={`mt-2 rounded-md px-3 py-2 text-xs font-semibold ${result?.needsReview ? 'bg-warn-bg text-warning' : 'bg-badge-neutral text-muted'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{reassignment.hours.toFixed(2)}h OT reassigned to {jobLabel(reassignment.targetJobCodeId)}</span>
              <button className="min-h-11 rounded-md border border-input-border px-3 font-bold disabled:opacity-40" type="button" disabled={isPeriodApproved || isBusy} aria-label={`Undo reassignment of ${reassignment.hours.toFixed(2)}h overtime to ${jobLabel(reassignment.targetJobCodeId)}`} title={isPeriodApproved ? 'Use Unlock Period before undoing a reassignment.' : 'Undo this reassignment'} onClick={() => onUndoReassignment(reassignment.id)}>Undo</button>
            </div>
            <p className="mt-1 font-normal">Reason: {reassignment.reason}</p>
            {result?.needsReview && <p className="mt-1 font-bold">Needs review: only {result.appliedHours.toFixed(2)}h could be moved after later changes. Undo it and reassign again if needed.</p>}
          </div>
        ))}
        <GpsCue entry={entry} jobById={jobById} siteById={siteById} />
        <EntryTrustCue entry={entry} profileById={profileById} />
      </div>
      <div className="flex flex-col gap-2">
        <button className="timesheet-edit-button rounded-md border border-input-border px-4 font-bold disabled:opacity-40" type="button" disabled={isPeriodApproved} title={isPeriodApproved ? 'Use Unlock Period before editing entries.' : 'Edit entry'} onClick={onEdit}>Edit</button>
        {canSplit && (
          <button className="timesheet-edit-button rounded-md border border-input-border px-4 font-bold disabled:opacity-40" type="button" disabled={isPeriodApproved} title={isPeriodApproved ? 'Use Unlock Period before splitting entries.' : 'Split this entry across job codes'} onClick={onSplit}>Split</button>
        )}
        {canReassign && (
          <button className="timesheet-edit-button rounded-md border border-input-border px-4 font-bold disabled:opacity-40" type="button" disabled={isPeriodApproved || isBusy} aria-label={`Reassign overtime from ${entry.eventType === 'break' ? 'break' : jobLabel(entry.jobCodeId ?? '')} shift`} title={isPeriodApproved ? 'Use Unlock Period before reassigning overtime.' : 'Charge this shift\'s overtime to another job'} onClick={onReassignOt}>Reassign OT</button>
        )}
      </div>
    </div>
  );
}

function DailyBreakdown({
  summary,
  isOpen,
  showPaidLunchCredit,
}: {
  summary: TimeSummary;
  isOpen: boolean;
  showPaidLunchCredit: boolean;
}) {
  return (
    <div className="mt-4 rounded-md bg-card-alt p-4 text-sm">
      <div className="flex items-center justify-between gap-4 font-semibold text-muted-strong">
        <span>Work time</span>
        <span>{summary.grossWorkHours.toFixed(2)}h</span>
      </div>
      <div className="ml-4 mt-2 flex items-center justify-between gap-4 font-semibold text-muted">
        <span>Break time</span>
        <span>-{summary.breakHours.toFixed(2)}h</span>
      </div>
      {showPaidLunchCredit && (
        <div className="ml-4 mt-2 flex items-center justify-between gap-4 font-semibold text-muted">
          <span>Paid lunch credit</span>
          <span>+{summary.paidBreakHours.toFixed(2)}h</span>
        </div>
      )}
      <div className="mt-3 border-t border-app-border-subtle pt-3">
        <div className="flex items-center justify-between gap-4 font-bold">
          <span>{isOpen ? 'Net work hours so far' : 'Net work hours'}</span>
          <span>{summary.netWorkHours.toFixed(2)}h</span>
        </div>
      </div>
    </div>
  );
}

function WeekSectionHeader({ week }: { week: TimesheetWeek }) {
  return (
    <div className="border-y py-3 [border-color:color-mix(in_srgb,var(--color-border)_58%,transparent)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 text-base font-bold">
          {week.title}
          {week.isCurrentWeek && <span className="text-muted"> (This week)</span>}
          {!week.isCurrentWeek && week.isPartialWeek && <span className="text-muted"> (Partial week)</span>}
        </h3>
        <div className="shrink-0 text-sm font-bold">
          <span className="text-muted">Net hours </span>
          <span className="text-ink">{week.summary.netWorkHours.toFixed(2)}h</span>
        </div>
      </div>
    </div>
  );
}

function PunchLogView({
  weeks,
  groupedEntries,
  jobById,
  siteById,
  isPeriodApproved,
  onEdit,
  onSplit,
}: {
  weeks: TimesheetWeek[];
  groupedEntries: Record<string, TimeEntry[]>;
  jobById: Map<string, JobCode>;
  siteById: Map<string, JobSite>;
  isPeriodApproved: boolean;
  onEdit: (entry: TimeEntry) => void;
  onSplit: (entry: TimeEntry) => void;
}) {
  return (
    <div className="space-y-0">
      {weeks.map((week) => {
        const punchEvents = [...week.days].reverse().flatMap((day) => (groupedEntries[day] ?? [])
          .flatMap((entry) => {
            const events = [{
              id: `${entry.id}-in`,
              entry,
              at: entry.clockIn,
              direction: entry.eventType === 'break' ? 'Break start' : 'Punch in',
              lat: entry.clockInLat,
              lng: entry.clockInLng,
            }];
            if (entry.clockOut) {
              events.push({
                id: `${entry.id}-out`,
                entry,
                at: entry.clockOut,
                direction: entry.eventType === 'break' ? 'Break end' : 'Punch out',
                lat: entry.clockOutLat,
                lng: entry.clockOutLng,
              });
            }
            return events;
          })
        ).sort((a, b) => b.at.localeCompare(a.at));

        return (
          <section key={week.weekStart} className="time-day-panel py-5 first:pt-0 last:pb-0">
            <WeekSectionHeader week={week} />
            {punchEvents.length === 0 ? (
              <p className="mt-3 text-sm text-muted">No punch events for this week.</p>
            ) : (
              <div className="mt-4 space-y-2">
              {punchEvents.map((event) => {
                const job = event.entry.jobCodeId ? jobById.get(event.entry.jobCodeId) : null;
                const site = job?.jobSiteId ? siteById.get(job.jobSiteId) : null;
                return (
                  <div key={event.id} className="grid grid-cols-1 gap-3 rounded-md bg-card-alt p-3 sm:grid-cols-[minmax(0,140px)_minmax(0,1fr)_auto] sm:items-start">
                    <div>
                      <p className="text-sm font-bold">{formatAtlanticDateTime(event.at)}</p>
                      <span className="mt-1 inline-flex rounded-full bg-badge-neutral px-2 py-1 text-xs font-bold text-muted">{event.direction}</span>
                    </div>
                    <div className="min-w-0">
                      <p className="font-bold">{event.entry.eventType === 'break' ? 'Break' : jobDisplayNameById(event.entry.jobCodeId, jobById, siteById)}</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <PunchGpsCue lat={event.lat} lng={event.lng} site={site} />
                      </div>
                    </div>
                    <div className="flex flex-col gap-2">
                      <button
                        className="min-h-10 rounded-md border border-input-border px-3 text-sm font-bold disabled:opacity-40"
                        type="button"
                        disabled={isPeriodApproved}
                        onClick={() => onEdit(event.entry)}
                      >
                        Edit Entry
                      </button>
                      {event.direction === 'Punch in' && event.entry.clockOut && (
                        <button
                          className="min-h-10 rounded-md border border-input-border px-3 text-sm font-bold disabled:opacity-40"
                          type="button"
                          disabled={isPeriodApproved}
                          onClick={() => onSplit(event.entry)}
                        >
                          Split Entry
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function EntryTrustCue({ entry, profileById }: { entry: TimeEntry; profileById: Map<string, Profile> }) {
  const createdBy = entry.createdBy ? profileById.get(entry.createdBy) : null;
  const editedBy = entry.editedBy ? profileById.get(entry.editedBy) : null;
  const isManual = Boolean(entry.createdBy && entry.createdBy !== entry.userId);

  if (!isManual && !entry.editedAt) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-2 text-xs font-bold">
      {isManual && <span className="rounded-full bg-badge-neutral px-2 py-1 text-muted">Manual entry by {name(createdBy)}</span>}
      {entry.editedAt && <span className="rounded-full bg-warn-bg px-2 py-1 text-warning">Edited {formatAtlanticDateTime(entry.editedAt)}{editedBy ? ` by ${name(editedBy)}` : ''}</span>}
    </div>
  );
}

function GpsCue({ entry, jobById, siteById }: { entry: TimeEntry; jobById: Map<string, JobCode>; siteById: Map<string, JobSite> }) {
  const job = entry.jobCodeId ? jobById.get(entry.jobCodeId) : null;
  const site = job?.jobSiteId ? siteById.get(job.jobSiteId) : null;
  const gps = getEntryGpsVerification(entry, job, site);
  const className = gps.status === 'inside'
    ? 'bg-success-bg text-success'
    : gps.status === 'outside'
      ? 'bg-warn-bg text-warning'
      : 'bg-badge-neutral text-muted';

  return (
    <div className="mt-2 flex flex-wrap gap-2 text-xs font-bold">
      <span className={`rounded-full px-2 py-1 ${className}`}>{gps.label}</span>
      {entry.clockInLat != null && entry.clockInLng != null && (
        <a
          className="rounded-full bg-badge-neutral px-2 py-1 text-muted transition hover:text-accent focus-visible:text-accent"
          href={googleMapsCoordinatesUrl(entry.clockInLat, entry.clockInLng)}
          rel="noreferrer"
          target="_blank"
        >
          {entry.clockInLat.toFixed(5)}, {entry.clockInLng.toFixed(5)}
        </a>
      )}
    </div>
  );
}

function PunchGpsCue({ lat, lng, site }: { lat?: number | null; lng?: number | null; site?: JobSite | null }) {
  if (lat == null || lng == null) return <span className="rounded-full bg-badge-neutral px-2 py-1 text-xs font-bold text-muted">No GPS</span>;

  let className = 'bg-badge-neutral text-muted';
  let label = 'GPS captured';
  if (site?.latitude != null && site.longitude != null) {
    const distanceMeters = gpsDistanceMeters({ lat, lng }, { lat: site.latitude, lng: site.longitude });
    const radius = site.geofenceRadiusMeters || 250;
    className = distanceMeters <= radius ? 'bg-success-bg text-success' : 'bg-warn-bg text-warning';
    label = `${distanceMeters <= radius ? 'On site' : 'Off site'} (${Math.round(distanceMeters)}m)`;
  }

  return (
    <>
      <span className={`rounded-full px-2 py-1 text-xs font-bold ${className}`}>{label}</span>
      <a
        className="rounded-full bg-badge-neutral px-2 py-1 text-xs font-bold text-muted transition hover:text-accent focus-visible:text-accent"
        href={googleMapsCoordinatesUrl(lat, lng)}
        rel="noreferrer"
        target="_blank"
      >
        {lat.toFixed(5)}, {lng.toFixed(5)}
      </a>
    </>
  );
}

// Exact text raised by the database (guard_work_change_preserves_breaks) and the
// mock service when a work-entry change would leave a break outside every work entry.
type ModalErrorSource = 'save' | 'delete' | 'reassign';

export const STRANDED_BREAK_ERROR = 'Work entry changes cannot leave existing break entries without a containing work entry.';

function EntryEditor({ entry, jobSites, jobCodes, isBusy, saveError, deleteError, onFieldsChange, onCancel, onSave, onDelete }: { entry: TimeEntry; jobSites: JobSite[]; jobCodes: JobCode[]; isBusy: boolean; saveError: string | null; deleteError: string | null; onFieldsChange: () => void; onCancel: () => void; onSave: (patch: Partial<Pick<TimeEntry, 'jobCodeId' | 'clockIn' | 'clockOut' | 'notes'>>, options?: { allowStrandedBreaks?: boolean }) => void; onDelete: () => void }) {
  const [originalEntry] = useState(entry);
  const initialClockIn = splitAtlanticDateTimeInput(originalEntry.clockIn);
  const initialClockOut = originalEntry.clockOut ? splitAtlanticDateTimeInput(originalEntry.clockOut) : { date: initialClockIn.date, time: '' };
  const [jobCodeId, setJobCodeId] = useState(originalEntry.jobCodeId ?? '');
  const [clockInDate, setClockInDate] = useState(initialClockIn.date);
  const [clockInTime, setClockInTime] = useState(initialClockIn.time);
  const [clockOutDate, setClockOutDate] = useState(initialClockOut.date);
  const [clockOutTime, setClockOutTime] = useState(initialClockOut.time);
  const [clockOutDateEdited, setClockOutDateEdited] = useState(Boolean(originalEntry.clockOut));
  const [notes, setNotes] = useState(originalEntry.notes ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const clockIn = combineManualDateTime(clockInDate, clockInTime);
  const clockOut = combineManualDateTime(clockOutDate, clockOutTime);
  const buildPatch = () => buildEntryEditorPatch({ entry: originalEntry, jobCodeId, clockIn, clockOut, notes });
  const canOverrideBreakRule = saveError === STRANDED_BREAK_ERROR && originalEntry.eventType === 'work';

  // A shown error (and the Save anyway offer) only applies to the values that were
  // actually rejected. Clear it as soon as any field changes.
  const fieldsTouched = useRef(false);
  useEffect(() => {
    if (!fieldsTouched.current) {
      fieldsTouched.current = true;
      return;
    }
    onFieldsChange();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobCodeId, clockInDate, clockInTime, clockOutDate, clockOutTime, notes]);

  useEffect(() => {
    if (!clockOutDateEdited) setClockOutDate(clockInDate);
  }, [clockInDate, clockOutDateEdited]);

  return (
    <FormModal onClose={onCancel}>
      <FormBox
        errorNotice={canOverrideBreakRule ? (
          <div className="mx-4 rounded-md border border-error-border bg-error-bg p-3 text-sm font-semibold text-error-text" role="alert">
            <p>Not saved. These times would leave a break outside of any work entry.</p>
            <p className="mt-1 font-normal">If you are about to move another entry so it covers that break, you can save anyway. Until then the break is charged to the earlier entry that day.</p>
            <button className="mt-3 min-h-10 rounded-md border border-error-border px-4 text-sm font-bold disabled:opacity-60" type="button" disabled={isBusy} onClick={() => onSave(buildPatch(), { allowStrandedBreaks: true })}>Save anyway</button>
          </div>
        ) : saveError ? <FormErrorNotice message={saveError} /> : undefined}
        title="Edit time entry"
        helperText="These fields load from the original punch record in Atlantic time. Change only the part that needs correction."
        isBusy={isBusy}
        requireJobCode={entry.eventType === 'work'}
        requireNotes={false}
        onCancel={onCancel}
        onSave={() => onSave(buildPatch())}
        submitLabel="Save Entry"
        jobSites={jobSites}
        jobCodes={jobCodes}
        jobCodeId={jobCodeId}
        setJobCodeId={setJobCodeId}
        clockIn={clockIn}
        setClockIn={() => undefined}
        clockOut={clockOut}
        setClockOut={() => undefined}
        notes={notes}
        setNotes={setNotes}
        requireClockOut={originalEntry.eventType === 'break' && !originalEntry.clockOut}
        timeFields={(
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <ManualDateTimeInput label="Punch in" date={clockInDate} time={clockInTime} setDate={setClockInDate} setTime={setClockInTime} />
            <ManualDateTimeInput label="Punch out" date={clockOutDate} time={clockOutTime} setDate={(value) => { setClockOutDateEdited(true); setClockOutDate(value); }} setTime={setClockOutTime} />
          </div>
        )}
      />
      <div className="border-t border-app-border-subtle px-4 pb-4 pt-3">
        {deleteError && <p className="mb-3 rounded-md border border-error-border bg-error-bg p-3 text-sm font-semibold text-error-text" role="alert">Not deleted. {deleteError === STRANDED_BREAK_ERROR ? 'This entry has a break inside it. Delete or move the break first.' : deleteError}</p>}
        {!confirmDelete && (
          <button className="min-h-10 rounded-md border border-error-border px-4 text-sm font-bold text-error-text disabled:opacity-60" type="button" disabled={isBusy} onClick={() => setConfirmDelete(true)}>Delete Entry</button>
        )}
        {confirmDelete && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm font-semibold text-error-text">Permanently delete this entry?</p>
            <button className="min-h-10 rounded-md bg-warning px-4 text-sm font-bold text-white disabled:opacity-60" type="button" disabled={isBusy} onClick={onDelete}>Yes, delete</button>
            <button className="min-h-10 rounded-md border border-input-border px-4 text-sm font-bold" type="button" disabled={isBusy} onClick={() => setConfirmDelete(false)}>No</button>
          </div>
        )}
      </div>
    </FormModal>
  );
}

function SplitEntryModal({ entry, jobSites, jobCodes, breakEntries, isBusy, onCancel, onSave }: { entry: TimeEntry; jobSites: JobSite[]; jobCodes: JobCode[]; breakEntries: TimeEntry[]; isBusy: boolean; onCancel: () => void; onSave: (segments: SplitSegment[]) => void }) {
  const [firstJobCodeId, setFirstJobCodeId] = useState(entry.jobCodeId ?? '');
  const [dividers, setDividers] = useState<SplitDividerDraft[]>([{ time: '', jobCodeId: '' }]);
  const siteById = jobSiteById(jobSites);
  const jobById = new Map(jobCodes.map((job) => [job.id, job]));
  const plan = buildSplitPlan({ clockIn: entry.clockIn, clockOut: entry.clockOut ?? '', firstJobCodeId, dividers });
  const savePlan = plan.ok ? buildSplitSavePlan(plan.segments, breakEntries) : null;
  const crossingBreaks = plan.ok ? findBreaksCrossingSplits(breakEntries, plan.segments) : [];

  const jobLabel = (jobCodeId: string) => {
    const job = jobById.get(jobCodeId);
    return job ? jobDisplayName(job, job.jobSiteId ? siteById.get(job.jobSiteId) : null) : 'Unknown job';
  };

  const setDivider = (index: number, patch: Partial<SplitDividerDraft>) => {
    setDividers((current) => current.map((divider, i) => (i === index ? { ...divider, ...patch } : divider)));
  };

  const jobCodeOptions = (
    <>
      <option value="">Select job code</option>
      {jobCodes.map((job) => <option key={job.id} value={job.id}>{jobDisplayName(job, job.jobSiteId ? siteById.get(job.jobSiteId) : null)}</option>)}
    </>
  );

  return (
    <FormModal onClose={onCancel}>
      <div className="rounded-md border border-app-border bg-card shadow-soft">
        <div className="border-b border-app-border-subtle p-4">
          <h3 className="text-lg font-bold">Split time entry</h3>
          <p className="mt-1 text-sm font-semibold text-muted">Carve this punch into back-to-back segments with the right job for each stretch. The original punch in and punch out stay exactly as recorded.</p>
        </div>
        <div className="space-y-3 p-4">
          <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
            <p className="text-sm font-bold text-muted-strong">Original punch</p>
            <p className="mt-1 text-sm font-semibold">{formatAtlanticDate(getAtlanticDateKey(entry.clockIn))} · {formatAtlanticTime(entry.clockIn)} - {entry.clockOut ? formatAtlanticTime(entry.clockOut) : 'In progress'} · {formatDurationCompact(getEntryDurationHours(entry))}</p>
            <p className="mt-1 text-sm text-muted">{entry.jobCodeId ? jobLabel(entry.jobCodeId) : 'No job code'}</p>
          </div>
          <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
            <p className="text-sm font-bold text-muted-strong">First segment · starts at {formatAtlanticTime(entry.clockIn)}</p>
            <label className="mt-2 block text-sm font-semibold text-muted">
              Job code
              <select className="entry-form-select mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3" value={firstJobCodeId} onChange={(event) => setFirstJobCodeId(event.target.value)}>
                {jobCodeOptions}
              </select>
            </label>
          </div>
          {dividers.map((divider, index) => (
            <div key={index} className="rounded-md border border-app-border-subtle bg-card-alt p-3">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm font-bold text-muted-strong">Split {index + 1}</p>
                {dividers.length > 1 && (
                  <button className="text-sm font-bold text-error-text" type="button" onClick={() => setDividers((current) => current.filter((_, i) => i !== index))}>Remove</button>
                )}
              </div>
              <div className="mt-2 grid grid-cols-1 gap-2 min-[360px]:grid-cols-[minmax(0,0.7fr)_minmax(0,1.3fr)]">
                <label className="block text-sm font-semibold text-muted">
                  Switches at
                  <input className="mt-1.5 min-h-12 w-full min-w-0 rounded-md border border-input-border bg-card px-3" type="time" value={divider.time} onChange={(event) => setDivider(index, { time: event.target.value })} />
                </label>
                <label className="block text-sm font-semibold text-muted">
                  Job code after the switch
                  <select className="entry-form-select mt-1.5 min-h-12 w-full min-w-0 rounded-md border border-input-border bg-card px-3" value={divider.jobCodeId} onChange={(event) => setDivider(index, { jobCodeId: event.target.value })}>
                    {jobCodeOptions}
                  </select>
                </label>
              </div>
            </div>
          ))}
          <button className="min-h-12 w-full rounded-md border border-dashed border-input-border px-4 font-bold text-muted-strong" type="button" onClick={() => setDividers((current) => [...current, { time: '', jobCodeId: '' }])}>Add Another Split</button>
          {plan.ok && (
            <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
              <p className="text-sm font-bold text-muted-strong">Result · {plan.segments.length} segments</p>
              <ul className="mt-2 space-y-1">
                {plan.segments.map((segment, index) => (
                  <li key={index} className="text-sm font-semibold">
                    {formatAtlanticTime(segment.clockIn)} - {formatAtlanticTime(segment.clockOut)} · {formatDurationCompact(Math.max(0, new Date(segment.clockOut).getTime() - new Date(segment.clockIn).getTime()) / 3_600_000)} · <span className="text-muted">{jobLabel(segment.jobCodeId)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {!plan.ok && <p className="mx-4 rounded-md bg-card-alt p-3 text-sm font-semibold text-muted">{plan.error}</p>}
        {savePlan && !savePlan.ok && <p className="mx-4 rounded-md bg-error-bg p-3 text-sm font-semibold text-error-text">{savePlan.error}</p>}
        {crossingBreaks.length > 0 && <p className="mx-4 mt-2 rounded-md bg-warn-bg p-3 text-sm font-semibold text-warning">A recorded break spans one of the split times. Breaks attach to segments by time overlap, so double-check the day's hours after saving.</p>}
        <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
          <button className="min-h-12 rounded-md border border-input-border px-4 font-bold" type="button" onClick={onCancel}>Cancel</button>
          <button className="min-h-12 rounded-md bg-accent px-4 font-bold text-white disabled:opacity-60" type="button" disabled={isBusy || !plan.ok || !savePlan?.ok} onClick={() => plan.ok && onSave(plan.segments)}>Save Split</button>
        </div>
      </div>
    </FormModal>
  );
}

function splitAtlanticDateTimeInput(input: string) {
  const [date, time] = formatAtlanticDateTimeInput(input).split('T');
  return { date, time };
}

export function resolveEditedClockOutForSave(clockOut: string, existingClockOut: string | null) {
  return clockOut ? parseAtlanticDateTimeInput(clockOut) : existingClockOut ?? null;
}

export function buildEntryEditorPatch({
  entry,
  jobCodeId,
  clockIn,
  clockOut,
  notes,
}: {
  entry: TimeEntry;
  jobCodeId: string;
  clockIn: string;
  clockOut: string;
  notes: string;
}): Partial<Pick<TimeEntry, 'jobCodeId' | 'clockIn' | 'clockOut' | 'notes'>> {
  const patch: Partial<Pick<TimeEntry, 'jobCodeId' | 'clockIn' | 'clockOut' | 'notes'>> = {};
  const nextJobCodeId = jobCodeId || null;
  const displayedClockIn = formatAtlanticDateTimeInput(entry.clockIn);
  const displayedClockOut = entry.clockOut ? formatAtlanticDateTimeInput(entry.clockOut) : '';
  const resolvedClockOut = resolveEditedClockOutForSave(clockOut, entry.clockOut ?? null);

  if (nextJobCodeId !== entry.jobCodeId) patch.jobCodeId = nextJobCodeId;
  if (clockIn !== displayedClockIn) patch.clockIn = parseAtlanticDateTimeInput(clockIn);
  if (clockOut !== displayedClockOut && resolvedClockOut !== entry.clockOut) patch.clockOut = resolvedClockOut;
  if (notes !== (entry.notes ?? '')) patch.notes = notes;

  return patch;
}

function ManualEntryForm({ employee, jobSites, jobCodes, isBusy, error, onCancel, onSave }: { employee: Profile; jobSites: JobSite[]; jobCodes: JobCode[]; isBusy: boolean; error: string | null; onCancel: () => void; onSave: (values: { jobCodeId: string | null; eventType: TimeEntry['eventType']; clockIn: string; clockOut: string | null; notes: string }) => void }) {
  const [eventType, setEventType] = useState<TimeEntry['eventType']>('work');
  const [jobCodeId, setJobCodeId] = useState(jobCodes[0]?.id ?? '');
  const [clockInDate, setClockInDate] = useState(() => getAtlanticDateKey(new Date()));
  const [clockInTime, setClockInTime] = useState('');
  const [clockOutDate, setClockOutDate] = useState(() => getAtlanticDateKey(new Date()));
  const [clockOutTime, setClockOutTime] = useState('');
  const [clockOutDateEdited, setClockOutDateEdited] = useState(false);
  const [breakDurationMinutes, setBreakDurationMinutes] = useState('30');
  const [notes, setNotes] = useState('');
  const isBreak = eventType === 'break';
  const breakDuration = Number(breakDurationMinutes);
  const hasValidBreakDuration = !isBreak || (Number.isFinite(breakDuration) && breakDuration > 0);
  const clockIn = combineManualDateTime(clockInDate, clockInTime);
  const clockOut = isBreak ? '' : combineManualDateTime(clockOutDate, clockOutTime);

  useEffect(() => {
    if (isBreak && !notes) setNotes('Break');
    if (!isBreak && notes === 'Break') setNotes('');
  }, [isBreak, notes]);

  useEffect(() => {
    if (!clockOutDateEdited) setClockOutDate(clockInDate);
  }, [clockInDate, clockOutDateEdited]);

  const handleSave = () => {
    const clockInIso = parseAtlanticDateTimeInput(clockIn);
    const clockOutIso = isBreak ? new Date(new Date(clockInIso).getTime() + breakDuration * 60_000).toISOString() : clockOut ? parseAtlanticDateTimeInput(clockOut) : null;
    onSave({ eventType, jobCodeId: isBreak ? null : jobCodeId, clockIn: clockInIso, clockOut: clockOutIso, notes });
  };

  return (
    <FormModal onClose={onCancel}>
      <FormBox
        errorNotice={error ? <FormErrorNotice message={error} /> : undefined}
        title={`Manual entry for ${employee.firstName}`}
        helperText={isBreak ? 'Create a completed admin-entered break in Atlantic time.' : 'Create a new admin-entered work entry in Atlantic time. Leave punch out blank to create an open shift.'}
        isBusy={isBusy}
        requireJobCode={!isBreak}
        requireClockOut={false}
        requireNotes={false}
        onCancel={onCancel}
        onSave={handleSave}
        submitLabel={isBreak ? 'Add Break' : 'Add Entry'}
        jobSites={jobSites}
        jobCodes={jobCodes}
        jobCodeId={jobCodeId}
        setJobCodeId={setJobCodeId}
        clockIn={clockIn}
        setClockIn={() => undefined}
        clockOut={clockOut}
        setClockOut={() => undefined}
        notes={notes}
        setNotes={setNotes}
        entryTypeControl={<EntryTypeControl value={eventType} onChange={setEventType} />}
        clockInLabel={isBreak ? 'Break start' : 'Punch in'}
        clockOutLabel={isBreak ? 'Break end' : 'Punch out'}
        timeSectionLabel={isBreak ? 'Break time' : 'Punch times'}
        notesLabel={isBreak ? 'Break note' : 'Description / shift note'}
        extraSaveDisabled={isBreak && !hasValidBreakDuration}
        validationMessage={isBreak && !hasValidBreakDuration ? 'Enter a break duration greater than 0 minutes.' : null}
        timeFields={isBreak ? (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <ManualDateTimeInput label="Break start" date={clockInDate} time={clockInTime} setDate={setClockInDate} setTime={setClockInTime} />
            <label className="block text-sm font-semibold text-muted">
              Duration
              <div className="mt-1.5 flex min-h-12 items-center rounded-md border border-input-border bg-card">
                <input className="min-h-12 min-w-0 flex-1 rounded-md bg-transparent px-3 text-base outline-none" type="number" inputMode="numeric" min="1" step="1" value={breakDurationMinutes} onChange={(event) => setBreakDurationMinutes(event.target.value)} />
                <span className="pr-3 text-sm font-bold text-muted">minutes</span>
              </div>
            </label>
          </div>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <ManualDateTimeInput label="Punch in" date={clockInDate} time={clockInTime} setDate={setClockInDate} setTime={setClockInTime} />
            <ManualDateTimeInput label="Punch out" date={clockOutDate} time={clockOutTime} setDate={(value) => { setClockOutDateEdited(true); setClockOutDate(value); }} setTime={setClockOutTime} />
          </div>
        )}
      />
    </FormModal>
  );
}

function combineManualDateTime(date: string, time: string): string {
  const dateKey = date.trim();
  const timeValue = time.trim();
  return dateKey && timeValue ? `${dateKey}T${timeValue}` : '';
}

function ManualDateTimeInput({ label, date, time, setDate, setTime }: { label: string; date: string; time: string; setDate: (value: string) => void; setTime: (value: string) => void }) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
      <label className="block text-sm font-semibold text-muted">
        {label} date
        <input className="mt-1.5 min-h-12 w-full min-w-0 rounded-md border border-input-border bg-card px-3" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      <label className="block text-sm font-semibold text-muted">
        {label} time
        <input className="mt-1.5 min-h-12 w-full min-w-0 rounded-md border border-input-border bg-card px-3" type="time" value={time} onChange={(event) => setTime(event.target.value)} />
      </label>
    </div>
  );
}

function EntryTypeControl({ value, onChange }: { value: TimeEntry['eventType']; onChange: (value: TimeEntry['eventType']) => void }) {
  return (
    <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
      <p className="text-sm font-bold text-muted-strong">Entry type</p>
      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          className={`min-h-12 rounded-md border px-4 text-left font-bold transition ${value === 'work' ? 'border-accent bg-badge-neutral text-ink' : 'border-input-border text-muted hover:text-ink'}`}
          type="button"
          onClick={() => onChange('work')}
          aria-pressed={value === 'work'}
        >
          Work
          <span className="mt-1 block text-xs font-semibold text-muted">Job time or open shift</span>
        </button>
        <button
          className={`min-h-12 rounded-md border px-4 text-left font-bold transition ${value === 'break' ? 'border-accent bg-badge-neutral text-ink' : 'border-input-border text-muted hover:text-ink'}`}
          type="button"
          onClick={() => onChange('break')}
          aria-pressed={value === 'break'}
        >
          Break
          <span className="mt-1 block text-xs font-semibold text-muted">Manual lunch or break period</span>
        </button>
      </div>
    </div>
  );
}

function FormModal({ children, onClose }: { children: ReactNode; onClose?: () => void }) {
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  // Render into document.body via a portal. On mobile the app scrolls inside
  // .app-shell-content (overflow-y:auto + -webkit-overflow-scrolling:touch).
  // iOS Safari clips a position:fixed descendant of such a container and scrolls
  // it with the page, which was trapping the modal's footer under the bottom nav
  // and making Save unreachable. Portaling to body pins the overlay to the real
  // viewport. The card is height-bounded and scrolls internally so every field
  // (and Save) stays reachable regardless of the address bar or bottom nav.
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-black/40 px-3 pb-[max(1.5rem,calc(env(safe-area-inset-bottom)+1rem))] pt-[max(1.5rem,calc(env(safe-area-inset-top)+1rem))] sm:p-6">
      <div className="flex w-full flex-col overflow-hidden rounded-md bg-card shadow-soft max-h-[calc(100dvh-max(1.5rem,calc(env(safe-area-inset-top)+1rem))-max(1.5rem,calc(env(safe-area-inset-bottom)+1rem)))] sm:max-h-[calc(100dvh-3rem)] sm:max-w-2xl">
        {onClose && (
          <div className="flex flex-none justify-end px-4 pt-3">
            <button className="flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-card-alt hover:text-ink" type="button" aria-label="Close" onClick={onClose}>
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" /></svg>
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const OT_DISPLAY_THRESHOLD_HOURS = 0.005;

// Jobs this employee worked in the same overtime pool (week, or pay period on 9x9)
// as the shift, other than the shift's own job, with how many regular hours each
// still has to take overtime on. A job with none left could not receive any.
function reassignTargetJobs(entry: TimeEntry, periodEntries: TimeEntry[], employee: Profile, settings: PayPeriodSettings, jobById: Map<string, JobCode>, hoursById: Map<string, EntryHours>) {
  const bucketKey = getOvertimeBucket(entry, employee, settings).key;
  const capacity = new Map<string, number>();
  periodEntries
    .filter((candidate) => candidate.eventType === 'work' && candidate.clockOut && candidate.jobCodeId && candidate.jobCodeId !== entry.jobCodeId)
    .filter((candidate) => getOvertimeBucket(candidate, employee, settings).key === bucketKey)
    // periodEntries is already this pay period only, matching the calculation's same-period rule.
    .forEach((candidate) => {
      const jobId = candidate.jobCodeId as string;
      capacity.set(jobId, (capacity.get(jobId) ?? 0) + (hoursById.get(candidate.id)?.regularHours ?? 0));
    });
  return [...capacity.entries()]
    .filter(([jobId, regularHours]) => jobById.has(jobId) && regularHours >= 0.01)
    .map(([jobId, regularHours]) => ({ jobId, regularHours }));
}

function ReassignOtModal({ entry, availableOtHours, targetJobs, jobLabel, isBusy, error, onFieldsChange, onCancel, onSave }: {
  entry: TimeEntry;
  availableOtHours: number;
  targetJobs: Array<{ jobId: string; regularHours: number }>;
  jobLabel: (jobCodeId: string) => string;
  isBusy: boolean;
  error: string | null;
  onFieldsChange: () => void;
  onCancel: () => void;
  onSave: (values: { targetJobCodeId: string; hours: number; reason: string }) => void;
}) {
  const floorHours = (value: number) => Math.floor(value * 100 + 1e-6) / 100;
  const [chosenJobCodeId, setTargetJobCodeId] = useState(targetJobs[0]?.jobId ?? '');
  // If the data refreshes while the pop-up is open, fall back to a job that is still valid.
  const targetJobCodeId = targetJobs.some((job) => job.jobId === chosenJobCodeId) ? chosenJobCodeId : targetJobs[0]?.jobId ?? '';
  const targetCapacity = targetJobs.find((job) => job.jobId === targetJobCodeId)?.regularHours ?? 0;
  // Never more than the shift's overtime, nor more regular hours than the target job has to swap.
  const maxHours = floorHours(Math.min(availableOtHours, targetCapacity));
  const [hoursText, setHoursText] = useState(maxHours.toFixed(2));
  const [reason, setReason] = useState('');
  const hours = Number(hoursText);
  const hoursValid = Number.isFinite(hours) && hours > 0 && hours <= maxHours;
  const canSave = !isBusy && Boolean(targetJobCodeId) && hoursValid && Boolean(reason.trim());
  const change = <T,>(setter: (value: T) => void) => (value: T) => { setter(value); onFieldsChange(); };

  return (
    <FormModal onClose={onCancel}>
      <div className="rounded-md border border-app-border bg-card shadow-soft">
        <div className="border-b border-app-border-subtle p-4">
          <h3 className="text-lg font-bold">Reassign OT</h3>
          <p className="mt-1 text-sm font-semibold text-muted">{jobLabel(entry.jobCodeId ?? '')}, {formatAtlanticDateTime(entry.clockIn)} - {entry.clockOut ? formatAtlanticDateTime(entry.clockOut) : ''}</p>
          <p className="mt-2 text-sm text-muted">This shift carries {(Math.floor(availableOtHours * 100 + 1e-6) / 100).toFixed(2)}h of overtime. Reassigning charges that overtime to another job instead. The employee's hours and pay do not change.</p>
        </div>
        <div className="space-y-4 p-4">
          {targetJobs.length === 0 ? (
            <p className="rounded-md bg-card-alt p-3 text-sm font-semibold text-muted">No other job this employee worked in the same overtime period has regular hours left to take this overtime.</p>
          ) : (
            <>
              <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
                <label className="block text-sm font-semibold text-muted">
                  Charge the overtime to
                  <select className="entry-form-select mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3" value={targetJobCodeId} onChange={(event) => {
                    const jobId = event.target.value;
                    const nextCapacity = targetJobs.find((job) => job.jobId === jobId)?.regularHours ?? 0;
                    change(setTargetJobCodeId)(jobId);
                    const nextMax = floorHours(Math.min(availableOtHours, nextCapacity));
                    if (!(Number(hoursText) <= nextMax)) setHoursText(nextMax.toFixed(2));
                  }}>
                    {targetJobs.map(({ jobId, regularHours }) => <option key={jobId} value={jobId}>{jobLabel(jobId)} ({floorHours(regularHours).toFixed(2)}h regular)</option>)}
                  </select>
                </label>
                <p className="mt-2 text-xs font-semibold text-muted">Only jobs this employee worked in the same overtime period, with regular hours that can take on the overtime, are listed.</p>
              </div>
              <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
                <label className="block text-sm font-semibold text-muted">
                  Overtime hours to reassign (up to {maxHours.toFixed(2)}h)
                  <input aria-describedby="reassign-ot-hours-error" className="mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3" type="number" inputMode="decimal" min="0.01" max={maxHours} step="0.01" value={hoursText} onChange={(event) => change(setHoursText)(event.target.value)} />
                </label>
                {!hoursValid && hoursText !== '' && <p id="reassign-ot-hours-error" className="mt-2 text-xs font-semibold text-error-text">Enter between 0.01h and {maxHours.toFixed(2)}h.</p>}
              </div>
              <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
                <label className="block text-sm font-semibold text-muted">
                  Reason
                  <textarea className="mt-1.5 min-h-24 w-full rounded-md border border-input-border bg-card p-3 text-base" value={reason} onChange={(event) => change(setReason)(event.target.value)} placeholder="Why this job should carry the overtime" />
                </label>
              </div>
            </>
          )}
        </div>
        {error && <FormErrorNotice message={error} />}
        <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
          <button className="min-h-12 rounded-md border border-input-border px-4 font-bold" type="button" onClick={onCancel}>Cancel</button>
          <button className="min-h-12 rounded-md bg-accent px-4 font-bold text-white disabled:opacity-60" type="button" disabled={!canSave} onClick={() => onSave({ targetJobCodeId, hours: Math.round(hours * 100) / 100, reason: reason.trim() })}>Reassign OT</button>
        </div>
      </div>
    </FormModal>
  );
}

function FormErrorNotice({ message }: { message: string }) {
  return <p className="mx-4 rounded-md border border-error-border bg-error-bg p-3 text-sm font-semibold text-error-text" role="alert">Not saved. {message}</p>;
}

function FormBox(props: { errorNotice?: ReactNode; title: string; helperText?: string; isBusy: boolean; requireJobCode: boolean; requireClockOut?: boolean; requireNotes: boolean; onCancel: () => void; onSave: () => void; submitLabel: string; jobSites: JobSite[]; jobCodes: JobCode[]; jobCodeId: string; setJobCodeId: (value: string) => void; clockIn: string; setClockIn: (value: string) => void; clockOut: string; setClockOut: (value: string) => void; notes: string; setNotes: (value: string) => void; entryTypeControl?: ReactNode; clockInLabel?: string; clockOutLabel?: string; timeSectionLabel?: string; notesLabel?: string; timeFields?: ReactNode; extraSaveDisabled?: boolean; validationMessage?: ReactNode }) {
  const hasInvalidRange = Boolean(props.clockIn && props.clockOut && new Date(parseAtlanticDateTimeInput(props.clockOut)).getTime() <= new Date(parseAtlanticDateTimeInput(props.clockIn)).getTime());
  const isIncomplete = (props.requireJobCode && !props.jobCodeId) || !props.clockIn || (props.requireClockOut && !props.clockOut) || (props.requireNotes && !props.notes.trim());
  const isSaveDisabled = props.isBusy || isIncomplete || hasInvalidRange || Boolean(props.extraSaveDisabled);
  const siteById = jobSiteById(props.jobSites);

  return (
    <div className="rounded-md border border-app-border bg-card shadow-soft">
      <div className="border-b border-app-border-subtle p-4">
      <h3 className="text-lg font-bold">{props.title}</h3>
        {props.helperText && <p className="mt-1 text-sm font-semibold text-muted">{props.helperText}</p>}
      </div>
      <div className="space-y-4 p-4">
        {props.entryTypeControl}
        {props.requireJobCode && (
          <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
            <label className="block text-sm font-semibold text-muted">
              Job code
              <select className="entry-form-select mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3" value={props.jobCodeId} onChange={(event) => props.setJobCodeId(event.target.value)}>
                {props.jobCodes.map((job) => <option key={job.id} value={job.id}>{jobDisplayName(job, job.jobSiteId ? siteById.get(job.jobSiteId) : null)}</option>)}
              </select>
            </label>
          </div>
        )}
        <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
          <p className="text-sm font-bold text-muted-strong">{props.timeSectionLabel || 'Punch times'}</p>
          {props.timeFields ?? (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block text-sm font-semibold text-muted">
                {props.clockInLabel || 'Punch in'}
                <input className="mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3" type="datetime-local" value={props.clockIn} onChange={(event) => props.setClockIn(event.target.value)} />
              </label>
              <label className="block text-sm font-semibold text-muted">
                {props.clockOutLabel || 'Punch out'}
                <input className="mt-1.5 min-h-12 w-full rounded-md border border-input-border bg-card px-3" type="datetime-local" value={props.clockOut} onChange={(event) => props.setClockOut(event.target.value)} />
              </label>
            </div>
          )}
        </div>
        <div className="rounded-md border border-app-border-subtle bg-card-alt p-3">
          <label className="block text-sm font-semibold text-muted">
            {props.notesLabel || 'Description / shift note'}
            <textarea className="mt-1.5 min-h-24 w-full rounded-md border border-input-border bg-card p-3 text-base" value={props.notes} onChange={(event) => props.setNotes(event.target.value)} placeholder="Optional shift note" />
          </label>
        </div>
      </div>
      {hasInvalidRange && <p className="mx-4 rounded-md bg-error-bg p-3 text-sm font-semibold text-error-text">Punch out must be after punch in.</p>}
      {props.requireClockOut && !props.clockOut && <p className="mx-4 rounded-md bg-card-alt p-3 text-sm font-semibold text-muted">Break entries need a punch out time.</p>}
      {props.requireNotes && !props.notes.trim() && <p className="mx-4 rounded-md bg-card-alt p-3 text-sm font-semibold text-muted">Manual entries need a short note.</p>}
      {props.validationMessage && <p className="mx-4 rounded-md bg-card-alt p-3 text-sm font-semibold text-muted">{props.validationMessage}</p>}
      {props.errorNotice}
      <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
        <button className="min-h-12 rounded-md border border-input-border px-4 font-bold" type="button" onClick={props.onCancel}>Cancel</button>
        <button className="min-h-12 rounded-md bg-accent px-4 font-bold text-white disabled:opacity-60" type="button" disabled={isSaveDisabled} onClick={props.onSave}>{props.submitLabel}</button>
      </div>
    </div>
  );
}

function name(profile?: Profile | null) {
  return profile ? `${profile.firstName} ${profile.lastName}` : 'unknown admin';
}

function emptyTimeSummary(): TimeSummary {
  return {
    grossWorkHours: 0,
    breakHours: 0,
    paidBreakHours: 0,
    unpaidBreakHours: 0,
    netWorkHours: 0,
    regularHours: 0,
    overtimeHours: 0,
    grossPay: 0,
    unattributedBreakHours: 0,
  };
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md bg-card-alt p-3"><dt className="font-semibold text-muted">{label}</dt><dd className="mt-1 text-lg font-bold">{value}</dd></div>;
}
