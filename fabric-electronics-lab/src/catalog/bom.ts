import type { Pool } from 'pg';
import type { CatalogPart, KitPolicy } from './index.js';

const labels = ['Refs', 'Value', 'Footprint', 'Qty', 'DNP', 'MPN', 'Supplier', 'Supplier SKU'] as const;

export const catalogBomArguments = [
  '--fields', 'Reference,Value,Footprint,QUANTITY,DNP,MPN,Supplier,Supplier SKU',
  '--labels', labels.join(','),
  '--group-by', 'Value,Footprint,MPN,Supplier,Supplier SKU',
  '--sort-asc', '--sort-field', 'Reference', '--exclude-dnp',
  '--field-delimiter', ',', '--string-delimiter', '"',
] as const;

export type CatalogBomRow = Record<typeof labels[number], string>;

export function readCatalogBom(csv: Buffer): CatalogBomRow[] {
  let source = new TextDecoder('utf-8', { fatal: true }).decode(csv);
  if (source.endsWith('\r\n')) source = source.slice(0, -2);
  else if (source.endsWith('\n')) source = source.slice(0, -1);
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let closed = false;
  for (let cursor = 0; cursor < source.length; cursor++) {
    const character = source[cursor];
    if (quoted) {
      if (character !== '"') value += character;
      else if (source[cursor + 1] === '"') {
        value += '"';
        cursor++;
      } else {
        quoted = false;
        closed = true;
      }
      continue;
    }
    if (character === ',' || character === '\n' || character === '\r') {
      row.push(value);
      value = '';
      closed = false;
      if (character !== ',') {
        if (character === '\r' && source[cursor + 1] === '\n') cursor++;
        rows.push(row);
        row = [];
      }
      continue;
    }
    if (closed || (character === '"' && value)) throw new Error('Malformed native BOM field');
    if (character === '"') quoted = true;
    else value += character;
  }
  if (quoted) throw new Error('Unterminated native BOM field');
  rows.push([...row, value]);
  const header = rows.shift();
  if (header?.length !== labels.length || labels.some((label, index) => header[index] !== label))
    throw new Error('Unexpected native catalog BOM headers: ' + JSON.stringify(header));
  return rows.map(fields => {
    if (fields.length !== labels.length || !/^[1-9]\d{0,6}$/.test(fields[3]) || !fields[0])
      throw new Error('Invalid native catalog BOM row: ' + JSON.stringify(fields));
    return Object.fromEntries(labels.map((label, index) => [label, fields[index]])) as CatalogBomRow;
  });
}

function rowIssue(row: CatalogBomRow, candidate: (CatalogPart & { in_selected_kit: boolean }) | undefined, kit: string | null): string | null {
  if (!row.MPN || !row.Supplier || !row['Supplier SKU']) return 'missing_purchase_identity';
  if (!candidate || candidate.mpn !== row.MPN) return 'unrecognized_purchase_identity';
  if (candidate.approval_status !== 'approved') return 'part_not_approved';
  if (kit && !candidate.in_selected_kit) return 'outside_selected_course_kit';
  if (candidate.footprint_ref !== row.Footprint) return 'footprint_mismatch';
  return null;
}

export async function auditCatalogBom(pool: Pool, snapshotId: string, csv: Buffer) {
  const rows = readCatalogBom(csv);
  const policy = await pool.query<KitPolicy>(
    'SELECT p.allowed_kit_only, p.course_kit_tag FROM project_snapshots s JOIN electronics_projects p ON p.id=s.project_id ' +
      'WHERE s.id=$1', [snapshotId],
  );
  if (!policy.rows[0]) throw new Error('Catalog audit snapshot not found');
  const { course_kit_tag, allowed_kit_only } = policy.rows[0];
  const catalog = await pool.query<CatalogPart & { in_selected_kit: boolean }>(
    'SELECT p.*, EXISTS (SELECT 1 FROM course_kit_parts k WHERE k.part_id=p.id AND k.kit_tag=$2) AS in_selected_kit ' +
      'FROM parts_catalog p WHERE p.supplier_sku=ANY($1::text[])',
    [[...new Set(rows.map(row => row['Supplier SKU']).filter(Boolean))], allowed_kit_only ? course_kit_tag : null],
  );
  const bySku = new Map(catalog.rows.map(part => [part.supplier + '/' + part.supplier_sku, part]));
  const issues = rows.flatMap(row => {
    const candidate = bySku.get(row.Supplier + '/' + row['Supplier SKU']);
    const reason = rowIssue(row, candidate, allowed_kit_only ? course_kit_tag : null);
    return reason ? [{
      refs: row.Refs, mpn: row.MPN, supplier: row.Supplier, supplier_sku: row['Supplier SKU'],
      footprint_ref: row.Footprint, reason,
    }] : [];
  });
  return { course_kit_tag, allowed_kit_only, clean: issues.length === 0,
    checkedRows: rows.length, checkedComponents: rows.reduce((count, item) => count + Number(item.Qty), 0), issues };
}
