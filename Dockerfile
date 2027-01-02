# Build stage
# Not Alpine: there, the Vite build crashed on amd64 (tested under emulation)
FROM oven/bun:1.5.0 AS builder

WORKDIR /app

# Install compression tools (stable layer, rarely changes)
RUN apt-get update && apt-get install -y --no-install-recommends brotli zstd zopfli \
    && rm -rf /var/lib/apt/lists/*

# Copy package files
COPY package.json bun.lock ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy source code
COPY . .

# Build the frontend application
RUN bun run build

# Precompress static assets
RUN find dist -type f \( -name "*.js" -o -name "*.css" -o -name "*.html" -o -name "*.svg" -o -name "*.json" \) | while read file; do \
      brotli -k -q 11 "$file"; \
      zstd -k -q --ultra -22 "$file"; \
      zopfli "$file"; \
    done

# Production stage - Bun server serving both API and static files
FROM oven/bun:1.5.0-slim AS production

WORKDIR /app

# Copy package files
COPY package.json bun.lock ./

# Install production dependencies
RUN bun install --frozen-lockfile --production

# Copy server source code
COPY --from=builder /app/server ./server

# Copy built frontend from builder stage
COPY --from=builder /app/dist ./dist

# Set production environment
ENV NODE_ENV=production

# Expose port (default 3001, can be overridden with PORT env var)
EXPOSE 3001

# Start the server (Bun runs TypeScript directly)
CMD ["bun", "server/index.ts"]
