import { appendTask } from '../store.js';

// `tasky add <title>` — creates a new incomplete task and persists it locally.
export async function addCommand(title: string): Promise<void> {
  if (!title.trim()) {
    throw new Error('a task title is required');
  }
  await appendTask({ title, done: false });
  console.log(`Added: ${title}`);
}
