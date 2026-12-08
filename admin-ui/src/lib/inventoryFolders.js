const MAX_FOLDER_DEPTH = 2;

export function dbLabel(db) {
  return String(db?.db || db?.path || db?.name || db || '');
}

function pathParts(path) {
  return String(path || '').split('/').filter(Boolean);
}

export function inventoryFolderParts(path) {
  return pathParts(path).slice(0, MAX_FOLDER_DEPTH);
}

export function buildDbFolderView(dbs, folderPath) {
  const current = inventoryFolderParts(folderPath);
  const folders = new Map();
  const rows = [];
  for (const db of dbs) {
    const parts = pathParts(dbLabel(db));
    if (parts.length <= current.length || !current.every((part, index) => part === parts[index])) continue;

    // At the deepest folder, list all descendants without creating more folders.
    if (current.length === MAX_FOLDER_DEPTH || parts.length === current.length + 1) {
      rows.push(db);
    } else {
      const name = parts[current.length];
      const path = [...current, name].join('/');
      addFolder(folders, name, path);
    }
  }
  return {
    folders: sortedFolders(folders).map(({ name, path, count }) => ({ name, path, count })),
    dbs: rows.sort((a, b) => dbLabel(a).localeCompare(dbLabel(b)))
  };
}

export function buildDbDirectoryTree(dbs) {
  const root = { count: 0, children: new Map() };
  for (const db of dbs) {
    const parts = pathParts(dbLabel(db));
    if (!parts.length) continue;
    root.count += 1;
    let parent = root;
    const directories = parts.slice(0, Math.min(parts.length - 1, MAX_FOLDER_DEPTH));
    for (const [index, name] of directories.entries()) {
      parent = addFolder(parent.children, name, parts.slice(0, index + 1).join('/'));
    }
  }

  function normalize(node) {
    return { ...node, children: sortedFolders(node.children).map(normalize) };
  }
  return normalize(root);
}

function addFolder(folders, name, path) {
  let folder = folders.get(name);
  if (!folder) {
    folder = { name, path, count: 0, children: new Map() };
    folders.set(name, folder);
  }
  folder.count += 1;
  return folder;
}

function sortedFolders(folders) {
  return [...folders.values()].sort((a, b) => a.name.localeCompare(b.name));
}
