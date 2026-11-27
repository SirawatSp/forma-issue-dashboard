const textDecoder = new TextDecoder();
const maxPartBytes = 64 * 1024 * 1024;
const millisecondsPerDay = 86_400_000;
const requiredColumns = [
  'ID', 'Title', 'Status', 'Assigned to', 'Due date', 'Updated on', 'Closed at',
  'Location', 'Location details', 'Placement', 'Description', 'Category', 'Type',
];
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const issuePath = new RegExp('^/docs/issues/projects/' + uuid + '/issues$', 'i');
const issueIdPattern = new RegExp('^' + uuid + '$', 'i');
const buildingPattern = /^(?:[ABD]\d{3}|ZZ[0-9][A-Z0-9])$/;
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const relationshipNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function zipParts(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const word = offset => view.getUint16(offset, true);
  const long = offset => view.getUint32(offset, true);
  const invalidZip = () => new Error('Choose a valid, unencrypted Forma Issue Summary .xlsx file.');

  let end = bytes.length - 22;
  // The ZIP directory is at the end. Excel may include a comment after it.
  while (end >= Math.max(0, bytes.length - 22 - 65_535)) {
    if (long(end) === 0x06054b50 && end + 22 + word(end + 20) === bytes.length) break;
    end -= 1;
  }
  if (end < Math.max(0, bytes.length - 22 - 65_535)) throw invalidZip();
  const entryCount = word(end + 10);
  const directoryStart = long(end + 16);
  const directoryEnd = directoryStart + long(end + 12);
  if (word(end + 4) || word(end + 6) || word(end + 8) !== entryCount ||
      entryCount === 65_535 || directoryEnd > end) throw invalidZip();

  const entries = new Map();
  let offset = directoryStart;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > directoryEnd || long(offset) !== 0x02014b50) throw invalidZip();
    const nameLength = word(offset + 28);
    const next = offset + 46 + nameLength + word(offset + 30) + word(offset + 32);
    if (next > directoryEnd) throw invalidZip();
    const name = textDecoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (entries.has(name)) throw invalidZip();
    entries.set(name, {
      flags: word(offset + 8),
      method: word(offset + 10),
      compressedSize: long(offset + 20),
      size: long(offset + 24),
      localHeader: long(offset + 42),
    });
    offset = next;
  }

  return {
    has: name => entries.has(name),
    async read(name) {
      const entry = entries.get(name);
      if (!entry) throw new Error('The workbook is missing a required Excel component.');
      if (entry.size > maxPartBytes) throw new Error('A workbook component is too large to open safely in the browser.');
      const header = entry.localHeader;
      if (entry.flags & 1 || header + 30 > directoryStart || long(header) !== 0x04034b50) {
        throw invalidZip();
      }
      const start = header + 30 + word(header + 26) + word(header + 28);
      if (start + entry.compressedSize > directoryStart) throw invalidZip();
      const compressed = bytes.subarray(start, start + entry.compressedSize);
      if (entry.method === 0 && compressed.length === entry.size) return textDecoder.decode(compressed);
      if (entry.method !== 8) throw invalidZip();
      let inflater;
      try {
        inflater = new DecompressionStream('deflate-raw');
      } catch {
        throw new Error('This browser cannot open compressed Excel reports. Try a current version of Edge, Chrome, Firefox, or Safari.');
      }
      const reader = new Blob([compressed]).stream().pipeThrough(inflater).getReader();
      const output = new Uint8Array(entry.size);
      let written = 0;
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        if (written + chunk.value.byteLength > output.length) {
          await reader.cancel();
          throw invalidZip();
        }
        output.set(chunk.value, written);
        written += chunk.value.byteLength;
      }
      if (written !== output.length) throw invalidZip();
      return textDecoder.decode(output);
    },
  };
}

const nodes = (element, name) => Array.from(element.getElementsByTagNameNS('*', name));
const first = (element, name) => element.getElementsByTagNameNS('*', name)[0];
const clean = value => String(value ?? '').trim();
const relationshipId = element => element.getAttributeNS(relationshipNamespace, 'id') ?? element.getAttribute('r:id');

async function readXml(zip, name) {
  const xml = await zip.read(name);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('A workbook component is not valid Excel XML.');
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (first(document, 'parsererror')) throw new Error('A workbook component is not valid Excel XML.');
  return document;
}

function packagePath(owner, target) {
  const base = 'https://workbook.invalid/';
  const resolved = new URL(target, base + owner);
  if (resolved.origin !== new URL(base).origin || resolved.search || resolved.hash || !target) {
    throw new Error('The workbook points to an invalid worksheet or workbook component.');
  }
  return decodeURIComponent(resolved.pathname.slice(1));
}

async function relationships(zip, owner) {
  const slash = owner.lastIndexOf('/') + 1;
  const name = owner.slice(0, slash) + '_rels/' + owner.slice(slash) + '.rels';
  if (!zip.has(name)) return new Map();
  return new Map(nodes(await readXml(zip, name), 'Relationship').map(node => [
    node.getAttribute('Id'),
    { target: node.getAttribute('Target'), type: node.getAttribute('Type'), mode: node.getAttribute('TargetMode') },
  ]));
}

