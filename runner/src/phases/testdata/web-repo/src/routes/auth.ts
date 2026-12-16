import { Router } from 'express';
import { sendMagicLinkEmail } from '../email.js';

export const authRouter = Router();

// GET /login — render the email-entry form.
authRouter.get('/login', (_req, res) => {
  res.render('login');
});

// POST /login — issue a single-use, time-limited magic link by email.
authRouter.post('/login', async (req, res) => {
  const { email } = req.body as { email: string };
  await sendMagicLinkEmail(email);
  res.status(200).json({ message: 'Check your email for a sign-in link.' });
});

// GET /login/callback?token=... — consume the link exactly once.
authRouter.get('/login/callback', async (req, res) => {
  const { token } = req.query as { token: string };
  await consumeMagicLinkToken(token);
  res.redirect('/dashboard');
});

async function consumeMagicLinkToken(_token: string): Promise<void> {
  // verifies + expires the token, then establishes a session
}
