# The bunqueue broker: queues, schedules and job state, stored in Postgres.
# Keep the version equal to the bunqueue dependency of packages/platform.
FROM docker.io/oven/bun:1.4.5

WORKDIR /opt/bunqueue
RUN bun add --exact bunqueue@2.9.24 @modelcontextprotocol/sdk@1.32.1 \
  && ln -s /opt/bunqueue/node_modules/.bin/bunqueue /usr/local/bin/bunqueue

USER bun
EXPOSE 6789 6790
CMD ["bunqueue", "start", "--host", "0.0.0.0"]
