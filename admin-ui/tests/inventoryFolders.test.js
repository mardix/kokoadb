import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDbDirectoryTree, buildDbFolderView, dbLabel } from '../src/lib/inventoryFolders.js';

const uuid = '2946305bc15142b48abc986a95e170fd.main';
const dbs = [
  'root.main',
  'path/mydb.main',
  `path/${uuid}`,
  'path/projects/project.main',
  'path/projects/deeper/archive.main',
  'path/projects-other/unrelated.main'
].map((db) => ({ db }));

test('folder tree caps at two levels and counts all descendant databases', () => {
  const tree = buildDbDirectoryTree(dbs);
  assert.equal(tree.count, 6);
  assert.deepEqual(tree.children.map(({ path, count }) => ({ path, count })), [
    { path: 'path', count: 5 }
  ]);
  const folders = tree.children[0].children;
  assert.deepEqual(folders.map(({ path, count, children }) => ({ path, count, children })), [
    { path: 'path/projects', count: 2, children: [] },
    { path: 'path/projects-other', count: 1, children: [] }
  ]);
});

test('folder listings show direct databases, then flatten below the depth cap', () => {
  assert.deepEqual(buildDbFolderView(dbs, '').dbs.map(dbLabel), ['root.main']);

  const parent = buildDbFolderView(dbs, 'path');
  assert.deepEqual(parent.folders.map(({ path }) => path), ['path/projects', 'path/projects-other']);
  assert.deepEqual(parent.dbs.map(dbLabel), [`path/${uuid}`, 'path/mydb.main']);

  const project = buildDbFolderView(dbs, 'path/projects');
  assert.deepEqual(project.folders, []);
  assert.deepEqual(project.dbs.map(dbLabel), ['path/projects/deeper/archive.main', 'path/projects/project.main']);
  assert.deepEqual(buildDbFolderView(dbs, 'path/projects/deeper'), project);
});
