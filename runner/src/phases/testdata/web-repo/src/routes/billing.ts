import { Router } from 'express';
import Stripe from 'stripe';

export const billingRouter = Router();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? '');

// GET /billing — show current plan and an upgrade CTA.
billingRouter.get('/billing', (_req, res) => {
  res.render('billing');
});

// POST /billing/subscribe — start a Stripe Checkout session for the Pro plan.
billingRouter.post('/billing/subscribe', async (req, res) => {
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    line_items: [{ price: process.env.STRIPE_PRO_PRICE_ID ?? '', quantity: 1 }],
    success_url: `${req.headers.origin}/billing?success=1`,
    cancel_url: `${req.headers.origin}/billing?canceled=1`,
  });
  res.redirect(303, session.url ?? '/billing');
});

// POST /billing/cancel — cancel the team's active subscription.
billingRouter.post('/billing/cancel', async (req, res) => {
  await stripe.subscriptions.cancel(req.body.subscriptionId as string);
  res.status(200).json({ canceled: true });
});
