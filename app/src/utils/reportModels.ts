import type { JobCode, JobSite, OvertimeReassignment, PayPeriodSettings, Profile, TimeEntry } from '../domain/types';
import { getPayPeriodForDate } from '../hooks/usePayPeriodSettings';
import { getAtlanticDateKey } from './time';
import { jobDisplayNameById, jobPropertyName, jobSiteById } from './jobs';
import { PEI_OVERTIME_EFFECTIVE_DATE, computeEntryHours } from './timecardHours';
import { calculatePayrollGrossPay, roundHours, roundMoney } from './payrollRounding';

export type ReportCellValue = string | number | null;

export interface ReportColumn {
  key: string;
  label: string;
  width: number;
  align?: 'left' | 'right' | 'center';
  format?: 'date' | 'time' | 'hours' | 'currency' | 'text';
  previewClassName?: string;
}

export interface ReportModel {
  title: string;
  subtitle: string;
  columns: ReportColumn[];
  rows: Record<string, ReportCellValue>[];
  summary: Array<{ label: string; value: string }>;
  exceptions: Array<{ severity: 'blocker' | 'review'; message: string }>;
  sheets?: Array<{
    title: string;
    subtitle?: string;
    columns: ReportColumn[];
    rows: Record<string, ReportCellValue>[];
  }>;
}

interface BuildDetailedTimecardReportParams {
  entries: TimeEntry[];
  contextEntries?: TimeEntry[];
  warningEntries?: TimeEntry[];
  profiles: Profile[];
  jobSites: JobSite[];
  jobCodes: JobCode[];
  payPeriodSettings: PayPeriodSettings;
  // Admin overtime reassignments; they move overtime between jobs, never change totals.
  otReassignments?: OvertimeReassignment[];
  periodStart: string;
  periodEnd: string;
  /**
   * How the selected range reads in titles and totals. Defaults to the bare
   * `start to end` span; multi-period and all-time selections pass a label that
   * says how many pay periods are covered.
   */
  periodLabel?: string;
  now?: Date;
}

interface BuildPeriodReportParams extends BuildDetailedTimecardReportParams {}

const HOURS_BY_LOCATION_COLUMNS: ReportColumn[] = [
  { key: 'description', label: 'Property / Job / Employee', width: 44 },
  { key: 'regularHours', label: 'Reg', width: 11, format: 'hours', align: 'right' },
  { key: 'otHours', label: 'OT', width: 11, format: 'hours', align: 'right' },
  { key: 'estPay', label: 'Est Pay', width: 13, format: 'currency', align: 'right' },
  { key: 'totalHours', label: 'Total', width: 11, format: 'hours', align: 'right' },
];

function withOtMovedColumn(columns: ReportColumn[], afterKey: string): ReportColumn[] {
  const index = columns.findIndex((column) => column.key === afterKey);
  const moved: ReportColumn = { key: 'otMoved', label: 'OT Moved', width: 11, format: 'hours', align: 'right' };
  return [...columns.slice(0, index + 1), moved, ...columns.slice(index + 1)];
}

const DETAIL_COLUMNS: ReportColumn[] = [
  { key: 'date', label: 'Date', width: 13, format: 'date' },
  { key: 'employee', label: 'Employee', width: 24 },
  { key: 'employeeType', label: 'Employee Type', width: 15 },
  { key: 'property', label: 'Property', width: 22 },
  { key: 'jobCode', label: 'Job Code', width: 12 },
  { key: 'job', label: 'Job', width: 24 },
  { key: 'firstIn', label: 'First In', width: 13, format: 'time', align: 'right' },
  { key: 'lastOut', label: 'Last Out', width: 13, format: 'time', align: 'right' },
  { key: 'shiftLength', label: 'Shift Length', width: 12, format: 'hours', align: 'right' },
  { key: 'paidBreak', label: 'Paid Break', width: 12, format: 'hours', align: 'right' },
  { key: 'unpaidBreak', label: 'Unpaid Break', width: 14, format: 'hours', align: 'right' },
  { key: 'regularHours', label: 'Regular Hours', width: 14, format: 'hours', align: 'right' },
  { key: 'otHours', label: 'OT Hours', width: 11, format: 'hours', align: 'right' },
  { key: 'paidHours', label: 'Paid Hours', width: 12, format: 'hours', align: 'right' },
  { key: 'gpsStatus', label: 'GPS Status', width: 15 },
  { key: 'entryStatus', label: 'Entry Status', width: 13 },
  { key: 'notes', label: 'Notes', width: 55 },
];

