FROM oven/bun:1-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src
COPY config.example.json LICENSE README.md ./

USER bun

EXPOSE 8797

ENTRYPOINT ["bun", "run", "src/cli.ts"]
CMD ["start"]
