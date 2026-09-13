FROM oven/bun:1-alpine
WORKDIR /app

# There are no runtime dependencies, so the sources are all that's needed
COPY main.ts ./
COPY lib ./lib

USER bun
EXPOSE 8000
CMD ["bun", "main.ts"]