export function buildDetailedTimecardReport({
  entries,
  contextEntries,
  warningEntries,
  profiles,
  jobSites,
  jobCodes,
  payPeriodSettings,
  otReassignments = [],
  periodStart,
  periodEnd,
  periodLabel,
  now = new Date(),
}: BuildDetailedTimecardReportParams): ReportModel {
  const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
  const jobById = new Map(jobCodes.map((job) => [job.id, job]));
  const siteById = jobSiteById(jobSites);
  const workEntries = entries
    .filter((entry) => entry.eventType === 'work')
    .sort((a, b) => a.clockIn.localeCompare(b.clockIn));
  const calculationEntries = contextEntries ?? entries;
  const warningScopeEntries = warningEntries ?? entries;
  const hoursResult = computeEntryHours(calculationEntries, profileById, payPeriodSettings, now, otReassignments);
  const warningResult = warningScopeEntries === calculationEntries
    ? hoursResult
    : computeEntryHours(warningScopeEntries, profileById, payPeriodSettings, now, otReassignments);
  const { byEntryId } = hoursResult;

  const rows = workEntries.map((entry) => {
    const profile = profileById.get(entry.userId);
    const job = entry.jobCodeId ? jobById.get(entry.jobCodeId) ?? null : null;
    const site = job?.jobSiteId ? siteById.get(job.jobSiteId) ?? null : null;
    const hours = byEntryId.get(entry.id) ?? { durationHours: 0, paidBreakHours: 0, unpaidBreakHours: 0, paidHours: 0, regularHours: 0, otHours: 0, otReassignedOutHours: 0, otReassignedInHours: 0, isOpen: !entry.clockOut };

    return {
      date: getAtlanticDateKey(entry.clockIn),
      employee: profile ? `${profile.firstName} ${profile.lastName}` : 'Unknown',
      employeeType: profile ? profileLabel(profile) : 'Unknown',
      property: jobPropertyName(job, site),
      jobCode: job?.code ?? 'Missing',
      job: jobDisplayNameById(entry.jobCodeId, jobById, siteById),
      firstIn: entry.clockIn,
      lastOut: entry.clockOut ?? null,
      shiftLength: roundHours(hours.durationHours),
      paidBreak: roundHours(hours.paidBreakHours),
      unpaidBreak: roundHours(hours.unpaidBreakHours),
      regularHours: roundHours(hours.regularHours),
      otHours: roundHours(hours.otHours),
      otMoved: roundHours(hours.otReassignedInHours - hours.otReassignedOutHours),
      paidHours: roundHours(hours.paidHours),
      gpsStatus: gpsStatus(entry),
      entryStatus: entry.clockOut ? 'Closed' : 'Open',
      notes: entry.notes ?? '',
    };
  });

  const totalPaidHours = rows.reduce((total, row) => total + Number(row.paidHours ?? 0), 0);
  const totalRegularHours = rows.reduce((total, row) => total + Number(row.regularHours ?? 0), 0);
  const totalOvertimeHours = rows.reduce((total, row) => total + Number(row.otHours ?? 0), 0);
  const openEntries = workEntries.filter((entry) => !entry.clockOut).length;
  const openBreaks = warningScopeEntries.filter((entry) => entry.eventType === 'break' && !entry.clockOut).length;
  const missingJobCodes = workEntries.filter((entry) => !entry.jobCodeId).length;
  const visibleWorkEntryIds = new Set(workEntries.map((entry) => entry.id));
  // Count a broken reassignment when either side of it is in this report: its source
  // shift, or a shift of the same employee on the receiving job (a report filtered to
  // the receiving job must still warn).
  const visibleUserJobs = new Set(workEntries.map((entry) => `${entry.userId}|${entry.jobCodeId ?? ''}`));
  const reassignmentsNeedingReview = otReassignments.filter((reassignment) => (
    hoursResult.reassignments.get(reassignment.id)?.needsReview
    && (visibleWorkEntryIds.has(reassignment.sourceEntryId) || visibleUserJobs.has(`${reassignment.userId}|${reassignment.targetJobCodeId}`))
  )).length;

  return {
    title: 'Timecard Detail',
    subtitle: `${periodLabel ?? `${periodStart} to ${periodEnd}`} | ${periodEnd >= PEI_OVERTIME_EFFECTIVE_DATE ? 'OT after 44 work hours/week, or 88 per pay period on 9x9 averaging' : `OT after ${payPeriodSettings.weeklyOvertimeThresholdHours} work hours/week`}`,
    // The OT Moved column only appears when a reassignment affects this report, so
    // ordinary exports keep their usual layout.
    columns: rows.some((row) => Number(row.otMoved) !== 0) ? withOtMovedColumn(DETAIL_COLUMNS, 'otHours') : DETAIL_COLUMNS,
    rows,
    summary: [
      { label: 'Paid hours', value: `${roundHours(totalPaidHours).toFixed(2)}h` },
      { label: 'Regular hours', value: `${roundHours(totalRegularHours).toFixed(2)}h` },
      { label: 'OT hours', value: `${roundHours(totalOvertimeHours).toFixed(2)}h` },
      { label: 'Open entries', value: openEntries.toString() },
    ],
    exceptions: [
      ...(openEntries > 0 ? [{ severity: 'blocker' as const, message: `${openEntries} open work ${openEntries === 1 ? 'entry' : 'entries'}` }] : []),
      ...(openBreaks > 0 ? [{ severity: 'blocker' as const, message: `${openBreaks} open break ${openBreaks === 1 ? 'entry' : 'entries'}` }] : []),
      ...(missingJobCodes > 0 ? [{ severity: 'review' as const, message: `${missingJobCodes} work ${missingJobCodes === 1 ? 'entry is' : 'entries are'} missing a job code` }] : []),
      ...(reassignmentsNeedingReview > 0 ? [{ severity: 'review' as const, message: `${reassignmentsNeedingReview} overtime ${reassignmentsNeedingReview === 1 ? 'reassignment' : 'reassignments'} could not be fully applied after later edits. Review on Timesheets.` }] : []),
      ...(warningResult.unattributedBreakHours > 0 ? [{ severity: 'review' as const, message: `${roundHours(warningResult.unattributedBreakHours).toFixed(2)}h of unpaid break time could not be matched to a work entry` }] : []),
    ],
  };
}

