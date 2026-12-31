# Production Dockerfile for MailHarbor Express Backend on Google Cloud Run
FROM node:22-slim AS base

WORKDIR /app

# Install runtime dependencies
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi && \
    npm install --no-save tsx

# Copy backend source and database schema
COPY server.ts tsconfig.json ./
COPY src/server ./src/server
COPY src/db ./src/db
COPY src/shared ./src/shared
COPY drizzle ./drizzle

ENV NODE_ENV=production
ENV API_ONLY=true
ENV PORT=8080

# Run as non-root user
RUN useradd -m -u 1001 mailharbor && chown -R mailharbor:mailharbor /app
USER mailharbor

EXPOSE 8080

CMD ["npx", "tsx", "server.ts"]
