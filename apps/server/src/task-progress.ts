// Counts the task checkboxes inside top-level :::todo blocks of published Markdown, for the sidebar
// progress ring (`total > 0` only on pages with a :::todo). Recomputed on every published_md write.
// Display only. Accepts any colon count on the fence.
const TODO_OPEN = /^\s*:::+todo\b/
const DIR_CLOSE = /^\s*:::+\s*$/
const TASK = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/

export function countTodoTasks(md: string | null | undefined): { done: number; total: number } {
  let done = 0
  let total = 0
  let inTodo = false
  for (const line of (md ?? '').split('\n')) {
    if (!inTodo) {
      if (TODO_OPEN.test(line)) inTodo = true
      continue
    }
    if (DIR_CLOSE.test(line)) { inTodo = false; continue }
    const m = TASK.exec(line)
    if (m) { total++; if (m[1] !== ' ') done++ }
  }
  return { done, total }
}