function richText(node) {
  return nodes(node, 't').filter(part => part.parentElement?.localName !== 'rPh')
    .map(part => part.textContent).join('');
}

function readRows(document, sharedStrings) {
  const data = first(document, 'sheetData');
  if (!data) return [];
  return nodes(data, 'row').map(row => {
    const cells = new Map();
    for (const cell of nodes(row, 'c')) {
      const ref = cell.getAttribute('r');
      const column = /^([A-Z]+)\d+$/.exec(ref ?? '')?.[1];
      if (!column) throw new Error('The worksheet has an invalid cell reference.');
      const type = cell.getAttribute('t');
      let value = first(cell, 'v')?.textContent ?? '';
      if (type === 's') {
        if (!/^\d+$/.test(value) || sharedStrings[Number(value)] === undefined) {
          throw new Error('The worksheet has an invalid shared text value.');
        }
        value = sharedStrings[Number(value)];
      } else if (type === 'inlineStr') {
        value = richText(cell);
      } else if ((!type || type === 'n') && value) {
        value = Number(value);
      }
      cells.set(column, { ref, value });
    }
    return cells;
  });
}

function reportTimestamp(value) {
  const parts = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2})(?::(\d{2}))? (AM|PM) UTC([+-]\d{2}:\d{2})$/.exec(value ?? '');
  if (!parts) throw new Error('The report creation time could not be read from the Overview sheet.');
  const [, month, day, year, hour, minute, second = '00', period, zone] = parts;
  const monthIndex = months.indexOf(month) + 1;
  const date = year + '-' + String(monthIndex).padStart(2, '0') + '-' + day.padStart(2, '0');
  const clock = String(Number(hour) % 12 + (period === 'PM' ? 12 : 0)).padStart(2, '0');
  const timestamp = date + 'T' + clock + ':' + minute + ':' + second + zone;
  if (!monthIndex || Number(hour) < 1 || Number(hour) > 12 ||
      !isDate(date) || !Number.isFinite(Date.parse(timestamp))) {
    throw new Error('The report creation time is not valid.');
  }
  return timestamp;
}

function isDate(value) {
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function issueDate(value, date1904) {
  if (!clean(value)) return '';
  if (typeof value === 'number') {
    const days = Math.floor(value);
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30);
    const date = new Date(epoch + days * millisecondsPerDay);
    if (days >= 0 && days <= 2_958_465 && Number.isFinite(date.getTime())) {
      const normalized = date.toISOString().slice(0, 10);
      if (isDate(normalized)) return normalized;
    }
  } else {
    const normalized = clean(value).slice(0, 10);
    if (isDate(normalized)) return normalized;
  }
  throw new Error('An issue date could not be read from the report.');
}

function issueLink(target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    throw new Error('An issue is missing a valid Autodesk Forma link.');
  }
  const ids = url.searchParams.getAll('issueId');
  if (url.protocol !== 'https:' || url.host !== 'acc.autodesk.com' || url.username || url.password ||
      !issuePath.test(url.pathname) || ids.length !== 1 || !issueIdPattern.test(ids[0])) {
    throw new Error('An issue link does not match the Autodesk Forma project link format.');
  }
  const projectUrl = url.origin + url.pathname;
  const id = ids[0].toLowerCase();
  return { id, projectUrl, url: projectUrl + '?issueId=' + id };
}

function buildingCodes(tracked, ...values) {
  const words = values.flatMap(value => clean(value).toUpperCase().match(/[A-Z0-9]+/g) ?? []);
  return new Set(words.filter(word => tracked.has(word) || buildingPattern.test(word)));
}

