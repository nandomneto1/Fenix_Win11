export function requireProjectAction(store, project, action) {
  const table = store.db.prepare("SELECT name FROM sqlite_schema WHERE name='fenix_permissions'").get()
  const row = table && store.db.prepare('SELECT mode FROM fenix_permissions WHERE project=? AND action=?').get(project, action)
  if (row?.mode === 'deny') throw Error('Permission denied for ' + action + ' in this project.')
}
