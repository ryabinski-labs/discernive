# Tasky — team task tracker (web)

Tasky is a small web app where a team signs in and manages shared tasks.

## Authentication

Sign-in is passwordless: enter your email on `/login` and Tasky emails you a
single-use magic link. Clicking it signs you in and expires the link.

## Billing

Team owners can subscribe to the Pro plan from `/billing`. Subscriptions are
processed by Stripe; the billing page also lets an owner cancel.
