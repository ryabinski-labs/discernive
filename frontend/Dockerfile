# Non-prod dev image — runs the Vite dev server (HMR) against a mounted source
# tree. Production serves the pre-rendered build from S3 + CloudFront, not this
# image (see docs/PRD.md and docs/CONVENTIONS.md). Runs as the image's built-in
# non-root `node` user, never root.
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY . .

RUN chown -R node:node /app
USER node

ENV VITE_PORT=24048
EXPOSE 24048

CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]
