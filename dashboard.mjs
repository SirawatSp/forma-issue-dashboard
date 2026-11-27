import { parseFormaWorkbook } from './forma-import.mjs';
import { parseBuildingCodes, parseSavedDashboard } from './snapshot.mjs';
import { latestSnapshot } from './latest-snapshot.mjs';
import { unlockSnapshot } from './sealed-snapshot.mjs';

let snapshot = null;
let buildings = [];
let statuses = [];
let soonEnd = '';
let issueByNumber = new Map();
let searchText = new Map();
const shared = 'Shared / verify';
const other = 'Other / untagged';
const statusColors = {
  Open: '#c96932', Pending: '#367b91', 'In review': '#8261a5', Closed: '#428263',
  Draft: '#7a8578', 'In progress': '#4973ac', Completed: '#6d8c5d',
  'Not approved': '#ac5053', 'In dispute': '#986943',
};
const pageSize = 25;
const state = { scope: 'tracked', building: '', status: '', deadline: '', search: '', page: 0, sort: 'number', direction: -1 };
const followUpPrefix = 'forma-issue-dashboard:follow-up:v1:';
const buildingPreference = 'forma-issue-dashboard:tracked-buildings';
let editingIssue = null;
const byId = id => document.getElementById(id);
const num = new Intl.NumberFormat('en-US');
const dateFormat = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const dateLabel = date => date ? dateFormat.format(new Date(date + 'T00:00:00Z')) : '—';
const statusColor = status => Object.hasOwn(statusColors, status) ? statusColors[status] : '#777b74';
const isActive = issue => issue.status !== 'Closed';
const isOverdue = issue => isActive(issue) && !!issue.due && issue.due < snapshot.snapshotDate;
const isSoon = issue => isActive(issue) && !!issue.due && issue.due >= snapshot.snapshotDate && issue.due <= soonEnd;
const isUndated = issue => isActive(issue) && !issue.due;
const dateChecks = { overdue: isOverdue, soon: isSoon, undated: isUndated };
function element(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

function button(className, label, handler, pressed) {
  const control = element('button', className, label);
  control.type = 'button';
  if (pressed !== undefined) control.setAttribute('aria-pressed', String(pressed));
  control.addEventListener('click', handler);
  return control;
}

function option(value, label) {
  const choice = element('option', '', label);
  choice.value = value;
  return choice;
}

function visibleIssues(skip = '') {
  const query = state.search.toLowerCase().trim().replace(/^#(?=\d)/, '');
  const words = query ? query.split(/\s+/) : [];
  return snapshot.issues.filter(issue => {
    if (state.scope === 'tracked' && issue.group === other) return false;
    if (skip !== 'building' && state.building && issue.group !== state.building && !issue.codes.includes(state.building)) return false;
    if (skip !== 'status' && state.status === 'active' && !isActive(issue)) return false;
    if (skip !== 'status' && state.status && state.status !== 'active' && issue.status !== state.status) return false;
    if (skip !== 'deadline' && state.deadline && !dateChecks[state.deadline](issue)) return false;
    return words.every(word => /^\d+$/.test(query) ? String(issue.number).startsWith(query) : searchText.get(issue.number).includes(word));
  });
}

function countStatuses(rows) {
  const counts = new Map(statuses.map(status => [status, 0]));
  for (const issue of rows) counts.set(issue.status, counts.get(issue.status) + 1);
  return counts;
}

function setFilter(key, value) {
  state[key] = state[key] === value && key !== 'search' ? '' : value;
  state.page = 0;
  render();
}

function applyFilters(values) {
  Object.assign(state, values, { page: 0 });
  render();
}

function renderMetrics(rows) {
  const active = rows.filter(isActive).length;
  const closed = rows.length - active;
  const tracked = [
    ['Total issues', rows.length, 'In the current view', '', () => applyFilters({ status: '', deadline: '' }), !state.status && !state.deadline],
    ['Active', active, 'Includes pending and in review', '', () => applyFilters({ status: state.status === 'active' ? '' : 'active', deadline: '' }), state.status === 'active'],
    ['Overdue', rows.filter(isOverdue).length, 'Active and past due', 'overdue', () => applyFilters({ deadline: state.deadline === 'overdue' ? '' : 'overdue', status: '' }), state.deadline === 'overdue'],
    ['Closed', closed, rows.length ? Math.round(closed / rows.length * 100) + '% of this view' : 'No issues in this view', 'closed', () => applyFilters({ status: state.status === 'Closed' ? '' : 'Closed', deadline: '' }), state.status === 'Closed'],
  ];
  byId('metrics').replaceChildren(...tracked.map(([label, value, note, theme, handler, pressed]) => {
    const control = button('metric ' + theme, undefined, handler, pressed);
    control.dataset.retainFocus = 'metric-' + label;
    control.append(element('span', 'metric-label', label), element('span', 'metric-number', num.format(value)),
      element('span', 'metric-note', note));
    return control;
  }));
}

function buildingGroups() {
  return [...buildings, shared, ...(state.scope === 'all' ? [other] : [])];
}

function renderBuildings(rows) {
  const groups = buildingGroups();
  const grouped = new Map(groups.map(group => [group, []]));
  for (const issue of rows) grouped.get(issue.group)?.push(issue);
  const max = Math.max(1, ...Array.from(grouped.values(), list => list.length));
  byId('building-bars').replaceChildren(...groups.map(group => {
    const records = grouped.get(group);
    const counts = countStatuses(records);
    const control = button('building-line' + (buildings.includes(group) ? '' : ' group'), undefined,
      () => setFilter('building', group), state.building === group);
    control.dataset.retainFocus = 'building-' + group;
    const track = element('span', 'bar-track');
    track.setAttribute('aria-hidden', 'true');
    const description = [group, ...Array.from(counts, ([status, count]) => count ? count + ' ' + status : '').filter(Boolean)].join(' · ');
    control.title = description;
    control.setAttribute('aria-label', group + ', ' + records.length + ' issues');
    for (const [status, count] of counts) {
      if (!count) continue;
      const part = element('span', 'bar-part');
      part.style.flexBasis = count / max * 100 + '%';
      part.style.setProperty('--swatch', statusColor(status));
      track.append(part);
    }
    control.append(element('span', 'building-name', group), track, element('span', 'building-count', num.format(records.length)));
    return control;
  }));
}

function renderStatuses(rows) {
  const counts = countStatuses(rows);
  const segments = [];
  let start = 0;
  const selected = [];
  for (const [status, count] of counts) {
    if (count) {
      const end = start + count / rows.length * 100;
      segments.push(statusColor(status) + ' ' + start + '% ' + end + '%');
      start = end;
    }
    const entry = button('legend-button', undefined, () => setFilter('status', status), state.status === status);
    entry.dataset.retainFocus = 'status-' + status;
    const dot = element('span', 'status-dot');
    dot.style.setProperty('--swatch', statusColor(status));
    dot.setAttribute('aria-hidden', 'true');
    entry.append(dot, element('span', '', status), element('b', '', num.format(count)));
    selected.push(entry);
  }
  byId('status-ring').style.background = segments.length ? 'conic-gradient(' + segments.join(',') + ')' : '';
  byId('closure-rate').textContent = rows.length ? Math.round((counts.get('Closed') ?? 0) / rows.length * 100) + '%' : '—';
  byId('status-legend').replaceChildren(...selected);
}

function renderDeadlines(rows) {
  const entries = [['soon', 'Due today or next 7 days'], ['undated', 'Active with no due date']];
  byId('date-actions').replaceChildren(...entries.map(([value, label]) => {
    const entry = button('date-action', undefined, () => applyFilters({ deadline: state.deadline === value ? '' : value, status: '' }), state.deadline === value);
    entry.dataset.retainFocus = 'due-' + value;
    entry.append(element('span', '', label), element('b', '', num.format(rows.filter(dateChecks[value]).length)));
    return entry;
  }));
}

function statusPill(status) {
  const pill = element('span', 'status-pill');
  const dot = element('span', 'status-dot');
  dot.style.setProperty('--swatch', statusColor(status));
  dot.setAttribute('aria-hidden', 'true');
  pill.append(dot, document.createTextNode(status));
  return pill;
}

function followUpKey(issue) {
  const issueId = new URL(issue.url).searchParams.get('issueId');
  return followUpPrefix + issueId;
}

function readFollowUp(issue) {
  try {
    const saved = JSON.parse(localStorage.getItem(followUpKey(issue)));
    return {
      status: typeof saved?.status === 'string' ? saved.status : '',
      solution: typeof saved?.solution === 'string' ? saved.solution : '',
    };
  } catch {
    return { status: '', solution: '' };
  }
}

function showFollowUpFeedback(message, error = false) {
  const feedback = byId('follow-up-feedback');
  feedback.dataset.error = String(error);
  feedback.textContent = message;
}

// Follow-up transfer
const followUpTransferFormat = 'forma-issue-follow-ups';
const followUpTransferVersion = 1;
const transferUuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function showNoteTransferFeedback(message, error = false) {
  const feedback = byId('note-transfer-feedback');
  feedback.dataset.error = String(error);
  feedback.textContent = message;
}

function noteCount(count, singular = 'note') {
  return num.format(count) + ' ' + singular + (count === 1 ? '' : 's');
}

function followUpTransferKeys() {
  return new Map(snapshot.issues.map(issue => [
    new URL(issue.url).searchParams.get('issueId').toLowerCase(), followUpKey(issue),
  ]));
}

function exportFollowUpNotes() {
  const notes = [];
  try {
    for (const [issueId, key] of followUpTransferKeys()) {
      const note = JSON.parse(localStorage.getItem(key));
      if (note && typeof note.status === 'string' && typeof note.solution === 'string' &&
          (note.status.trim() || note.solution.trim())) {
        notes.push({ issueId, status: note.status, solution: note.solution });
      }
    }
  } catch {
    showNoteTransferFeedback('Could not read the notes saved in this browser.', true);
    return;
  }
  if (!notes.length) {
    showNoteTransferFeedback('There are no saved notes for the issues in this snapshot.');
    return;
  }
  const transfer = { format: followUpTransferFormat, version: followUpTransferVersion, notes };
  let url;
  let download;
  try {
    url = URL.createObjectURL(new Blob([JSON.stringify(transfer)], { type: 'application/json' }));
    download = document.createElement('a');
    download.href = url;
    download.download = 'forma-follow-up-notes.json';
    document.body.append(download);
    download.click();
    showNoteTransferFeedback('Download started for ' + noteCount(notes.length, 'saved follow-up note') + '.');
  } catch {
    showNoteTransferFeedback('This browser could not download the follow-up notes.', true);
  } finally {
    download?.remove();
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function parseFollowUpTransfer(text) {
  const transfer = JSON.parse(text);
  if (transfer?.format !== followUpTransferFormat || transfer.version !== followUpTransferVersion ||
      !Array.isArray(transfer.notes)) throw new Error('Invalid note format');
  const identifiers = new Set();
  return transfer.notes.map(note => {
    if (typeof note?.issueId !== 'string' || !transferUuidPattern.test(note.issueId) ||
        typeof note.status !== 'string' || typeof note.solution !== 'string' ||
        !(note.status.trim() || note.solution.trim())) throw new Error('Invalid note record');
    const issueId = note.issueId.toLowerCase();
    if (identifiers.has(issueId)) throw new Error('Duplicate issue ID');
    identifiers.add(issueId);
    return { issueId, status: note.status, solution: note.solution };
  });
}

function mergeFollowUpNotes(notes) {
  const keys = followUpTransferKeys();
  const result = { imported: 0, unchanged: 0, kept: 0, unmatched: 0, incomplete: false };
  try {
    for (const note of notes) {
      const key = keys.get(note.issueId);
      if (!key) {
        result.unmatched++;
        continue;
      }
      const existing = localStorage.getItem(key);
      if (existing === null) {
        localStorage.setItem(key, JSON.stringify({ status: note.status, solution: note.solution }));
        result.imported++;
        continue;
      }
      let prior = null;
      try { prior = JSON.parse(existing); } catch { /* Preserve unreadable local data. */ }
      if (prior?.status === note.status && prior.solution === note.solution) result.unchanged++;
      else result.kept++;
    }
  } catch {
    result.incomplete = true;
  }
  return result;
}

async function importFollowUpNotes(event) {
  const input = event.currentTarget;
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const button = byId('import-notes');
  button.disabled = true;
  try {
    let notes;
    try {
      notes = parseFollowUpTransfer(await file.text());
    } catch {
      showNoteTransferFeedback('Choose a valid follow-up notes JSON file exported by a Forma dashboard.', true);
      return;
    }
    const result = mergeFollowUpNotes(notes);
    if (result.imported) renderTable(visibleIssues());
    const summary = ['Imported ' + noteCount(result.imported) + '.'];
    if (result.unchanged) summary.push(num.format(result.unchanged) + ' already matched.');
    if (result.kept) summary.push('Kept ' + noteCount(result.kept, 'existing note') + '.');
    if (result.unmatched) summary.push('Skipped ' + num.format(result.unmatched) + ' outside this snapshot.');
    if (result.incomplete) summary.push('Browser storage stopped the import before it finished.');
    showNoteTransferFeedback(summary.join(' '), result.incomplete);
  } finally {
    button.disabled = false;
  }
}

function initializeFollowUpTransfer() {
  byId('export-notes').addEventListener('click', exportFollowUpNotes);
  byId('import-notes').addEventListener('click', () => byId('note-transfer-file').click());
  byId('note-transfer-file').addEventListener('change', importFollowUpNotes);
}
// End follow-up transfer

function updateFollowUpCell(cell, followUp) {
  const status = cell.querySelector('.follow-up-status');
  const preview = cell.querySelector('.follow-up-preview');
  const edit = cell.querySelector('.follow-up-edit');
  status.textContent = followUp.status;
  status.hidden = !followUp.status;
  preview.textContent = followUp.solution;
  preview.hidden = !followUp.solution;
  edit.textContent = followUp.status || followUp.solution ? 'Edit follow-up' : 'Add follow-up';
  edit.setAttribute('aria-label', edit.textContent + ' for issue #' + cell.dataset.followUpIssue);
}

function saveFollowUp(event) {
  event.preventDefault();
  const followUp = {
    status: byId('follow-up-status').value.trim(),
    solution: byId('follow-up-solution').value.trim(),
  };
  const hasContent = followUp.status || followUp.solution;
  const key = followUpKey(editingIssue);
  try {
    if (hasContent) localStorage.setItem(key, JSON.stringify(followUp));
    else localStorage.removeItem(key);
  } catch {
    showFollowUpFeedback('This browser could not save the follow-up. Your text is still here.', true);
    return;
  }
  const cell = byId('issue-rows').querySelector('[data-follow-up-issue="' + editingIssue.number + '"]');
  if (cell) updateFollowUpCell(cell, followUp);
  showFollowUpFeedback(hasContent ? 'Saved in this browser.' : 'Follow-up cleared.');
}

function openIssue(number, focusFollowUp = false) {
  const issue = issueByNumber.get(number);
  editingIssue = issue;
  const followUp = readFollowUp(issue);
  byId('follow-up-status').value = followUp.status;
  byId('follow-up-solution').value = followUp.solution;
  showFollowUpFeedback('');
  byId('detail-number').textContent = '#' + issue.number;
  byId('detail-title').textContent = issue.title;
  byId('detail-description').textContent = issue.description || 'No description in Forma.';
  byId('detail-link').href = issue.url;
  const fields = [
    ['Forma status', statusPill(issue.status)], ['Assigned to', snapshot.assignee || '—'],
    ['Building', issue.codes.length ? issue.codes.join(', ') : issue.group],
    ['Due date', issue.due ? dateLabel(issue.due) + (isOverdue(issue) ? ' · Overdue' : '') : 'No due date'],
    ['Location', issue.location || '—'], ['Issue type', [issue.category, issue.type].filter(Boolean).join(' · ') || '—'],
    ['Linked drawing/model', issue.placement || '—'], ['Updated', dateLabel(issue.updated)],
  ];
  if (issue.closed) fields.push(['Closed on', dateLabel(issue.closed)]);
  byId('detail-grid').replaceChildren(...fields.map(([label, value]) => {
    const wrap = element('div');
    const detail = element('dd');
    detail.append(value);
    wrap.append(element('dt', '', label), detail);
    return wrap;
  }));
  byId('issue-detail').showModal();
  if (focusFollowUp) byId('follow-up-status').focus();
}

function issueRow(issue) {
  const tr = element('tr');
  const id = element('td');
  id.append(button('issue-number', '#' + issue.number, () => openIssue(issue.number)));
  const title = element('td');
  title.append(button('issue-title', issue.title, () => openIssue(issue.number)));
  if (issue.placement) title.append(element('span', 'row-sub', issue.placement));
  const building = element('td', '', issue.group);
  if (issue.group === shared && issue.codes.length) building.append(element('span', 'row-sub', issue.codes.join(' · ')));
  const status = element('td');
  status.append(statusPill(issue.status));
  const followUp = element('td', 'follow-up-cell');
  followUp.dataset.followUpIssue = issue.number;
  followUp.append(
    element('span', 'follow-up-status'),
    element('p', 'follow-up-preview'),
    button('follow-up-edit', '', () => openIssue(issue.number, true)),
  );
  updateFollowUpCell(followUp, readFollowUp(issue));
  const due = element('td', 'row-date' + (isOverdue(issue) ? ' past-due' : ''), dateLabel(issue.due));
  if (isOverdue(issue)) due.append(element('span', 'row-sub', 'Overdue'));
  tr.append(id, title, building, status, followUp, due, element('td', 'row-date', dateLabel(issue.updated)));
  return tr;
}

function renderTable(rows) {
  const field = state.sort;
  const sorted = [...rows].sort((left, right) => {
    const a = left[field];
    const b = right[field];
    if (!!a !== !!b) return a ? -1 : 1;
    const comparison = field === 'number' ? a - b : String(a).localeCompare(String(b));
    return state.direction * comparison || right.number - left.number;
  });
  const start = state.page * pageSize;
  const end = Math.min(sorted.length, start + pageSize);
  if (sorted.length) {
    byId('issue-rows').replaceChildren(...sorted.slice(start, end).map(issueRow));
  } else {
    const row = element('tr');
    const cell = element('td', 'empty', 'No issues match these filters.');
    cell.colSpan = 7;
    row.append(cell);
    byId('issue-rows').replaceChildren(row);
  }
  byId('issue-count').textContent = num.format(rows.length) + (rows.length === 1 ? ' issue' : ' issues');
  byId('page-label').textContent = sorted.length ? num.format(start + 1) + '–' + num.format(end) + ' of ' + num.format(rows.length) : '0 issues';
  byId('previous').disabled = start === 0;
  byId('next').disabled = end >= sorted.length;
  document.querySelectorAll('[data-sort]').forEach(control => {
    const label = control.dataset.label;
    if (control.dataset.sort === field) {
      control.parentElement.setAttribute('aria-sort', state.direction === 1 ? 'ascending' : 'descending');
      control.textContent = label + (state.direction === 1 ? ' ↑' : ' ↓');
    } else {
      control.parentElement.removeAttribute('aria-sort');
      control.textContent = label;
    }
  });
}

function render() {
  const focusKey = document.activeElement?.dataset.retainFocus;
  const rows = visibleIssues();
  const scopeCount = state.scope === 'all' ? snapshot.issues.length : snapshot.issues.filter(issue => issue.group !== other).length;
  byId('hero-scope').textContent = state.scope === 'all'
    ? (snapshot.assignee ? 'All issues assigned directly to ' + snapshot.assignee : 'All assigned issues')
    : (snapshot.assignee ? snapshot.assignee + ' issues' : 'Issues') + ' across ' + snapshot.trackedBuildings.length + ' tracked buildings';
  byId('scope-count').textContent = num.format(scopeCount) + ' in scope' + (scopeCount !== rows.length ? ' · ' + num.format(rows.length) + ' shown' : '');
  renderMetrics(rows);
  renderBuildings(visibleIssues('building'));
  renderStatuses(visibleIssues('status'));
  renderDeadlines(visibleIssues('deadline'));
  renderTable(rows);
  byId('building-filter').value = state.building;
  byId('status-filter').value = state.status;
  byId('date-filter').value = state.deadline;
  byId('reset').disabled = ![state.building, state.status, state.deadline, state.search].some(Boolean);
  document.querySelectorAll('[data-scope]').forEach(control => control.setAttribute('aria-pressed', String(control.dataset.scope === state.scope)));
  if (focusKey) {
    const replacement = [...document.querySelectorAll('[data-retain-focus]')].find(control => control.dataset.retainFocus === focusKey);
    replacement?.focus({ preventScroll: true });
  }
}

function populateBuildings() {
  byId('building-filter').replaceChildren(option('', 'All buildings'), ...buildingGroups().map(group => option(group, group)));
}

function showSnapshotTime(exportedAt, label) {
  byId('snapshot-label').textContent = label;
  byId('snapshot').dateTime = exportedAt;
  byId('snapshot').textContent = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok',
  }).format(new Date(exportedAt)) + ' ICT';
  byId('snapshot-box').hidden = false;
}

function openSnapshot(next) {
  snapshot = next;
  buildings = next.trackedBuildings.length ? next.trackedBuildings
    : [...new Set(next.issues.map(issue => issue.group))].filter(group => group !== shared && group !== other).sort();
  statuses = [...new Set(['Open', 'Pending', 'In review', 'Closed', ...next.issues.map(issue => issue.status)])];
  soonEnd = new Date(Date.parse(next.snapshotDate) + 7 * 86400000).toISOString().slice(0, 10);
  issueByNumber = new Map(next.issues.map(issue => [issue.number, issue]));
  searchText = new Map(next.issues.map(issue => [
    issue.number, [issue.number, issue.title, issue.description, issue.location, issue.placement, ...issue.codes].join(' ').toLowerCase(),
  ]));

  byId('project-name').textContent = next.project;
  byId('project-assignee').textContent = [next.assignee, 'Autodesk Forma'].filter(Boolean).join(' · ');
  document.title = next.project + ' · Issue Dashboard';
  byId('project-link').hidden = !next.projectUrl;
  if (next.projectUrl) byId('project-link').href = next.projectUrl;
  else byId('project-link').removeAttribute('href');
  showSnapshotTime(next.exportedAt, 'Forma snapshot');
  byId('source-file').textContent = next.workbook;
  byId('search').value = '';
  byId('building-codes').value = next.trackedBuildings.join(', ');
  try {
    localStorage.setItem(buildingPreference, byId('building-codes').value);
  } catch {
    // The current snapshot still works without browser storage.
  }
  document.querySelector('[data-scope="tracked"]').hidden = !next.trackedBuildings.length;
  Object.assign(state, { scope: next.trackedBuildings.length ? 'tracked' : 'all', building: '',
    status: '', deadline: '', search: '', sort: 'number', direction: -1, page: 0 });
  populateBuildings();
  byId('status-filter').replaceChildren(option('', 'All statuses'), option('active', 'All active'),
    ...statuses.map(status => option(status, status)));
  byId('dashboard-content').hidden = false;
  render();
}

function showFileFeedback(id, text, error = false) {
  const feedback = byId(id);
  feedback.textContent = text;
  feedback.dataset.error = String(error);
}

async function openLatestExport(event) {
  event.preventDefault();
  const input = byId('snapshot-key');
  const key = input.files[0];
  if (!key) {
    showFileFeedback('unlock-feedback', 'Choose the private snapshot key.', true);
    return;
  }
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  showFileFeedback('unlock-feedback', 'Unlocking the export…');
  try {
    const next = await unlockSnapshot(latestSnapshot, await key.text());
    openSnapshot(next);
    showFileFeedback('unlock-feedback', num.format(next.issues.length) + ' issues loaded.');
  } catch (error) {
    showFileFeedback('unlock-feedback', error.message || 'This export could not be unlocked.', true);
  } finally {
    input.value = '';
    submit.disabled = false;
  }
}

async function importExport(event) {
  event.preventDefault();
  const file = byId('export-file').files[0];
  if (!file) {
    showFileFeedback('import-feedback', 'Choose a Forma issue export or a dashboard file.', true);
    return;
  }
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  showFileFeedback('import-feedback', 'Reading the export on this device…');
  try {
    let next;
    if (/\.xlsx$/i.test(file.name)) {
      const codes = parseBuildingCodes(byId('building-codes').value);
      next = await parseFormaWorkbook(await file.arrayBuffer(), codes);
      next.workbook = file.name;
    } else if (/\.html?$/i.test(file.name)) {
      next = parseSavedDashboard(await file.text(), file.name);
    } else {
      throw new Error('Choose a Forma Issue Summary .xlsx or a saved .html dashboard.');
    }
    openSnapshot(next);
    showFileFeedback('import-feedback', num.format(next.issues.length) + (next.issues.length === 1 ? ' issue loaded.' : ' issues loaded.'));
  } catch (error) {
    showFileFeedback('import-feedback', error.message || 'This export could not be opened.', true);
  } finally {
    submit.disabled = false;
  }
}

try {
  byId('building-codes').value = localStorage.getItem(buildingPreference) || '';
} catch {
  // The user can enter the building codes without browser storage.
}
showSnapshotTime(latestSnapshot.exportedAt, 'Latest export');
byId('unlock-form').addEventListener('submit', openLatestExport);
byId('file-form').addEventListener('submit', importExport);
byId('filters').addEventListener('submit', event => event.preventDefault());
byId('search').addEventListener('input', event => applyFilters({ search: event.target.value }));
byId('building-filter').addEventListener('change', event => applyFilters({ building: event.target.value }));
byId('status-filter').addEventListener('change', event => applyFilters({ status: event.target.value }));
byId('date-filter').addEventListener('change', event => applyFilters({ deadline: event.target.value }));
byId('reset').addEventListener('click', () => {
  byId('search').value = '';
  applyFilters({ building: '', status: '', deadline: '', search: '' });
});
document.querySelectorAll('[data-scope]').forEach(control => control.addEventListener('click', () => {
  if (state.scope === control.dataset.scope) return;
  state.scope = control.dataset.scope;
  if (state.scope === 'tracked' && state.building === other) state.building = '';
  populateBuildings();
  applyFilters({});
}));
document.querySelectorAll('[data-sort]').forEach(control => {
  control.dataset.label = control.textContent;
  control.addEventListener('click', () => {
    const sort = control.dataset.sort;
    const direction = state.sort === sort ? -state.direction : (sort === 'number' || sort === 'updated' ? -1 : 1);
    applyFilters({ sort, direction });
  });
});
byId('previous').addEventListener('click', () => { state.page--; renderTable(visibleIssues()); });
byId('next').addEventListener('click', () => { state.page++; renderTable(visibleIssues()); });
byId('follow-up-form').addEventListener('submit', saveFollowUp);
byId('follow-up-form').addEventListener('input', () => showFollowUpFeedback(''));

initializeFollowUpTransfer();
