import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { db } from '../db.js';

export const tasksRouter = Router();

// POST /api/tasks — create a task owned by the authenticated user's team.
tasksRouter.post('/api/tasks', requireAuth, async (req, res) => {
  const { title } = req.body as { title: string };
  const task = await db.tasks.create({ title, teamId: req.user.teamId });
  res.status(201).json(task);
});

// GET /api/tasks — list the authenticated team's tasks.
tasksRouter.get('/api/tasks', requireAuth, async (req, res) => {
  const tasks = await db.tasks.listByTeam(req.user.teamId);
  res.status(200).json(tasks);
});
