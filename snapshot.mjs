const issuePathPattern = /^\/docs\/issues\/projects\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/issues$/i;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const buildingPattern = /^[A-Z][A-Z0-9-]{1,15}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const shared = 'Shared / verify';
const other = 'Other / untagged';

export function parseBuildingCodes(value) {
  const codes = [...new Set(String(value ?? '').toUpperCase().split(/[,\s]+/).filter(Boolean))];
  if (codes.some(code => !buildingPattern.test(code))) {
    throw new Error('Use building codes separated by commas or spaces.');
  }
  return codes;
}

function issueLink(value) {
  try {
    const url = new URL(value);
    const id = url.searchParams.get('issueId');
    if (url.origin !== 'https://acc.autodesk.com' || url.username || url.password ||
        !issuePathPattern.test(url.pathname) || !uuidPattern.test(id || '')) return null;
    const projectUrl = url.origin + url.pathname.toLowerCase();
    return { id: id.toLowerCase(), projectUrl, url: projectUrl + '?issueId=' + id.toLowerCase() };
  } catch {
    return null;
  }
}

function issueDate(value) {
  if (value === '' || value == null) return '';
  if (typeof value !== 'string' || !datePattern.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error('The saved dashboard contains an invalid issue date.');
  }
  return value;
}

export function parseSavedDashboard(html, fileName) {
  // Read the embedded JSON without inserting imported HTML into the document.
  const match = html.match(/<script id="issue-data" type="application\/json">\s*([\s\S]*?)<\/script>/);
  if (!match) throw new Error('This file has no saved Forma issue data.');

  let saved;
  try {
    saved = JSON.parse(match[1]);
  } catch {
    throw new Error('The saved Forma issue data could not be read.');
  }
  if (!Array.isArray(saved?.issues) || typeof saved.exportedAt !== 'string' ||
      !Number.isFinite(Date.parse(saved.exportedAt)) || !issueDate(saved.snapshotDate)) {
    throw new Error('This file does not contain a valid Forma snapshot.');
  }

  const legacyCodes = html.match(/\bconst buildings = \[([^\]\n]*)\]/)?.[1].match(/'([A-Z0-9-]+)'/g)
    ?.map(code => code.slice(1, -1)) ?? [];
  const trackedBuildings = parseBuildingCodes(
    Array.isArray(saved.trackedBuildings) ? saved.trackedBuildings.join(',') : legacyCodes.join(','),
  );
  const numberSet = new Set();
  const idSet = new Set();
  let projectUrl = '';
  const issues = saved.issues.map(item => {
    const link = issueLink(item?.url);
    if (!link || !Number.isSafeInteger(item.number) || item.number <= 0 ||
        numberSet.has(item.number) || idSet.has(link.id) || (projectUrl && link.projectUrl !== projectUrl)) {
      throw new Error('The saved dashboard contains invalid, duplicate, or mixed-project issue links.');
    }
    numberSet.add(item.number);
    idSet.add(link.id);
    projectUrl = link.projectUrl;
    const text = field => typeof item[field] === 'string' ? item[field] : '';
    const codes = Array.isArray(item.codes) ? item.codes.filter(code => typeof code === 'string' && buildingPattern.test(code)) : [];
    const group = text('group');
    return {
      number: item.number,
      title: text('title') || '#' + item.number,
      status: text('status') || 'Unknown',
      group: group === shared || group === other || buildingPattern.test(group) ? group : other,
      codes,
      due: issueDate(item.due),
      updated: issueDate(item.updated),
      closed: issueDate(item.closed),
      location: text('location'),
      placement: text('placement'),
      description: text('description'),
      category: text('category'),
      type: text('type'),
      url: link.url,
    };
  });

  const identity = html.match(/<strong>([^<]{1,120})<\/strong><small>([^<]{1,80}) · Autodesk Forma<\/small>/);
  return {
    project: typeof saved.project === 'string' ? saved.project : identity?.[1] || 'Forma Issues',
    assignee: typeof saved.assignee === 'string' ? saved.assignee : identity?.[2] || '',
    exportedAt: saved.exportedAt,
    snapshotDate: saved.snapshotDate,
    workbook: typeof saved.workbook === 'string' ? saved.workbook : fileName,
    projectUrl,
    trackedBuildings,
    issues,
  };
}