export function buildHoursByLocationReport(params: BuildPeriodReportParams): ReportModel {
  const detail = buildDetailedTimecardReport(params);
  const profileByName = new Map(params.profiles.map((profile) => [`${profile.firstName} ${profile.lastName}`, profile]));

  interface HoursAggregate {
    regularHours: number;
    otHours: number;
    otMoved: number;
    totalHours: number;
    estPay: number;
  }
  interface JobGroup extends HoursAggregate {
    label: string;
    employees: Map<string, Record<string, ReportCellValue>>;
  }
  interface PropertyGroup extends HoursAggregate {
    label: string;
    jobs: Map<string, JobGroup>;
  }

  const properties = new Map<string, PropertyGroup>();

  detail.rows.forEach((row) => {
    if (row.entryStatus === 'Open') return;
    const propertyLabel = String(row.property);
    const property = properties.get(propertyLabel) ?? {
      label: propertyLabel,
      jobs: new Map<string, JobGroup>(),
      regularHours: 0,
      otHours: 0,
      otMoved: 0,
      totalHours: 0,
      estPay: 0,
    };
    // Detail rows carry the full "property | code name" display; the property
    // band already names the property, so the job band drops that prefix.
    const jobLabelFull = String(row.job || row.property);
    const propertyPrefix = `${propertyLabel} | `;
    const jobLabel = jobLabelFull.startsWith(propertyPrefix) ? jobLabelFull.slice(propertyPrefix.length) : jobLabelFull;
    const jobKey = `${row.jobCode}|${jobLabelFull}`;
    const job = property.jobs.get(jobKey) ?? {
      label: jobLabel,
      employees: new Map<string, Record<string, ReportCellValue>>(),
      regularHours: 0,
      otHours: 0,
      otMoved: 0,
      totalHours: 0,
      estPay: 0,
    };

    const regularHours = Number(row.regularHours ?? 0);
    const otHours = Number(row.otHours ?? 0);
    const otMoved = Number(row.otMoved ?? 0);
    const rate = profileByName.get(String(row.employee))?.hourlyRate ?? 0;
    const estPay = calculatePayrollGrossPay({ regularHours, overtimeHours: otHours, hourlyRate: rate });
    const employeeKey = String(row.employee);
    const employee = job.employees.get(employeeKey) ?? {
      rowKind: 'detail',
      description: row.employee,
      regularHours: 0,
      otHours: 0,
      otMoved: 0,
      estPay: 0,
      totalHours: 0,
    };

    employee.regularHours = roundHours(Number(employee.regularHours ?? 0) + regularHours);
    employee.otHours = roundHours(Number(employee.otHours ?? 0) + otHours);
    employee.otMoved = roundHours(Number(employee.otMoved ?? 0) + otMoved);
    employee.totalHours = roundHours(Number(employee.totalHours ?? 0) + regularHours + otHours);
    employee.estPay = roundMoney(Number(employee.estPay ?? 0) + estPay);
    job.employees.set(employeeKey, employee);
    job.regularHours = roundHours(job.regularHours + regularHours);
    job.otHours = roundHours(job.otHours + otHours);
    job.otMoved = roundHours(job.otMoved + otMoved);
    job.totalHours = roundHours(job.totalHours + regularHours + otHours);
    job.estPay = roundMoney(job.estPay + estPay);
    property.jobs.set(jobKey, job);
    property.regularHours = roundHours(property.regularHours + regularHours);
    property.otHours = roundHours(property.otHours + otHours);
    property.otMoved = roundHours(property.otMoved + otMoved);
    property.totalHours = roundHours(property.totalHours + regularHours + otHours);
    property.estPay = roundMoney(property.estPay + estPay);
    properties.set(propertyLabel, property);
  });

  const emptyCells = { regularHours: null, otHours: null, otMoved: null, estPay: null, totalHours: null };
  const sortedProperties = [...properties.values()].sort((a, b) => a.label.localeCompare(b.label));
  const jobCount = sortedProperties.reduce((total, property) => total + property.jobs.size, 0);
  const rows = sortedProperties.flatMap((property) => {
    const jobs = [...property.jobs.values()].sort((a, b) => a.label.localeCompare(b.label));
    const jobRows = jobs.flatMap((job) => [
      { rowKind: 'group', description: job.label, ...emptyCells },
      ...[...job.employees.values()].sort((a, b) => String(a.description).localeCompare(String(b.description))),
      // A single-job property's subtotal would just repeat the property total.
      ...(jobs.length > 1
        ? [{
            rowKind: 'total',
            description: `Total ${job.label}`,
            regularHours: roundHours(job.regularHours),
            otHours: roundHours(job.otHours),
            otMoved: roundHours(job.otMoved),
            estPay: roundMoney(job.estPay),
            totalHours: roundHours(job.totalHours),
          }]
        : []),
    ]);
    return [
      { rowKind: 'property', description: property.label, ...emptyCells },
      ...jobRows,
      {
        rowKind: 'propertyTotal',
        description: `Total ${property.label}`,
        regularHours: roundHours(property.regularHours),
        otHours: roundHours(property.otHours),
        otMoved: roundHours(property.otMoved),
        estPay: roundMoney(property.estPay),
        totalHours: roundHours(property.totalHours),
      },
    ];
  });
  const totalRegularHours = sortedProperties.reduce((total, property) => total + property.regularHours, 0);
  const totalOtHours = sortedProperties.reduce((total, property) => total + property.otHours, 0);
  const totalHours = sortedProperties.reduce((total, property) => total + property.totalHours, 0);
  const totalPay = sortedProperties.reduce((total, property) => total + property.estPay, 0);
  rows.push({
    rowKind: 'grandTotal',
    // The subtitle right above already states how many pay periods this covers, so the
    // total row stays a plain span rather than nesting a parenthetical inside one.
    description: `Total (${params.periodStart} - ${params.periodEnd})`,
    regularHours: roundHours(totalRegularHours),
    otHours: roundHours(totalOtHours),
    // Nets to zero for a whole employee; a report filtered by job or site shows the
    // net overtime moved into (positive) or out of (negative) the jobs shown.
    otMoved: roundHours(sortedProperties.reduce((total, property) => total + property.otMoved, 0)),
    estPay: roundMoney(totalPay),
    totalHours: roundHours(totalHours),
  });

  return {
    title: 'Hours by Location',
    subtitle: params.periodLabel ?? `${params.periodStart} to ${params.periodEnd}`,
    columns: sortedProperties.some((property) => [...property.jobs.values()].some((job) => job.otMoved !== 0))
      ? withOtMovedColumn(HOURS_BY_LOCATION_COLUMNS, 'otHours')
      : HOURS_BY_LOCATION_COLUMNS,
    rows,
    summary: [
      { label: 'Properties / jobs', value: `${sortedProperties.length} / ${jobCount}` },
      { label: 'Total hours', value: `${roundHours(totalHours).toFixed(2)}h` },
      { label: 'Estimated pay', value: formatMoney(totalPay) },
      { label: 'Open entries excluded', value: detail.exceptions.some((exception) => exception.message.includes('open')) ? 'Yes' : 'No' },
    ],
    exceptions: detail.exceptions,
  };
}

