# Screenshot sources

The root README embeds the PNGs in this directory. They were captured from the seeded local demo stack at a 1440px viewport:

```bash
cp .env.example .env
make up
make seed
```

Refresh a screen with `scripts/ui-screenshot.mjs`, signing in as the seeded `demo@example.com` user:

```bash
node scripts/ui-screenshot.mjs /runs/run_001/report docs/assets/screenshots/report.png --email demo@example.com --height 780
node scripts/ui-screenshot.mjs /projects/demo-project/capabilities docs/assets/screenshots/capability-map.png --email demo@example.com
node scripts/ui-screenshot.mjs /runs/run_001/findings docs/assets/screenshots/findings-list.png --email demo@example.com
node scripts/ui-screenshot.mjs "/findings/demo-project::fp_create-customer_rel?run_id=run_001" docs/assets/screenshots/finding-detail.png --email demo@example.com
```

The finding detail route matches the first row of the seeded findings list (`demo-project::fp_create-customer_rel`). Keep screenshots free of personal email addresses, real hostnames, and credentials. Use the seeded demo data or synthetic fixtures only.
