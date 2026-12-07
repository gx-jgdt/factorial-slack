/**
 * factorial-slack - Daily HR digest
 *
 * Fetches from Factorial HR API and posts to Slack:
 *   - Employees on leave today
 *   - Employees with a birthday today
 *   - Employees with a work anniversary today
 *
 * Required environment variables:
 *   FACTORIAL_API_KEY   - Factorial API key (Admin › Integrations › API Keys)
 *   SLACK_WEBHOOK_URL   - Slack Incoming Webhook URL
 */

import { pathToFileURL } from 'node:url';

// ─── Config ──────────────────────────────────────────────────────────────────

const API_VERSION = '2026-07-01';
const API_BASE = `https://api.factorialhr.com/api/${API_VERSION}/resources`;
const API_KEY = process.env.FACTORIAL_API_KEY;
const SLACK_WEBHOOK = process.env.SLACK_WEBHOOK_URL;

// Leave type names treated as remote work (shown in a separate section, case-insensitive)
const REMOTE_WORK_TYPES = ['teletrabajo', 'remote work', 'trabajo remoto'];

// location_id -> Set of 'YYYY-MM-DD'. Each Factorial location has its own holiday
// calendar, so a UK employee must not be moved by a Spanish public holiday.
const HOLIDAYS_BY_LOCATION = new Map();
const NO_HOLIDAYS = new Set();
// Safety net when walking forward to the next working day
const MAX_SKIPPED_DAYS = 30;

// Icon per leave type, matched against the Factorial leave type name (first match wins)
const LEAVE_TYPE_EMOJI = [
  [/vacacion|vacation|holiday/i, '🏖️'],
  [/baja|m[eé]dic|sick|enferm/i, '🩺'],
  [/matern|patern|parental/i, '👶'],
  [/asuntos propios|personal|permiso/i, '📄'],
];

// --dry-run prints the Slack payload instead of posting it, so a message can be
// reviewed (e.g. pasted into Slack's Block Kit Builder) before it reaches a channel
const DRY_RUN = process.argv.includes('--dry-run');

if (!API_KEY) throw new Error('Missing env var: FACTORIAL_API_KEY');
if (!SLACK_WEBHOOK && !DRY_RUN) throw new Error('Missing env var: SLACK_WEBHOOK_URL');

// ─── Date helpers ─────────────────────────────────────────────────────────────

const DAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const DAYS_SHORT_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS_SHORT_EN = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const today = new Date();
// Work in local time; GitHub Actions runs in UTC, same timezone the cron is configured for
const todayISO = today.toISOString().slice(0, 10);         // YYYY-MM-DD
const todayMMDD = todayISO.slice(5);                        // MM-DD
const todayYear = today.getUTCFullYear();