export function buildPayrollSummaryReport(params: BuildPeriodReportParams): ReportModel {
  const detail = buildDetailedTimecardReport(params);
  const grouped = new Map<string, Record<string, ReportCellValue>>();

  detail.rows.forEach((row) => {
    if (row.entryStatus === 'Open') return;
    const payCycleEnding = getPayPeriodForDate(params.payPeriodSettings, String(row.date)).end;
    const key = `${payCycleEnding}|${row.employee}|${row.property}|${row.jobCode}`;
    const current = grouped.get(key) ?? {
      employee: row.employee,
      employeeType: row.employeeType,
      property: row.property,
      jobCode: row.jobCode,
      payCycleEnding,
      regularHours: 0,
      otHours: 0,
      totalHours: 0,
    };
    const regularHours = Number(row.regularHours ?? 0);
    const otHours = Number(row.otHours ?? 0);
    current.regularHours = roundHours(Number(current.regularHours ?? 0) + regularHours);
    current.otHours = roundHours(Number(current.otHours ?? 0) + otHours);
    current.totalHours = roundHours(Number(current.totalHours ?? 0) + regularHours + otHours);
    grouped.set(key, current);
  });

  const profileByName = new Map(params.profiles.map((profile) => [`${profile.firstName} ${profile.lastName}`, profile]));
  const rows = [...grouped.values()].sort((a, b) => (
    String(b.payCycleEnding).localeCompare(String(a.payCycleEnding))
      || `${a.employee}${a.property}${a.jobCode}`.localeCompare(`${b.employee}${b.property}${b.jobCode}`)
  )).map((row) => {
    const [firstName, ...lastNameParts] = String(row.employee).split(' ');
    const profile = profileByName.get(String(row.employee));
    const regularHours = Number(row.regularHours ?? 0);
    const otHours = Number(row.otHours ?? 0);
    const rate = profile?.hourlyRate ?? 0;
    return {
      firstName,
      lastName: lastNameParts.join(' '),
      location: row.property,
      regularHours,
      otHours,
      totalHours: row.totalHours,
      estPay: calculatePayrollGrossPay({ regularHours, overtimeHours: otHours, hourlyRate: rate }),
      name: row.employee,
      jobCode: row.jobCode,
      payCycleEnding: row.payCycleEnding,
      employeeType: row.employeeType,
    };
  });

  const jobCodeRows = buildJobCodeRows(params.jobSites, params.jobCodes);
  const totalHours = rows.reduce((total, row) => total + Number(row.totalHours ?? 0), 0);
  const totalPay = rows.reduce((total, row) => total + Number(row.estPay ?? 0), 0);

  return {
    title: 'Payroll Summary',
    subtitle: `${params.periodLabel ?? `${params.periodStart} to ${params.periodEnd}`} | Payroll review`,
    columns: [
      { key: 'firstName', label: 'First Name', width: 14 },
      { key: 'lastName', label: 'Last Name', width: 18 },
      { key: 'location', label: 'Location', width: 22 },
      { key: 'regularHours', label: 'Reg', width: 10, format: 'hours', align: 'right' },
      { key: 'otHours', label: 'OT', width: 10, format: 'hours', align: 'right' },
      { key: 'totalHours', label: 'Total', width: 10, format: 'hours', align: 'right' },
      { key: 'estPay', label: 'Est Pay', width: 13, format: 'currency', align: 'right' },
      { key: 'name', label: 'Name', width: 24 },
      { key: 'jobCode', label: 'Job Code', width: 12 },
      { key: 'payCycleEnding', label: 'Pay Cycle Ending', width: 16, format: 'date' },
      { key: 'employeeType', label: 'Employee Type', width: 15 },
    ],
    rows,
    summary: [
      { label: 'Rows', value: rows.length.toString() },
      { label: 'Total hours', value: `${roundHours(totalHours).toFixed(2)}h` },
      { label: 'Estimated pay', value: formatMoney(totalPay) },
      { label: 'Job mappings', value: jobCodeRows.length.toString() },
    ],
    exceptions: detail.exceptions,
    sheets: [
      {
        title: 'Job Codes',
        subtitle: 'Property and job code mapping included with the payroll workbook.',
        columns: [
          { key: 'property', label: 'Property', width: 24 },
          { key: 'jobCode', label: 'Job Code', width: 12 },
          { key: 'job', label: 'Job', width: 28 },
          { key: 'active', label: 'Active?', width: 10 },
          { key: 'archived', label: 'Archived?', width: 10 },
        ],
        rows: jobCodeRows,
      },
    ],
  };
}

function profileLabel(profile: Profile) {
  if (profile.role === 'admin') return 'Admin';
  return profile.workerType === 'contractor' ? 'Contractor' : 'Employee';
}

function gpsStatus(entry: TimeEntry) {
  if (!entry.clockInLat || (entry.clockOut && !entry.clockOutLat)) return 'No GPS';
  return 'GPS Captured';
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 2 }).format(value);
}

function buildJobCodeRows(jobSites: JobSite[], jobCodes: JobCode[]) {
  const siteById = jobSiteById(jobSites);
  return jobCodes
    .map((job) => {
      const site = job.jobSiteId ? siteById.get(job.jobSiteId) : null;
      return {
        property: site?.name ?? 'No property',
        jobCode: job.code ?? '',
        job: job.name,
        active: job.isActive ? 'Yes' : 'No',
        archived: job.isArchived ? 'Yes' : 'No',
      };
    })
    .sort((a, b) => `${a.property}${a.jobCode}${a.job}`.localeCompare(`${b.property}${b.jobCode}${b.job}`));
}
