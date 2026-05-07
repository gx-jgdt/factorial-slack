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

// ─── Config ──────────────────────────────────────────────────────────────────

const API_VERSION = '2026-04-01';
const API_BASE = `https://api.factorialhr.com/api/${API_VERSION}/resources`;
const API_KEY = process.env.FACTORIAL_API_KEY;
const SLACK_WEBHOOK = process.env.SLACK_WEBHOOK_URL;

// Leave type names treated as remote work (shown in a separate section, case-insensitive)
const REMOTE_WORK_TYPES = ['teletrabajo', 'remote work', 'trabajo remoto'];

if (!API_KEY) throw new Error('Missing env var: FACTORIAL_API_KEY');
if (!SLACK_WEBHOOK) throw new Error('Missing env var: SLACK_WEBHOOK_URL');

// ─── Date helpers ─────────────────────────────────────────────────────────────

const DAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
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

function getTeamName(employee, teamMap) {
  const teamId = employee.team_ids?.[0];
  if (!teamId) return null;
  return teamMap[String(teamId)] ?? null;
}

function formatName(employee, teamMap) {
  const full = `${employee.first_name} ${employee.last_name}`;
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

function daysUntil(isoDate) {
  // Number of calendar days from today (UTC) to isoDate (inclusive end means 0 = last day today)
  const target = Date.UTC(
    parseInt(isoDate.slice(0, 4), 10),
    parseInt(isoDate.slice(5, 7), 10) - 1,
    parseInt(isoDate.slice(8, 10), 10),
  );
  const base = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((target - base) / 86_400_000);
}

function leaveCountdown(daysLeft) {
  if (daysLeft === 0) return 'last day today';
  if (daysLeft === 1) return 'back tomorrow';
  return `back in ${daysLeft} days`;
}

function buildLeaveLines(leaves, employees, teamMap) {
  const employeeById = Object.fromEntries(employees.map((e) => [String(e.id), e]));

  return leaves.map((leave) => {
    const employee = employeeById[String(leave.employee_id)];
    const name = employee
      ? formatName(employee, teamMap)
      : (leave.employee_full_name ?? `Employee #${leave.employee_id}`);

    const leaveType = leave.leave_type_name ?? 'Absence';
    const startDate = leave.start_on ?? leave.start_date;
    const endDate = leave.finish_on ?? leave.end_date;

    // Date range
    let rangeStr = '';
    if (startDate && endDate) {
      if (startDate === endDate) {
        rangeStr = ` · ${formatDateShort(startDate)}`;
      } else {
        rangeStr = ` · ${formatDateShort(startDate)} – ${formatDateShort(endDate)}`;
      }
    }

    // Countdown
    let countdownStr = '';
    if (endDate) {
      const daysLeft = daysUntil(endDate);
      if (startDate === endDate) {
        // Single-day absence
        countdownStr = ' · today only';
      } else {
        countdownStr = ` · ${leaveCountdown(daysLeft)}`;
      }
    }

    return `• ${name} - ${leaveType}${rangeStr}${countdownStr}`;
  });
}

// ─── Slack message ────────────────────────────────────────────────────────────

function section(text) {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

function divider() {
  return { type: 'divider' };
}

function buildSlackBlocks(leaveLines, remoteLines, birthdayLines, anniversaryLines, newHireLines) {
  const blocks = [
    section(`📅 *Daily digest - ${formatDateHuman(today)}*`),
  ];

  const hasAnything = leaveLines.length > 0 || remoteLines.length > 0 || birthdayLines.length > 0 || anniversaryLines.length > 0 || newHireLines.length > 0;

  if (!hasAnything) {
    blocks.push(divider());
    blocks.push(section('_Nothing to report today. Have a great day!_ 🙌'));
    return blocks;
  }

  if (leaveLines.length > 0) {
    blocks.push(divider());
    blocks.push(section('🏖️ *Absences today:*'));
    blocks.push(section(leaveLines.join('\n')));
  }

  if (remoteLines.length > 0) {
    blocks.push(divider());
    blocks.push(section('🏠 *Working remotely today:*'));
    blocks.push(section(remoteLines.join('\n')));
  }

  if (birthdayLines.length > 0) {
    blocks.push(divider());
    blocks.push(section('🎂 *Birthdays today:*'));
    blocks.push(section(birthdayLines.join('\n')));
  }

  if (anniversaryLines.length > 0) {
    blocks.push(divider());
    blocks.push(section('🎊 *Work anniversaries today:*'));
    blocks.push(section(anniversaryLines.join('\n')));
  }

  if (newHireLines.length > 0) {
    blocks.push(divider());
    blocks.push(section('🆕 *New joiners today:*'));
    blocks.push(section(newHireLines.join('\n')));
  }

  return blocks;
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

  const [employees, teamMap, leaves] = await Promise.all([
    fetchEmployees(),
    fetchTeams(),
    fetchTodayLeaves(),
  ]);

  const isRemote = (l) => REMOTE_WORK_TYPES.includes((l.leave_type_name ?? '').toLowerCase());
  const remoteLeaves = leaves.filter(isRemote);
  const absenceLeaves = leaves.filter((l) => !isRemote(l));

  console.log(`  Employees: ${employees.length}, Teams: ${Object.keys(teamMap).length}, Leaves today: ${leaves.length} (${remoteLeaves.length} remote, ${absenceLeaves.length} absent)`);
  const leaveLines = buildLeaveLines(absenceLeaves, employees, teamMap);
  const remoteLines = buildLeaveLines(remoteLeaves, employees, teamMap);
  const birthdayLines = findBirthdays(employees, teamMap);
  const anniversaryLines = findAnniversaries(employees, teamMap);
  const newHireLines = findNewHires(employees, teamMap);

  console.log(`  Birthdays: ${birthdayLines.length}, Anniversaries: ${anniversaryLines.length}, New hires: ${newHireLines.length}`);

  const blocks = buildSlackBlocks(leaveLines, remoteLines, birthdayLines, anniversaryLines, newHireLines);
  await postToSlack(blocks);

  console.log('  Message sent to Slack successfully.');
}

main().catch((err) => {
  console.error('[factorial-slack] Fatal error:', err.message);
  process.exit(1);
});
