FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
WORKDIR /app
COPY runner.mjs ./
USER 1000:1000
EXPOSE 8080
CMD ["node", "/app/runner.mjs"]
