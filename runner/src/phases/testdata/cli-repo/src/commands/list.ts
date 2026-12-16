import { readTasks } from '../store.js';

// `tasky list` — prints every open task, one per line.
export async function listCommand(): Promise<void> {
  const tasks = await readTasks();
  for (const task of tasks.filter((task) => !task.done)) {
    console.log(`- ${task.title}`);
  }
}