export async function parseFormaWorkbook(arrayBuffer, trackedBuildings = []) {
  const zip = zipParts(arrayBuffer);
  const tracked = new Set(trackedBuildings.map(code => clean(code).toUpperCase()).filter(Boolean));
  const rootRelationships = await relationships(zip, '');
  const workbookEntry = [...rootRelationships.values()].find(entry => entry.type?.endsWith('/officeDocument'));
  if (!workbookEntry || workbookEntry.mode === 'External') throw new Error('The file does not contain an Excel workbook.');
  const workbookPath = packagePath('', workbookEntry.target);
  const [workbook, workbookLinks] = await Promise.all([readXml(zip, workbookPath), relationships(zip, workbookPath)]);
  const workbookProperties = first(workbook, 'workbookPr');
  const date1904 = /^(?:1|true)$/i.test(workbookProperties?.getAttribute('date1904') ?? '');
  const sheets = new Map(nodes(workbook, 'sheet').map(sheet => {
    const target = workbookLinks.get(relationshipId(sheet));
    const path = target?.mode !== 'External' && target?.target ? packagePath(workbookPath, target.target) : '';
    return [sheet.getAttribute('name'), path];
  }));
  if (!sheets.get('Overview')) throw new Error('Choose a Forma Issue Summary .xlsx export with an Overview sheet.');

  const stringsEntry = [...workbookLinks.values()].find(entry => entry.type?.endsWith('/sharedStrings'));
  const strings = stringsEntry && stringsEntry.mode !== 'External'
    ? nodes(await readXml(zip, packagePath(workbookPath, stringsEntry.target)), 'si').map(richText)
    : [];
  const overview = readRows(await readXml(zip, sheets.get('Overview')), strings)
    .map(row => [...row.values()].map(cell => clean(cell.value)).filter(Boolean))
    .filter(row => row.length);
  const metadata = new Map(overview.filter(row => row.length >= 2));
  const project = overview[0]?.[0];
  const assignee = /^Assigned to \(([^\r\n]+)\)$/.exec(metadata.get('Filtered by') ?? '')?.[1];
  if (!project || !assignee) {
    throw new Error('In Forma, filter only by the direct assignee, then export an Issue Summary in Excel format.');
  }
  const count = metadata.get('Total items') ?? '';
  const expected = Number(count.replaceAll(',', ''));
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(count) || !Number.isSafeInteger(expected)) {
    throw new Error('The total issue count could not be read from the Overview sheet.');
  }
  const exportedAt = reportTimestamp(metadata.get('Created on'));
  const result = {
    exportedAt, snapshotDate: exportedAt.slice(0, 10), workbook: '',
    project, assignee, projectUrl: '', trackedBuildings: [...tracked], issues: [],
  };
  const issuesPath = sheets.get('Issues');
  if (!issuesPath) {
    if (expected === 0) return result;
    throw new Error('The Issues sheet is missing from the workbook.');
  }

  const [document, sheetLinks] = await Promise.all([readXml(zip, issuesPath), relationships(zip, issuesPath)]);
  const rows = readRows(document, strings).filter(row => [...row.values()].some(cell => clean(cell.value)));
  if (!rows.length && expected === 0) return result;
  const header = new Map([...rows.shift() ?? []].map(([column, cell]) => [clean(cell.value), column]));
  if (!requiredColumns.every(name => header.has(name))) {
    throw new Error('The Issues sheet is missing required Forma report columns.');
  }
  const links = new Map(nodes(document, 'hyperlink').map(node => [
    node.getAttribute('ref'), sheetLinks.get(relationshipId(node)),
  ]));
  const seenNumbers = new Set();
  const seenIds = new Set();
  for (const row of rows) {
    const value = key => row.get(header.get(key))?.value;
    const displayId = clean(value('ID'));
    const number = Number(displayId.replace(/^#/, ''));
    const status = clean(value('Status'));
    const rowNumber = row.values().next().value?.ref.replace(/^\D+/, '');
    if (!/^#?\d+$/.test(displayId) || !Number.isSafeInteger(number) || number < 1 ||
        !status || clean(value('Assigned to')) !== assignee || seenNumbers.has(number)) {
      throw new Error('Invalid issue ID, status, or direct assignee in worksheet row ' + rowNumber + '.');
    }
    const relationship = links.get(row.get(header.get('ID'))?.ref);
    const link = issueLink(relationship?.type?.endsWith('/hyperlink') && relationship.mode === 'External' ? relationship.target : '');
    if (seenIds.has(link.id) || (result.projectUrl && result.projectUrl !== link.projectUrl)) {
      throw new Error('The workbook contains duplicate issue links or links from multiple Forma projects.');
    }
    seenNumbers.add(number);
    seenIds.add(link.id);
    result.projectUrl = link.projectUrl;

    const title = clean(value('Title'));
    const description = clean(value('Description'));
    const placement = clean(value('Placement'));
    const location = [clean(value('Location')), clean(value('Location details'))].filter(Boolean).join(' · ');
    const primary = buildingCodes(tracked, title, location, placement);
    const descriptionCodes = buildingCodes(tracked, description);
    const codes = [...new Set([...primary, ...[...descriptionCodes].filter(code => !tracked.size || tracked.has(code))])].sort();
    const matched = codes.filter(code => !tracked.size || tracked.has(code));
    let group = 'Other / untagged';
    if (matched.length) {
      group = primary.size === 1 && matched.length === 1 && primary.has(matched[0])
        ? matched[0]
        : 'Shared / verify';
    }
    result.issues.push({
      number, title: title || 'Issue #' + number, status, group, codes,
      due: issueDate(value('Due date'), date1904), updated: issueDate(value('Updated on'), date1904),
      closed: issueDate(value('Closed at'), date1904), location, placement, description,
      category: clean(value('Category')), type: clean(value('Type')), url: link.url,
    });
  }
  if (result.issues.length !== expected) {
    throw new Error('The report lists ' + expected + ' issues but contains ' + result.issues.length + ' issue rows.');
  }
  return result;
}