function formatDateHuman(date) {
  return `${DAYS_EN[date.getUTCDay()]}, ${MONTHS_EN[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function formatDateShort(isoDate) {
  // isoDate: YYYY-MM-DD → "Apr 14"
  const [, mm, dd] = isoDate.split('-');
  return `${MONTHS_SHORT_EN[parseInt(mm, 10) - 1]} ${parseInt(dd, 10)}`;
}

function yearsAgo(isoDate) {
  return todayYear - parseInt(isoDate.slice(0, 4), 10);
}

function pluralYears(n) {
  return n === 1 ? '1 year' : `${n} years`;
}

// ─── Factorial API ────────────────────────────────────────────────────────────

async function factorialGet(path, params = {}) {
  const url = new URL(`${API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, String(v));
  }

  const res = await fetch(url.toString(), {
    headers: {
      'x-api-key': API_KEY,
      'Accept': 'application/json',
    },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Factorial ${res.status} ${path}: ${body}`);
  }

  return res.json();
}

// ─── Data fetching ────────────────────────────────────────────────────────────

async function fetchEmployees() {
  const data = await factorialGet('/employees/employees', { only_active: 'true' });
  // API may return { data: [...] } or directly an array depending on version
  return Array.isArray(data) ? data : (data.data ?? []);
}

async function fetchTeams() {
  try {
    const data = await factorialGet('/teams/teams');
    const list = Array.isArray(data) ? data : (data.data ?? []);
    return Object.fromEntries(list.map((t) => [String(t.id), t.name]));
  } catch {
    // Teams endpoint is optional - degrade gracefully if unavailable
    return {};
  }
}

async function fetchCompanyHolidays() {
  // GET /resources/holidays/company_holidays returns records shaped as
  // { id, location_id, summary, description, date, half_day }
  const byLocation = new Map();
  try {
    const data = await factorialGet('/holidays/company_holidays');
    const list = Array.isArray(data) ? data : (data.data ?? []);
    for (const holiday of list) {
      // A half-day holiday is still a working day, so it must not shift the return date
      if (holiday.half_day || !holiday.date) continue;
      const key = String(holiday.location_id);
      if (!byLocation.has(key)) byLocation.set(key, new Set());
      byLocation.get(key).add(holiday.date.slice(0, 10));
    }
  } catch (err) {
    // Optional signal - if holidays are unavailable we simply fall back to weekends
    console.warn(`  Company holidays unavailable (${err.message}) - weekends only.`);
  }
  return byLocation;
}

async function fetchTodayLeaves() {
  const data = await factorialGet('/timeoff/leaves', {
    from: todayISO,
    to: todayISO,
    approved: 'true',
    include_leave_type: 'true',
  });
  return Array.isArray(data) ? data : (data.data ?? []);
}

// ─── Processing ───────────────────────────────────────────────────────────────

// Names and leave types are editable in Factorial and land in a company-wide Slack
// message, where <...> renders as a link and <!channel> pings everyone. These are the
// three characters Slack requires escaping; & must go first or it double-escapes.
export function mrkdwn(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function getTeamName(employee, teamMap) {
  const teamId = employee.team_ids?.[0];
  if (!teamId) return null;
  const name = teamMap[String(teamId)];
  return name ? mrkdwn(name) : null;
}

function formatName(employee, teamMap) {
  const full = mrkdwn(`${employee.first_name} ${employee.last_name}`);
  const team = getTeamName(employee, teamMap);
  return team ? `${full} (${team})` : full;
}

function findBirthdays(employees, teamMap) {
  return employees
    .filter((e) => e.birthday_on?.slice(5) === todayMMDD)
    .map((e) => `• ${formatName(e, teamMap)} :tada:`);
}

function findNewHires(employees, teamMap) {
  return employees
    .filter((e) => {
      const start = e.start_date ?? e.employment_start_date;
      return start?.slice(0, 10) === todayISO;
    })
    .map((e) => `• ${formatName(e, teamMap)} :wave:`);
}

function findAnniversaries(employees, teamMap) {
  return employees
    .filter((e) => {
      const start = e.start_date ?? e.employment_start_date;
      if (!start) return false;
      return start.slice(5) === todayMMDD && parseInt(start.slice(0, 4), 10) < todayYear;
    })
    .map((e) => {
      const start = e.start_date ?? e.employment_start_date;
      return `• ${formatName(e, teamMap)} - ${pluralYears(yearsAgo(start))} at the company :tada:`;
    });
}

function isoToUTC(isoDate) {
  return Date.UTC(
    parseInt(isoDate.slice(0, 4), 10),
    parseInt(isoDate.slice(5, 7), 10) - 1,
    parseInt(isoDate.slice(8, 10), 10),
  );
}

function daysUntil(isoDate) {
  // Number of calendar days from today (UTC) to isoDate
  const base = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((isoToUTC(isoDate) - base) / 86_400_000);
}

function isWeekend(ms) {
  const dow = new Date(ms).getUTCDay();
  return dow === 0 || dow === 6;
}

function isNonWorkingDay(ms, holidays) {
  return isWeekend(ms) || holidays.has(new Date(ms).toISOString().slice(0, 10));
}

function holidaysForLocation(locationId) {
  // Employees with no location fall back to weekends only - better a return date
  // that is slightly early than one shifted by a holiday they do not observe
  return HOLIDAYS_BY_LOCATION.get(String(locationId)) ?? NO_HOLIDAYS;
}

function nextWorkingDay(isoDate, holidays = NO_HOLIDAYS) {
  // First working day strictly after isoDate: skips weekends and the holidays of
  // the employee's own location. Capped so a bad holiday feed can't hang.
  let ms = isoToUTC(isoDate) + 86_400_000;
  for (let i = 0; i < MAX_SKIPPED_DAYS && isNonWorkingDay(ms, holidays); i += 1) {
    ms += 86_400_000;
  }
  return new Date(ms).toISOString().slice(0, 10);
}

function leaveCountdown(endDate, holidays) {
  // endDate is the LAST day of the absence (inclusive), so the employee is only
  // back on the next working day after it.
  const backOn = nextWorkingDay(endDate, holidays);
  const days = daysUntil(backOn);
  if (days === 1) return 'back tomorrow';

  const dow = new Date(isoToUTC(backOn)).getUTCDay();
  if (days <= 6) return `back ${DAYS_EN[dow]}`;
  return `back ${DAYS_SHORT_EN[dow]}, ${formatDateShort(backOn)}`;
}

function leaveTypeEmoji(type) {
  for (const [pattern, emoji] of LEAVE_TYPE_EMOJI) {
    if (pattern.test(type)) return emoji;
  }
  return '📌';
}

function buildLeaveEntries(leaves, employees, teamMap) {
  const employeeById = Object.fromEntries(employees.map((e) => [String(e.id), e]));

  return leaves.map((leave) => {
    const employee = employeeById[String(leave.employee_id)];
    const name = mrkdwn(employee
      ? `${employee.first_name} ${employee.last_name}`
      : (leave.employee_full_name ?? `Employee #${leave.employee_id}`));

    const type = mrkdwn(leave.leave_type_name ?? 'Absence');
    const startDate = leave.start_on ?? leave.start_date;
    const endDate = leave.finish_on ?? leave.end_date;

    const holidays = holidaysForLocation(employee?.location_id);

    let status = 'end date unknown';
    let backOn = null;
    if (endDate) {
      backOn = nextWorkingDay(endDate, holidays);
      status = startDate === endDate ? 'today only' : leaveCountdown(endDate, holidays);
    }

    return {
      name,
      team: employee ? getTeamName(employee, teamMap) : null,
      type,
      status,
      backOn,
    };
  });
}

