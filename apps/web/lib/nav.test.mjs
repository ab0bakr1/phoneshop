import assert from 'node:assert/strict';
import { test } from 'node:test';
import { permissionsOf } from '../../../packages/shared/src/permissions.ts';
import { visibleNav } from './nav.ts';

const links = (role) => visibleNav(permissionsOf(role)).flatMap((g) => g.items.map(([href]) => href.slice('/admin/'.length)));

test('SRS 3.3: admin sees all 20 links', () => assert.equal(links('ADMIN').length, 20));
test('SRS 3.3: technician sees no money or staff pages', () => {
  for (const hidden of ['sales', 'invoices', 'reports', 'expenses', 'disbursements', 'employees', 'settings']) assert.ok(!links('TECHNICIAN').includes(hidden), hidden);
  assert.ok(links('TECHNICIAN').includes('repairs'));
});
test('SRS 3.3: sales-technician sees no sensitive reports or staff management', () => {
  for (const hidden of ['reports', 'employees', 'settings']) assert.ok(!links('SALES_TECHNICIAN').includes(hidden), hidden);
});
test('accountant sees finance pages, not repairs', () => {
  assert.ok(links('ACCOUNTANT').includes('reports'));
  assert.ok(!links('ACCOUNTANT').includes('repairs'));
});
test('no permissions, no links', () => assert.deepEqual(visibleNav([]), []));