function groupEntriesByType(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.type)) groups.set(entry.type, []);
    groups.get(entry.type).push(entry);
  }

  // Soonest back first within a group; biggest group first overall
  for (const list of groups.values()) {
    list.sort((a, b) =>
      (a.backOn ?? '9999-12-31').localeCompare(b.backOn ?? '9999-12-31') ||
      a.name.localeCompare(b.name));
  }

  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}

// ─── Slack message ────────────────────────────────────────────────────────────

// Slack renders a section's `fields` as a two-column grid, capped at 10 fields
const ROWS_PER_SECTION = 5;
// Slack rejects messages with more than 50 blocks
const MAX_BLOCKS = 50;

function section(text) {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

function context(text) {
  return { type: 'context', elements: [{ type: 'mrkdwn', text }] };
}

function header(text) {
  return { type: 'header', text: { type: 'plain_text', text, emoji: true } };
}

function divider() {
  return { type: 'divider' };
}

function entryRows(entries) {
  // Name + team on the left, return date on the right, so the dates line up in a column
  const blocks = [];
  for (let i = 0; i < entries.length; i += ROWS_PER_SECTION) {
    const fields = entries.slice(i, i + ROWS_PER_SECTION).flatMap((entry) => [
      { type: 'mrkdwn', text: entry.team ? `*${entry.name}*  _${entry.team}_` : `*${entry.name}*` },
      { type: 'mrkdwn', text: entry.status },
    ]);
    blocks.push({ type: 'section', fields });
  }
  return blocks;
}

function summaryLine(leaveEntries, remoteEntries, birthdayLines, anniversaryLines, newHireLines) {
  const parts = [formatDateHuman(today)];
  if (leaveEntries.length > 0) parts.push(`*${leaveEntries.length}* away`);
  if (remoteEntries.length > 0) parts.push(`*${remoteEntries.length}* remote`);
  if (birthdayLines.length > 0) parts.push(`*${birthdayLines.length}* birthday${birthdayLines.length > 1 ? 's' : ''}`);
  if (anniversaryLines.length > 0) parts.push(`*${anniversaryLines.length}* anniversar${anniversaryLines.length > 1 ? 'ies' : 'y'}`);
  if (newHireLines.length > 0) parts.push(`*${newHireLines.length}* new joiner${newHireLines.length > 1 ? 's' : ''}`);
  return parts.join('  ·  ');
}

function trimToBlockLimit(blocks) {
  if (blocks.length <= MAX_BLOCKS) return blocks;
  return [...blocks.slice(0, MAX_BLOCKS - 1), context('_Too many entries to show - see Factorial for the full list._')];
}

function buildSlackBlocks(leaveEntries, remoteEntries, birthdayLines, anniversaryLines, newHireLines) {
  const blocks = [
    header('📅 Daily digest'),
    context(summaryLine(leaveEntries, remoteEntries, birthdayLines, anniversaryLines, newHireLines)),
  ];

  const hasAnything = leaveEntries.length > 0 || remoteEntries.length > 0 || birthdayLines.length > 0
    || anniversaryLines.length > 0 || newHireLines.length > 0;

  if (!hasAnything) {
    blocks.push(section('_Nothing to report today. Have a great day!_ 🙌'));
    return blocks;
  }

  if (leaveEntries.length > 0) {
    blocks.push(divider());
    for (const [type, entries] of groupEntriesByType(leaveEntries)) {
      blocks.push(context(`${leaveTypeEmoji(type)}  *${type}* · ${entries.length}`));
      blocks.push(...entryRows(entries));
    }
  }

  if (remoteEntries.length > 0) {
    blocks.push(divider());
    blocks.push(context('🏠  *Working remotely* · ' + remoteEntries.length));
    blocks.push(section(remoteEntries
      .map((e) => (e.team ? `${e.name} _(${e.team})_` : e.name))
      .join(' · ')));
  }

  const celebrations = [
    ['🎂  *Birthdays*', birthdayLines],
    ['🎊  *Work anniversaries*', anniversaryLines],
    ['🆕  *New joiners*', newHireLines],
  ].filter(([, lines]) => lines.length > 0);

  if (celebrations.length > 0) {
    blocks.push(divider());
    for (const [title, lines] of celebrations) {
      blocks.push(context(title));
      blocks.push(section(lines.join('\n')));
    }
  }

  return trimToBlockLimit(blocks);
}

async function postToSlack(blocks) {
  const res = await fetch(SLACK_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ blocks }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Slack webhook error ${res.status}: ${body}`);
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`[factorial-slack] Running for ${todayISO}`);

  const [employees, teamMap, leaves, holidays] = await Promise.all([
    fetchEmployees(),
    fetchTeams(),
    fetchTodayLeaves(),
    fetchCompanyHolidays(),
  ]);

  for (const [locationId, dates] of holidays) HOLIDAYS_BY_LOCATION.set(locationId, dates);

  const isRemote = (l) => REMOTE_WORK_TYPES.includes((l.leave_type_name ?? '').toLowerCase());
  const remoteLeaves = leaves.filter(isRemote);
  const absenceLeaves = leaves.filter((l) => !isRemote(l));

  console.log(`  Employees: ${employees.length}, Teams: ${Object.keys(teamMap).length}, Leaves today: ${leaves.length} (${remoteLeaves.length} remote, ${absenceLeaves.length} absent), Holiday calendars: ${HOLIDAYS_BY_LOCATION.size}`);
  const leaveEntries = buildLeaveEntries(absenceLeaves, employees, teamMap);
  const remoteEntries = buildLeaveEntries(remoteLeaves, employees, teamMap);
  const birthdayLines = findBirthdays(employees, teamMap);
  const anniversaryLines = findAnniversaries(employees, teamMap);
  const newHireLines = findNewHires(employees, teamMap);

  console.log(`  Birthdays: ${birthdayLines.length}, Anniversaries: ${anniversaryLines.length}, New hires: ${newHireLines.length}`);

  const blocks = buildSlackBlocks(leaveEntries, remoteEntries, birthdayLines, anniversaryLines, newHireLines);

  if (DRY_RUN) {
    console.log(JSON.stringify({ blocks }, null, 2));
    console.log(`  Dry run - nothing sent to Slack (${blocks.length} blocks).`);
    return;
  }

  await postToSlack(blocks);
  console.log('  Message sent to Slack successfully.');
}

// Only run when executed directly, so tests can import this file
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[factorial-slack] Fatal error:', err.message);
    process.exit(1);
  });
}
